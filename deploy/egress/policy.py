"""Herald worker egress policy.

- Any public website may be read; internal addresses (private ranges, the cloud metadata service,
  Herald's own network) are refused so the proxy cannot be used to probe the server.
- Read-only: GET/HEAD/OPTIONS. No forms, uploads or other submissions; the one exception is the
  read-only POST that `git clone/fetch` uses (git-upload-pack).
- Optional intranet: hosts under the domains in INTRANET_HOSTS (comma-separated, e.g. "corp.example.com,git.example.org";
  a domain matches itself and its subdomains) are allowed even when they resolve to private addresses, and go through
  INTRANET_PROXY (an HTTP proxy such as a VPN container, "http://10.0.0.5:8888") when one is set. With neither set,
  nothing is treated as intranet and everything goes out directly. COMPANY_HOSTS (same format): company domains that are
  allowed even on private addresses and writable by the rw instance, but go out directly (public company sites are
  faster that way). run.sh fills these from config/profile.json (network.intranetHosts / intranetProxy / companyHosts).
- Owner-write instance (EGRESS_MODE=owner, opt-in via profile network.ownerWrite): a request may use any method
  (and websockets) to public hosts when it carries a task credential (proxy URL http://task:<token>@...) whose sha256
  is listed in /grants/grants.json AND it comes from that grant's container (its name resolved on the Docker network).
  The Herald server writes the grants only for the owner's own authorised work and drops them when the task ends.
  Internal addresses stay refused, intranet hosts keep the read-only rule, and every write is logged.
  Without a valid credential this instance behaves exactly like the read-only one.
"""
from collections import OrderedDict
import base64
import hashlib
import hmac
import json
import time
import ipaddress
import os
import re
import socket
from urllib.parse import urlsplit
from mitmproxy import http, ctx
from mitmproxy.net.server_spec import ServerSpec


def _proxy(value: str):
    value = value.strip()
    if not value:
        return None
    u = urlsplit(value if "://" in value else "http://" + value)
    return ServerSpec(("http", (u.hostname, u.port or 8080)))


def _domains(value: str):
    names = [re.escape(d.strip().lower().lstrip("*.").rstrip(".")) for d in value.split(",") if d.strip()]
    return re.compile(r"(^|\.)(" + "|".join(names) + r")$") if names else None


INTRANET_PROXY = _proxy(os.environ.get("INTRANET_PROXY", ""))
INTRANET = _domains(os.environ.get("INTRANET_HOSTS", ""))
COMPANY = _domains(os.environ.get("COMPANY_HOSTS", ""))


def known(host: str) -> bool:
    """An intranet or company host: allowed even on private addresses, writable by the rw instance."""
    return bool((INTRANET and INTRANET.search(host)) or (COMPANY and COMPANY.search(host)))


# URL-type MCP servers the deployment declared in config/mcp.json (run.sh passes them as "host/path,…"): the
# harnesses that run inside the task container reach them through this proxy, and MCP over HTTP needs POST/DELETE.
# Only that exact endpoint path is writable; the rest of the host stays read-only.
MCP_ENDPOINTS = {e.strip().lower().rstrip("/") for e in os.environ.get("MCP_ENDPOINTS", "").split(",") if e.strip()}


def mcp_endpoint(host: str, path: str) -> bool:
    return (host.lower().rstrip(".") + "/" + path.split("?")[0].strip("/").lower()) in MCP_ENDPOINTS


READ = {"GET", "HEAD", "OPTIONS"}
# The write-capable instance (EGRESS_MODE=rw, behind proxy auth that only the Herald server knows) is used by
# server-mediated tools; it may write to intranet and company hosts only.
WRITE_OK = os.environ.get("EGRESS_MODE") == "rw"
TASK_PREFIX = os.environ.get("HERALD_INSTANCE") or "herald"
OWNER_MODE = os.environ.get("EGRESS_MODE") == "owner"
GRANTS = os.environ.get("EGRESS_GRANTS", "/grants/grants.json")


METADATA = {"100.100.100.200", "169.254.169.254", "metadata.google.internal", "metadata"}


GIT_UPLOAD_PACK_MAX_BYTES = 65536
IP_CACHE_TTL = 20
IP_CACHE_MAX = 500


def internal_ip(value: str) -> bool:
    raw = str(value or "").split("%", 1)[0].strip("[]")
    try:
        ip = ipaddress.ip_address(raw)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_reserved
        or ip.is_multicast
        or ip.is_unspecified
        or str(ip) in METADATA
        or ip in ipaddress.ip_network("100.64.0.0/10")
    )


def allowed(host: str) -> bool:
    host = (host or "").lower().rstrip(".").strip("[]")
    if not host or host in METADATA or host.endswith(".internal") or host == "localhost":
        return False
    if known(host):
        return True
    if internal_ip(host):
        return False
    try:
        infos = socket.getaddrinfo(host, None)
        if not infos:
            return False
        return not any(internal_ip(info[4][0]) for info in infos)
    except OSError:
        return False


def valid_git_upload_pack(req) -> bool:
    if req.method != "POST" or not req.path.split("?")[0].endswith("/git-upload-pack"):
        return False
    ctype = (req.headers.get("Content-Type") or req.headers.get("content-type") or "").lower().strip()
    if not ctype.startswith("application/x-git-upload-pack-request"):
        return False
    cl = req.headers.get("Content-Length") or req.headers.get("content-length")
    if cl is not None:
        try:
            n = int(cl)
        except ValueError:
            return False
        if n < 0 or n > GIT_UPLOAD_PACK_MAX_BYTES:
            return False
    raw = getattr(req, "raw_content", None)
    if raw is not None and len(raw) > GIT_UPLOAD_PACK_MAX_BYTES:
        return False
    return True


_grants = {"mtime": None, "data": {}}
_ips: "OrderedDict[str, tuple[str | None, float]]" = OrderedDict()
_conns = {}


def grants() -> dict:
    try:
        mtime = os.stat(GRANTS).st_mtime_ns
    except OSError:
        return {}
    if mtime != _grants["mtime"]:
        try:
            with open(GRANTS, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            data = {}
        _grants.update(mtime=mtime, data=data if isinstance(data, dict) else {})
    return _grants["data"]


def _prune_ip_cache(now: float) -> None:
    expired = [k for k, (_, ts) in _ips.items() if now - ts >= IP_CACHE_TTL]
    for k in expired:
        _ips.pop(k, None)
    while len(_ips) >= IP_CACHE_MAX:
        _ips.popitem(last=False)


def container_ip(name: str):
    """The address of a task container on the Docker network (cached 20 s, bounded); None when it does not resolve."""
    if not re.fullmatch(re.escape(TASK_PREFIX) + r"-[\w-]+", name or ""):
        return None
    now = time.time()
    hit = _ips.get(name)
    if hit and now - hit[1] < IP_CACHE_TTL:
        _ips.move_to_end(name)
        return hit[0]
    try:
        ip = socket.gethostbyname(name)
    except OSError:
        ip = None
    _prune_ip_cache(now)
    _ips[name] = (ip, now)
    _ips.move_to_end(name)
    return ip


def owner_grant(flow: http.HTTPFlow):
    """Task id of a valid owner-write credential on this request from its own container, else None."""
    if not OWNER_MODE:
        return None
    header = flow.request.headers.get("Proxy-Authorization", "")
    if not header.lower().startswith("basic "):
        return None
    try:
        token = base64.b64decode(header[6:].strip()).decode().partition(":")[2]
    except (ValueError, UnicodeDecodeError):
        return None
    digest = hashlib.sha256(token.encode()).hexdigest()
    peer = str(flow.client_conn.peername[0] if flow.client_conn.peername else "").removeprefix("::ffff:")
    for task, g in grants().items():
        if isinstance(g, dict) and hmac.compare_digest(str(g.get("hash", "")), digest) and g.get("expires", 0) / 1000 > time.time():
            if peer and container_ip(str(g.get("container", ""))) == peer:
                return task
            ctx.log.info(f"owner-write refused for {task[:8]}: request from {peer}, not the task's container")
    return None


def deny(flow: http.HTTPFlow, why: str) -> None:
    flow.response = http.Response.make(403, f"Herald egress: {why}\n".encode(), {"content-type": "text/plain; charset=utf-8"})
    ctx.log.info(f"deny {flow.request.method} {flow.request.pretty_host}{flow.request.path[:120]} ({why})")


class Egress:
    def _peer_blocked(self, flow: http.HTTPFlow) -> bool:
        server = getattr(flow, "server_conn", None)
        if not server or getattr(server, "via", None):
            return False
        if known(flow.request.pretty_host.lower()):
            return False
        peer = getattr(server, "peername", None)
        if peer and peer[0] and internal_ip(peer[0]):
            return True
        return False

    def server_connect(self, data) -> None:
        server = data.server
        if INTRANET_PROXY and server.via == INTRANET_PROXY:
            return
        addr = server.address
        if not addr or not addr[0]:
            return
        host = str(addr[0])
        if known(host.lower()):
            return
        if not allowed(host):
            server.error = "Herald egress: internal address"
            ctx.log.info(f"deny server_connect {host} (internal address or dns failure)")

    def http_connect(self, flow: http.HTTPFlow) -> None:
        if not allowed(flow.request.host):
            return deny(flow, "internal address")
        task = owner_grant(flow)
        if task:
            _conns[flow.client_conn.id] = task
        flow.request.headers.pop("Proxy-Authorization", None)

    def client_disconnected(self, client) -> None:
        _conns.pop(client.id, None)

    def requestheaders(self, flow: http.HTTPFlow) -> None:
        req = flow.request
        if not allowed(req.pretty_host) or self._peer_blocked(flow):
            return deny(flow, "internal address")
        # Plain-HTTP requests carry the credential themselves; HTTPS ones were vouched for at CONNECT.
        task = _conns.get(flow.client_conn.id) or owner_grant(flow)
        if task:  # the task ended or its grant expired while this connection stayed open
            g = grants().get(task)
            if not isinstance(g, dict) or g.get("expires", 0) / 1000 <= time.time():
                _conns.pop(flow.client_conn.id, None)
                task = None
        req.headers.pop("Proxy-Authorization", None)
        intranet = known(req.pretty_host.lower())
        git_fetch = valid_git_upload_pack(req)
        if req.method in {"POST", "DELETE"} and mcp_endpoint(req.pretty_host, req.path):
            git_fetch = True  # same treatment: a declared write that the deployment approved
        if task and not intranet:
            flow.metadata["owner_task"] = task
            if req.method not in READ:
                ctx.log.info(f"owner-write {task[:8]} {req.method} {req.pretty_host}{req.path[:120]}")
        elif req.method not in READ and not git_fetch and not (WRITE_OK and known(req.pretty_host.lower())):
            return deny(flow, "read-only: submitting forms or data to external sites is not allowed"
                        + ("" if not OWNER_MODE else " (owner-write needs this task's proxy credential from its own container)")
                        + ". To be allowed: the owner grants it (owner_config action=grant op=add what=[\"write:web\"], this chat, the askers); his own work requests can already write.")
        if INTRANET_PROXY and INTRANET and INTRANET.search(req.pretty_host.lower()):
            flow.server_conn.via = INTRANET_PROXY

    def request(self, flow: http.HTTPFlow) -> None:
        req = flow.request
        if self._peer_blocked(flow):
            return deny(flow, "internal address")
        if flow.metadata.get("owner_task") or (WRITE_OK and known(req.pretty_host.lower())):
            return
        if req.method == "POST" and req.path.split("?")[0].endswith("/git-upload-pack") and not mcp_endpoint(req.pretty_host, req.path):
            if not valid_git_upload_pack(req):
                return deny(flow, "invalid git-upload-pack request (content-type or body size limit)")

    def responseheaders(self, flow: http.HTTPFlow) -> None:
        if self._peer_blocked(flow):
            return deny(flow, "internal address")

    def websocket_start(self, flow: http.HTTPFlow) -> None:
        if flow.metadata.get("owner_task"):
            ctx.log.info(f"owner-write {flow.metadata['owner_task'][:8]} websocket {flow.request.pretty_host}{flow.request.path[:120]}")
            return
        flow.kill()


addons = [Egress()]
