import base64
import hashlib
import importlib.util
import json
import os
import socket
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest import mock


def _install_mitmproxy_stub():
    if "mitmproxy" in sys.modules:
        return
    mitm = types.ModuleType("mitmproxy")
    http_mod = types.ModuleType("mitmproxy.http")
    net_mod = types.ModuleType("mitmproxy.net")
    spec_mod = types.ModuleType("mitmproxy.net.server_spec")

    class Response:
        def __init__(self, status_code, content, headers):
            self.status_code = status_code
            self.content = content
            self.headers = headers

        @classmethod
        def make(cls, status_code=200, content=b"", headers=None):
            return cls(status_code, content, headers or {})

    class HTTPFlow:
        pass

    class _Log:
        def info(self, _msg):
            pass

    ctx = types.SimpleNamespace(log=_Log())

    class ServerSpec:
        def __init__(self, spec):
            self.spec = spec

        def __eq__(self, other):
            return isinstance(other, ServerSpec) and self.spec == other.spec

    http_mod.HTTPFlow = HTTPFlow
    http_mod.Response = Response
    spec_mod.ServerSpec = ServerSpec
    mitm.http = http_mod
    mitm.ctx = ctx
    mitm.net = net_mod
    net_mod.server_spec = spec_mod

    sys.modules["mitmproxy"] = mitm
    sys.modules["mitmproxy.http"] = http_mod
    sys.modules["mitmproxy.net"] = net_mod
    sys.modules["mitmproxy.net.server_spec"] = spec_mod


def _load_policy(env=None):
    _install_mitmproxy_stub()
    policy_path = Path(__file__).with_name("policy.py")
    spec = importlib.util.spec_from_file_location("egress_policy_test", policy_path)
    mod = importlib.util.module_from_spec(spec)
    with mock.patch.dict(os.environ, env or {}, clear=False):
        spec.loader.exec_module(mod)
    return mod


def _make_flow(method="GET", host="example.com", path="/", headers=None, peer="172.20.0.5", server_peer=None, raw_content=b""):
    req = types.SimpleNamespace(
        method=method,
        host=host,
        pretty_host=host,
        path=path,
        headers=dict(headers or {}),
        raw_content=raw_content,
    )
    client_conn = types.SimpleNamespace(id="c1", peername=(peer, 12345))
    server_conn = types.SimpleNamespace(via=None, peername=(server_peer, 443) if server_peer else None)
    return types.SimpleNamespace(
        request=req,
        client_conn=client_conn,
        server_conn=server_conn,
        response=None,
        metadata={},
    )


class EgressPolicyTest(unittest.TestCase):
    def test_internal_ip_blocks_private_loopback_linklocal_and_v4_mapped_v6(self):
        p = _load_policy()
        blocked = [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.100.100.200",
            "100.64.0.1",
            "::1",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "fe80::1%eth0",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "::ffff:10.0.0.5",
            "::ffff:192.168.1.10",
            "0.0.0.0",
        ]
        for addr in blocked:
            with self.subTest(addr=addr):
                self.assertTrue(p.internal_ip(addr), f"{addr} should be blocked")

        self.assertFalse(p.internal_ip("1.1.1.1"))
        self.assertFalse(p.internal_ip("8.8.8.8"))
        self.assertFalse(p.internal_ip("::ffff:8.8.8.8"))

    def test_allowed_fails_closed_on_dns_error_and_empty_results(self):
        p = _load_policy()
        with mock.patch.object(p.socket, "getaddrinfo", side_effect=socket.gaierror("NXDOMAIN")):
            self.assertFalse(p.allowed("unresolvable.example"))
        with mock.patch.object(p.socket, "getaddrinfo", return_value=[]):
            self.assertFalse(p.allowed("empty.example"))
        with mock.patch.object(p.socket, "getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 0))]):
            self.assertTrue(p.allowed("public.example"))
        with mock.patch.object(p.socket, "getaddrinfo", return_value=[(2, 1, 6, "", ("::ffff:127.0.0.1", 0))]):
            self.assertFalse(p.allowed("mapped.example"))

    def test_server_connect_and_peer_check_block_dns_rebinding(self):
        p = _load_policy()
        egress = p.Egress()
        server = types.SimpleNamespace(address=("evil.example", 443), via=None, error=None)
        data = types.SimpleNamespace(server=server)
        with mock.patch.object(p.socket, "getaddrinfo", return_value=[(2, 1, 6, "", ("127.0.0.1", 0))]):
            egress.server_connect(data)
        self.assertIsNotNone(server.error)

        flow = _make_flow(method="GET", host="evil.example", path="/secret", server_peer="169.254.169.254")
        with mock.patch.object(p.socket, "getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 0))]):
            egress.requestheaders(flow)
        self.assertIsNotNone(flow.response)
        self.assertEqual(flow.response.status_code, 403)

    def test_git_upload_pack_requires_content_type_and_size_cap(self):
        p = _load_policy()
        egress = p.Egress()
        with mock.patch.object(p.socket, "getaddrinfo", return_value=[(2, 1, 6, "", ("140.82.121.4", 0))]):
            ok_flow = _make_flow(
                method="POST",
                host="github.com",
                path="/org/repo.git/git-upload-pack",
                headers={"Content-Type": "application/x-git-upload-pack-request", "Content-Length": "128"},
                raw_content=b"x" * 128,
            )
            egress.requestheaders(ok_flow)
            self.assertIsNone(ok_flow.response)
            egress.request(ok_flow)
            self.assertIsNone(ok_flow.response)

            bad_ctype = _make_flow(
                method="POST",
                host="github.com",
                path="/org/repo.git/git-upload-pack",
                headers={"Content-Type": "application/json", "Content-Length": "20"},
            )
            egress.requestheaders(bad_ctype)
            self.assertIsNotNone(bad_ctype.response)
            self.assertEqual(bad_ctype.response.status_code, 403)

            too_big = _make_flow(
                method="POST",
                host="github.com",
                path="/org/repo.git/git-upload-pack",
                headers={"Content-Type": "application/x-git-upload-pack-request", "Content-Length": "70000"},
            )
            egress.requestheaders(too_big)
            self.assertIsNotNone(too_big.response)
            self.assertEqual(too_big.response.status_code, 403)

            chunked_big = _make_flow(
                method="POST",
                host="github.com",
                path="/org/repo.git/git-upload-pack",
                headers={"Content-Type": "application/x-git-upload-pack-request"},
                raw_content=b"a" * 65537,
            )
            egress.request(chunked_big)
            self.assertIsNotNone(chunked_big.response)
            self.assertEqual(chunked_big.response.status_code, 403)

    def test_owner_proxy_resolves_only_own_instance(self):
        p = _load_policy({"HERALD_INSTANCE": "team.two"})
        with mock.patch.object(p.socket, "gethostbyname", return_value="172.20.0.1"):
            self.assertEqual(p.container_ip("team.two-worker-1"), "172.20.0.1")
            self.assertIsNone(p.container_ip("teamXtwo-worker-1"))
            self.assertIsNone(p.container_ip("herald-worker-1"))

    def test_owner_write_grant_and_bounded_ip_cache(self):
        with tempfile.TemporaryDirectory() as td:
            grants_file = os.path.join(td, "grants.json")
            token = "tok_owner_test_12345"
            token_hash = hashlib.sha256(token.encode()).hexdigest()
            with open(grants_file, "w", encoding="utf-8") as f:
                json.dump({
                    "task123456": {
                        "hash": token_hash,
                        "container": "herald-task-1",
                        "expires": (time.time() + 300) * 1000,
                    }
                }, f)

            p = _load_policy({"EGRESS_MODE": "owner", "EGRESS_GRANTS": grants_file})
            egress = p.Egress()
            auth = "Basic " + base64.b64encode(f"task:{token}".encode()).decode()

            with mock.patch.object(p.socket, "getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 0))]), \
                 mock.patch.object(p.socket, "gethostbyname", return_value="172.20.0.42"):
                good = _make_flow(method="POST", host="example.com", path="/api", headers={"Proxy-Authorization": auth}, peer="172.20.0.42")
                egress.requestheaders(good)
                self.assertIsNone(good.response)
                self.assertEqual(good.metadata.get("owner_task"), "task123456")

                wrong_peer = _make_flow(method="POST", host="example.com", path="/api", headers={"Proxy-Authorization": auth}, peer="172.20.0.99")
                egress.requestheaders(wrong_peer)
                self.assertIsNotNone(wrong_peer.response)
                self.assertEqual(wrong_peer.response.status_code, 403)

            with mock.patch.object(p.socket, "gethostbyname", return_value="172.20.0.1"):
                for i in range(p.IP_CACHE_MAX + 120):
                    p.container_ip(f"herald-worker-{i}")
                self.assertLessEqual(len(p._ips), p.IP_CACHE_MAX)


if __name__ == "__main__":
    unittest.main()
