#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="${PROJECT_DIR:-/home/ubuntu/mensinet}"
if [[ "$PROJECT_DIR" != "/home/ubuntu/mensinet" ]]; then
  echo "This helper assumes PROJECT_DIR=/home/ubuntu/mensinet because the service templates use that path."
  echo "Edit deployment/aws/*.service first if you want a different location."
  exit 1
fi

sudo cp deployment/aws/mensinet-core.service /etc/systemd/system/mensinet-core.service
sudo cp deployment/aws/mensinet-web.service /etc/systemd/system/mensinet-web.service
sudo cp deployment/aws/nginx-mensinet.conf /etc/nginx/sites-available/mensinet
sudo ln -sf /etc/nginx/sites-available/mensinet /etc/nginx/sites-enabled/mensinet
sudo rm -f /etc/nginx/sites-enabled/default

sudo nginx -t
sudo systemctl daemon-reload
sudo systemctl enable --now mensinet-core
sudo systemctl enable --now mensinet-web
sudo systemctl enable --now nginx
sudo systemctl restart nginx

echo
sudo systemctl --no-pager --full status mensinet-core | sed -n '1,12p' || true
sudo systemctl --no-pager --full status mensinet-web | sed -n '1,12p' || true

echo
printf 'Local checks:\n'
curl -fsS http://127.0.0.1:8080/healthz && echo
