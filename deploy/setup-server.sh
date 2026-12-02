#!/usr/bin/env bash
# One-time preparation of a fresh Ubuntu 24.04 server (any VPS, e.g. 4 cores / 8 GB). Run as root:
#   bash setup-server.sh
# It installs Docker, a firewall (only SSH, HTTP, HTTPS open), fail2ban, automatic security updates,
# swap, and a daily database backup. It does NOT turn off SSH passwords; do that yourself after
# confirming key login works (see README, server section).
set -euo pipefail

APP_DIR=/opt/asmani

echo "== packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get -y upgrade
apt-get install -y ca-certificates curl gnupg ufw fail2ban unattended-upgrades rsync sqlite3

echo "== docker (official apt repository)"
if ! command -v docker >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker

echo "== firewall"
ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp
ufw --force enable

echo "== fail2ban (blocks repeated SSH login failures)"
cat > /etc/fail2ban/jail.local <<'EOF'
[sshd]
enabled = true
maxretry = 5
findtime = 10m
bantime = 1h
EOF
systemctl enable --now fail2ban
systemctl restart fail2ban

echo "== automatic security updates"
dpkg-reconfigure -f noninteractive unattended-upgrades

echo "== swap (2 GB) if missing"
if ! swapon --show | grep -q .; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "== app folder"
mkdir -p "$APP_DIR"

echo "== daily database backup at 03:30 (kept 30 days inside the data volume)"
cat > /etc/cron.d/asmani-backup <<EOF
30 3 * * * root cd $APP_DIR/deploy && docker compose exec -T app node src/cli.js backup >> /var/log/asmani-backup.log 2>&1
EOF

echo
echo "Done. Next: copy the project to $APP_DIR, create $APP_DIR/deploy/.env (chmod 600), then:"
echo "  cd $APP_DIR/deploy && docker compose up -d --build"
echo "  docker compose exec app node src/cli.js admin-create <username>"
