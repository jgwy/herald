#!/bin/bash
set -euo pipefail
install -d -m 700 /etc/herald /srv/herald
if [ ! -f /etc/herald/master.key ]; then
  umask 077
  head -c 32 /dev/urandom > /etc/herald/master.key
fi
# The deployment's personal settings (owner, time zone, public URL…); edit it before starting. See config/README.md.
if [ ! -f /opt/herald/app/config/profile.json ]; then
  install -m 644 /opt/herald/app/config/profile.example.json /opt/herald/app/config/profile.json
  echo "Created /opt/herald/app/config/profile.json from the example: edit it, then: systemctl restart herald"
fi
# The task networks (no route out; the egress proxy is the only way to the web). See docs/en/getting-started.md.
docker network inspect herald-internal >/dev/null 2>&1 || docker network create --internal --subnet 172.30.77.0/24 --gateway 172.30.77.1 herald-internal
docker network inspect herald-guest >/dev/null 2>&1 || docker network create --internal --subnet 172.30.78.0/24 --gateway 172.30.78.1 herald-guest
install -m 644 /opt/herald/app/deploy/herald.service /etc/systemd/system/herald.service
systemctl daemon-reload
systemctl enable --now herald
echo "Dashboard: open it and enter the setup token from /srv/herald/control/setup-token (also in: journalctl -u herald | grep setup)"
