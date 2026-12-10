#!/bin/sh
# Install code only. Does not export credentials or start the bridge.
set -eu
[ "$(id -u)" = 0 ] || { echo 'Run as root'; exit 1; }
cd "$(dirname "$0")"
apt-get update
apt-get install -y python3 python3-aiohttp ca-certificates
id alice-cloud >/dev/null 2>&1 || useradd --system --home-dir /var/lib/alice-cloud --shell /usr/sbin/nologin alice-cloud
install -d -m 0755 /opt/alice-cloud /opt/alice-cloud/vendor
install -m 0644 bridge.py /opt/alice-cloud/bridge.py
install -m 0644 vendor/yandex_session.py vendor/LICENSE.md /opt/alice-cloud/vendor/
install -d -o alice-cloud -g alice-cloud -m 0700 /etc/alice-cloud /var/lib/alice-cloud
install -m 0644 alice-cloud.service /etc/systemd/system/alice-cloud.service
systemctl daemon-reload
echo 'Code installed; service is not started. Transfer private config, run --check, then stop the old bridge before enabling this service.'
