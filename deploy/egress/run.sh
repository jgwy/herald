#!/bin/bash
# Build and (re)start the egress proxy. Workers trust <data>/egress/ca-bundle.pem (mounted read-only).
set -eu
. "$(dirname "$0")/../instance.sh"
DATA="$HERALD_DATA"
NET_INTERNAL="$HERALD_NET_INTERNAL"
NET_GUEST="$HERALD_NET_GUEST"
NET_EGRESS="${HERALD_NET_EGRESS:-${PREFIX}-egress-net}"
CA_VOL="${HERALD_CA_VOL:-${PREFIX}-egress-ca}"
EGRESS_IMAGE="${HERALD_EGRESS_IMAGE:-${PREFIX}-egress:1}"
EGRESS_NAME="${PREFIX}-egress"
EGRESS_RW_NAME="${PREFIX}-egress-rw"
EGRESS_OWNER_NAME="${PREFIX}-egress-owner"
EGRESS_IP="$HERALD_EGRESS_IP"
EGRESS_RW_IP="$HERALD_EGRESS_RW_IP"
EGRESS_OWNER_IP="$HERALD_EGRESS_OWNER_IP"
EGRESS_GUEST_IP="$HERALD_EGRESS_GUEST_IP"
EGRESS_AUTH_USER="${HERALD_EGRESS_AUTH_USER:-$PREFIX}"
# Optional intranet routing: INTRANET_HOSTS (comma-separated domains) and INTRANET_PROXY (http://host:port) come from
# the environment, else from config/profile.json (network.intranetHosts / network.intranetProxy); COMPANY_HOSTS
# (network.companyHosts) are allowed and writable like intranet hosts but go out directly. Empty means no intranet.
# Optional owner-write proxy: OWNER_WRITE=true (else network.ownerWrite in the profile) also starts <prefix>-egress-owner.
cd "$(dirname "$0")"
PROFILE="${HERALD_CONFIG:-../../config/profile.json}"
profile_field() { [ -f "$PROFILE" ] && node -e 'const n=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).network||{};const v=n[process.argv[2]];process.stdout.write(Array.isArray(v)?v.join(","):String(v??""))' "$PROFILE" "$1" || true; }
INTRANET_HOSTS="${INTRANET_HOSTS-$(profile_field intranetHosts)}"
INTRANET_PROXY="${INTRANET_PROXY-$(profile_field intranetProxy)}"
COMPANY_HOSTS="${COMPANY_HOSTS-$(profile_field companyHosts)}"
OWNER_WRITE="${OWNER_WRITE-$(profile_field ownerWrite)}"
# Endpoints of URL-type MCP servers in config/mcp.json (host/path): the proxy lets task containers POST to exactly these.
MCP_FILE="$(dirname "$PROFILE")/mcp.json"
MCP_ENDPOINTS="${MCP_ENDPOINTS-$([ -f "$MCP_FILE" ] && node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).servers||{};process.stdout.write(Object.values(s).filter(x=>x&&x.url).map(x=>{const u=new URL(x.url);return u.host+u.pathname.replace(/\/$/,"")}).join(","))' "$MCP_FILE" || true)}"
docker build -t "$EGRESS_IMAGE" .
docker network inspect "$NET_EGRESS" >/dev/null 2>&1 || docker network create "$NET_EGRESS" >/dev/null
docker rm -f "$EGRESS_NAME" >/dev/null 2>&1 || true
mkdir -p "$DATA/egress" && chown 10002 "$DATA/egress"
docker run -d --name "$EGRESS_NAME" --label "io.herald.egress=$PREFIX:read" --hostname "$EGRESS_NAME" --restart unless-stopped \
  --network "name=$NET_EGRESS" --network "name=$NET_INTERNAL,ip=$EGRESS_IP" \
  --memory 512m --cpus 1 --read-only --tmpfs /tmp -e INTRANET_HOSTS="$INTRANET_HOSTS" -e INTRANET_PROXY="$INTRANET_PROXY" -e COMPANY_HOSTS="$COMPANY_HOSTS" -e MCP_ENDPOINTS="$MCP_ENDPOINTS" \
  -v "$CA_VOL:/home/egress/.mitmproxy" -v "$DATA/egress:/out" \
  "$EGRESS_IMAGE"
# Guests' tasks reach the same read-only proxy at $EGRESS_GUEST_IP.
docker network inspect "$NET_GUEST" >/dev/null 2>&1 && docker network connect --ip "$EGRESS_GUEST_IP" "$NET_GUEST" "$EGRESS_NAME"
sleep 4; ls -la "$DATA/egress"
# Write-capable twin for server-mediated tools: same CA, writes to intranet hosts only, password-protected.
docker rm -f "$EGRESS_RW_NAME" >/dev/null 2>&1 || true
if [ "$(profile_field serverWriteProxy)" != "false" ]; then
  [ -s "$DATA/egress/rw-secret" ] || (umask 077; head -c 24 /dev/urandom | base64 | tr -dc A-Za-z0-9 > "$DATA/egress/rw-secret")
  chown root:root "$DATA/egress/rw-secret"; chmod 600 "$DATA/egress/rw-secret"
  mkdir -p "$DATA/egress-rw-out" && chown 10002 "$DATA/egress-rw-out"
  docker run -d --name "$EGRESS_RW_NAME" --hostname "$EGRESS_RW_NAME" --restart unless-stopped \
    --network "name=$NET_EGRESS" --network "name=$NET_INTERNAL,ip=$EGRESS_RW_IP" \
    --memory 512m --cpus 1 --read-only --tmpfs /tmp -e EGRESS_MODE=rw -e INTRANET_HOSTS="$INTRANET_HOSTS" -e INTRANET_PROXY="$INTRANET_PROXY" -e COMPANY_HOSTS="$COMPANY_HOSTS" -e EGRESS_PROXYAUTH="$EGRESS_AUTH_USER:$(cat "$DATA/egress/rw-secret")" \
    -v "$CA_VOL:/home/egress/.mitmproxy" -v "$DATA/egress-rw-out:/out" \
    "$EGRESS_IMAGE"
fi
# Owner-write twin (opt-in): any method to public hosts, only for requests carrying a grant the server wrote to
# $DATA/egress-owner/grants.json for the owner's own running task, from that task's container. Not on the guest network.
docker rm -f "$EGRESS_OWNER_NAME" >/dev/null 2>&1 || true
if [ "$OWNER_WRITE" = "true" ]; then
  mkdir -p "$DATA/egress-owner" "$DATA/egress-owner-out" && chmod 755 "$DATA/egress-owner" && chown 10002 "$DATA/egress-owner-out"
  docker run -d --name "$EGRESS_OWNER_NAME" --label "io.herald.egress=$PREFIX:owner" --hostname "$EGRESS_OWNER_NAME" --restart unless-stopped \
    --network "name=$NET_EGRESS" --network "name=$NET_INTERNAL,ip=$EGRESS_OWNER_IP" \
    --memory 512m --cpus 1 --read-only --tmpfs /tmp -e EGRESS_MODE=owner -e HERALD_INSTANCE="$PREFIX" -e INTRANET_HOSTS="$INTRANET_HOSTS" -e INTRANET_PROXY="$INTRANET_PROXY" -e COMPANY_HOSTS="$COMPANY_HOSTS" -e MCP_ENDPOINTS="$MCP_ENDPOINTS" \
    -v "$CA_VOL:/home/egress/.mitmproxy" -v "$DATA/egress-owner-out:/out" -v "$DATA/egress-owner:/grants:ro" \
    "$EGRESS_IMAGE"
fi
