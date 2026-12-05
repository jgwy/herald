#!/bin/bash
# Build and (re)start the egress proxy. Workers trust <data>/egress/ca-bundle.pem (mounted read-only).
DATA="${HERALD_DATA:-/srv/herald}"   # the service data folder (same default as core/store.ts)
# Optional intranet routing: INTRANET_HOSTS (comma-separated domains) and INTRANET_PROXY (http://host:port) come from
# the environment, else from config/profile.json (network.intranetHosts / network.intranetProxy); COMPANY_HOSTS
# (network.companyHosts) are allowed and writable like intranet hosts but go out directly. Empty means no intranet.
# Optional owner-write proxy: OWNER_WRITE=true (else network.ownerWrite in the profile) also starts herald-egress-owner.
set -eu
cd "$(dirname "$0")"
PROFILE="${HERALD_CONFIG:-../../config/profile.json}"
profile_field() { [ -f "$PROFILE" ] && node -e 'const n=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).network||{};const v=n[process.argv[2]];process.stdout.write(Array.isArray(v)?v.join(","):String(v||""))' "$PROFILE" "$1" || true; }
INTRANET_HOSTS="${INTRANET_HOSTS-$(profile_field intranetHosts)}"
INTRANET_PROXY="${INTRANET_PROXY-$(profile_field intranetProxy)}"
COMPANY_HOSTS="${COMPANY_HOSTS-$(profile_field companyHosts)}"
OWNER_WRITE="${OWNER_WRITE-$(profile_field ownerWrite)}"
# Endpoints of URL-type MCP servers in config/mcp.json (host/path): the proxy lets task containers POST to exactly these.
MCP_FILE="$(dirname "$PROFILE")/mcp.json"
MCP_ENDPOINTS="${MCP_ENDPOINTS-$([ -f "$MCP_FILE" ] && node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).servers||{};process.stdout.write(Object.values(s).filter(x=>x&&x.url).map(x=>{const u=new URL(x.url);return u.host+u.pathname.replace(/\/$/,"")}).join(","))' "$MCP_FILE" || true)}"
DOCKER_BUILDKIT=0 docker build -t herald-egress:1 .
docker network inspect herald-egress-net >/dev/null 2>&1 || docker network create herald-egress-net >/dev/null
docker rm -f herald-egress >/dev/null 2>&1 || true
mkdir -p $DATA/egress && chown 10002 $DATA/egress
docker run -d --name herald-egress --hostname herald-egress --restart unless-stopped \
  --network name=herald-egress-net --network name=herald-internal,ip=172.30.77.60 \
  --memory 512m --cpus 1 --read-only --tmpfs /tmp -e INTRANET_HOSTS="$INTRANET_HOSTS" -e INTRANET_PROXY="$INTRANET_PROXY" -e COMPANY_HOSTS="$COMPANY_HOSTS" -e MCP_ENDPOINTS="$MCP_ENDPOINTS" \
  -v herald-egress-ca:/home/egress/.mitmproxy -v $DATA/egress:/out \
  herald-egress:1
# Guests' tasks (network herald-guest) reach the same read-only proxy at 172.30.78.60.
docker network inspect herald-guest >/dev/null 2>&1 && docker network connect --ip 172.30.78.60 herald-guest herald-egress
sleep 4; ls -la $DATA/egress
# Write-capable twin for server-mediated tools: same CA, writes to intranet hosts only, password-protected.
[ -s $DATA/egress/rw-secret ] || (umask 077; head -c 24 /dev/urandom | base64 | tr -dc A-Za-z0-9 > $DATA/egress/rw-secret)
chown root:root $DATA/egress/rw-secret; chmod 600 $DATA/egress/rw-secret
mkdir -p $DATA/egress-rw-out && chown 10002 $DATA/egress-rw-out
docker rm -f herald-egress-rw >/dev/null 2>&1 || true
docker run -d --name herald-egress-rw --hostname herald-egress-rw --restart unless-stopped \
  --network name=herald-egress-net --network name=herald-internal,ip=172.30.77.61 \
  --memory 512m --cpus 1 --read-only --tmpfs /tmp -e EGRESS_MODE=rw -e INTRANET_HOSTS="$INTRANET_HOSTS" -e INTRANET_PROXY="$INTRANET_PROXY" -e COMPANY_HOSTS="$COMPANY_HOSTS" -e EGRESS_PROXYAUTH="herald:$(cat $DATA/egress/rw-secret)" \
  -v herald-egress-ca:/home/egress/.mitmproxy -v $DATA/egress-rw-out:/out \
  herald-egress:1
# Owner-write twin (opt-in): any method to public hosts, only for requests carrying a grant the Herald server wrote to
# $DATA/egress-owner/grants.json for the owner's own running task, from that task's container. Not on herald-guest.
docker rm -f herald-egress-owner >/dev/null 2>&1 || true
if [ "$OWNER_WRITE" = "true" ]; then
  mkdir -p $DATA/egress-owner $DATA/egress-owner-out && chmod 755 $DATA/egress-owner && chown 10002 $DATA/egress-owner-out
  docker run -d --name herald-egress-owner --hostname herald-egress-owner --restart unless-stopped \
    --network name=herald-egress-net --network name=herald-internal,ip=172.30.77.62 \
    --memory 512m --cpus 1 --read-only --tmpfs /tmp -e EGRESS_MODE=owner -e INTRANET_HOSTS="$INTRANET_HOSTS" -e INTRANET_PROXY="$INTRANET_PROXY" -e COMPANY_HOSTS="$COMPANY_HOSTS" -e MCP_ENDPOINTS="$MCP_ENDPOINTS" \
    -v herald-egress-ca:/home/egress/.mitmproxy -v $DATA/egress-owner-out:/out -v $DATA/egress-owner:/grants:ro \
    herald-egress:1
fi
