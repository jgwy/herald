#!/bin/bash
set -euo pipefail
. "$(dirname "$0")/instance.sh"
unit_dir="${HERALD_SYSTEMD_DIR:-/etc/systemd/system}"
if [ "${HERALD_LOW_MEMORY:-0}" = 1 ] && [ ! -f "$HERALD_APP_DIR/deploy/compile-cache.mjs" ]; then
  echo "Missing $HERALD_APP_DIR/deploy/compile-cache.mjs for low-memory startup" >&2
  exit 1
fi
install -d -m 700 "$HERALD_ETC_DIR" "$HERALD_DATA"
# A custom profile may live in the key directory. Never change its parent's permissions.
(umask 077; mkdir -p "$(dirname "$HERALD_CONFIG")/library" "$(dirname "$HERALD_KEY")" "$HERALD_DATA/extensions" "$HERALD_DATA/skills")
if [ ! -f "$HERALD_KEY" ]; then
  (umask 077; set -C; head -c 32 /dev/urandom > "$HERALD_KEY")
elif [ "$(wc -c < "$HERALD_KEY")" -ne 32 ]; then
  echo "Expected a 32-byte master key. The existing file was left unchanged." >&2
  exit 1
fi
if [ ! -f "$HERALD_CONFIG" ]; then
  profile_example="$HERALD_APP_DIR/deploy/profile.example.json"
  if [ ! -f "$profile_example" ] && [ -f "$HERALD_APP_DIR/config/profile.example.json" ]; then
    profile_example="$HERALD_APP_DIR/config/profile.example.json"
  fi
  install -m 600 "$profile_example" "$HERALD_CONFIG"
  echo "Created $HERALD_CONFIG from the example. Edit it, then run systemctl restart $HERALD_SERVICE"
fi
# The task networks have no route out. The egress proxy is the only way to the web.
docker network inspect "$HERALD_NET_INTERNAL" >/dev/null 2>&1 || docker network create --internal --subnet "$HERALD_SUBNET_INTERNAL" --gateway "$HERALD_GW_INTERNAL" "$HERALD_NET_INTERNAL"
docker network inspect "$HERALD_NET_GUEST" >/dev/null 2>&1 || docker network create --internal --subnet "$HERALD_SUBNET_GUEST" --gateway "$HERALD_GW_GUEST" "$HERALD_NET_GUEST"
unit=$(node "$instance_dir/instance.mjs" unit)
printf '%s\n' "$instance_settings" > "$HERALD_ETC_DIR/instance.env"
printf '%s\n' "$unit" > "$unit_dir/$HERALD_SERVICE.service"
chmod 644 "$unit_dir/$HERALD_SERVICE.service"
systemctl daemon-reload
systemctl enable --now "$HERALD_SERVICE"
echo "Dashboard (port $HERALD_PORT): open it and enter the setup token from $HERALD_DATA/control/setup-token"
