#!/bin/bash
# watch-agent relay installer for Aliyun (run as root on the server)
# Usage: bash install-relay.sh <relay-domain>   e.g. bash install-relay.sh relay.yourdomain.com
set -e
DOMAIN="${1:?usage: bash install-relay.sh <relay-domain>}"
APP_DIR=/opt/watch-agent-relay
PORT=8787

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found, installing..."
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -y && apt-get install -y nodejs
  elif command -v yum >/dev/null 2>&1; then
    yum install -y nodejs || dnf install -y nodejs
  fi
fi
node -v

mkdir -p "$APP_DIR"
cp "$(dirname "$0")/server.js" "$APP_DIR/server.js"
echo '{"type":"module"}' > "$APP_DIR/package.json"
id watchrelay >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin watchrelay 2>/dev/null || useradd -r -s /sbin/nologin watchrelay
chown -R watchrelay:watchrelay "$APP_DIR"

cat > /etc/systemd/system/watch-agent-relay.service <<EOF
[Unit]
Description=watch-agent relay
After=network.target
[Service]
User=watchrelay
WorkingDirectory=$APP_DIR
Environment=PORT=$PORT HOST=127.0.0.1
ExecStart=$(command -v node) $APP_DIR/server.js
Restart=always
RestartSec=3
MemoryMax=256M
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now watch-agent-relay
sleep 1
curl -s http://127.0.0.1:$PORT/health; echo

# nginx reverse proxy vhost (HTTP first; certbot adds HTTPS)
if [ -d /etc/nginx/conf.d ]; then
  cat > /etc/nginx/conf.d/watch-agent-relay.conf <<EOF
server {
    listen 80;
    server_name $DOMAIN;
    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_read_timeout 40s;
    }
}
EOF
  nginx -t && systemctl reload nginx
  echo "nginx vhost written for $DOMAIN"
  echo "Next: point DNS A record $DOMAIN -> this server, then run:"
  echo "  certbot --nginx -d $DOMAIN   (install certbot first if needed)"
else
  echo "nginx conf.d not found; add a reverse proxy for $DOMAIN -> 127.0.0.1:$PORT manually"
fi
echo "Done. Relay health: https://$DOMAIN/health"
