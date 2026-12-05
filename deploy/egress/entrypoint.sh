#!/bin/sh
# Make sure the CA exists, publish a trust bundle (system roots + this CA) for workers, then serve.
set -eu
[ -f "$HOME/.mitmproxy/mitmproxy-ca-cert.pem" ] || timeout 5 mitmdump -q --set confdir="$HOME/.mitmproxy" >/dev/null 2>&1 || true
cat /etc/ssl/certs/ca-certificates.crt "$HOME/.mitmproxy/mitmproxy-ca-cert.pem" > /out/ca-bundle.pem.tmp && mv /out/ca-bundle.pem.tmp /out/ca-bundle.pem
cp "$HOME/.mitmproxy/mitmproxy-ca-cert.pem" /out/egress-ca.pem
exec mitmdump ${EGRESS_PROXYAUTH:+--proxyauth "$EGRESS_PROXYAUTH"} --listen-host 0.0.0.0 --listen-port 8080 --set connection_strategy=lazy --set block_global=false \
  --set stream_large_bodies=5m --set flow_detail=0 -s /opt/egress/policy.py
