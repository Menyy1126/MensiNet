# MensiNet — AWS EC2 Deployment (Browser Chat + File Upload)

This deployment keeps the raw C++ TCP core private. Remote users only need a browser.

```text
Remote browser
  |  HTTP/HTTPS
  v
Nginx :80/:443
  |
  v
Node.js web app :8080 (localhost)
  |  persistent MensiNet TCP sessions
  v
C++17 epoll core :9000 (localhost)
  |
  +-- chat / file streaming / metrics
```

## 1. Launch an Ubuntu EC2 instance

Recommended for a portfolio/demo: Ubuntu x86_64, `t3.small` or similar, 15–20 GiB storage.

Security-group inbound rules:

- SSH 22 — **your IP only**
- HTTP 80 — `0.0.0.0/0`
- HTTPS 443 — `0.0.0.0/0` when TLS is configured
- **Do not open 9000 or 8080 publicly**

AWS documents 80/443 as the normal public web-server rules. Keep SSH restricted to your address.

## 2. Connect to Ubuntu

Ubuntu's default EC2 username is normally `ubuntu`.

```bash
ssh -i mensinet-key.pem ubuntu@YOUR_PUBLIC_IP
```

You can also use EC2 Instance Connect from the AWS console when the instance/network configuration supports it.

## 3. Install dependencies

```bash
sudo apt update
sudo apt install -y build-essential cmake git nginx nodejs npm curl
```

## 4. Put the project at `/home/ubuntu/mensinet`

Preferred: push this repository to GitHub, then:

```bash
cd /home/ubuntu
git clone https://github.com/YOUR_USERNAME/mensinet.git mensinet
cd mensinet
```

Or upload/copy the extracted project and ensure the final path is exactly:

```text
/home/ubuntu/mensinet
```

## 5. Build the C++ core

```bash
cd /home/ubuntu/mensinet
chmod +x scripts/build.sh
./scripts/build.sh
ctest --test-dir build --output-on-failure
```

## 6. Test manually before creating services

Terminal/session A:

```bash
./build/tcp_server_epoll 9000
```

Terminal/session B:

```bash
MENSINET_HOST=127.0.0.1 MENSINET_PORT=9000 PORT=8080 node frontend/server.js
```

On the EC2 instance:

```bash
curl http://127.0.0.1:8080/healthz
```

Stop both manual processes with `Ctrl+C` before continuing.

## 7. Install systemd + Nginx configuration

```bash
cd /home/ubuntu/mensinet
chmod +x deployment/aws/install-services.sh
./deployment/aws/install-services.sh
```

The helper installs:

- `mensinet-core.service`
- `mensinet-web.service`
- Nginx reverse proxy configuration

## 8. Check service status

```bash
sudo systemctl status mensinet-core
sudo systemctl status mensinet-web
sudo systemctl status nginx
```

Logs:

```bash
sudo journalctl -u mensinet-core -f
sudo journalctl -u mensinet-web -f
```

## 9. Open MensiNet from another PC

In any browser:

```text
http://YOUR_EC2_PUBLIC_IP
```

The remote PC does **not** need C++, WSL, Node.js, or the source code.

Use **Browser Client** on the page:

1. enter a display name
2. click **Connect**
3. type a message and click **Send**
4. choose a local file
5. click **Upload to MensiNet**
6. watch upload progress and the live C++ response
7. watch dashboard metrics update automatically

Open the same URL on a second PC/browser and connect with another name to demonstrate live message delivery between two real web sessions.

## 10. Keep port 9000 private

The important security boundary is:

```text
Internet -> Nginx :80/:443 -> Node :8080 -> C++ :9000
```

Do not create an EC2 security-group rule for `9000`. The Node bridge talks to it over localhost.

## 11. Stable IP / domain

An EC2 public address can change depending on how the instance is managed. If you need a stable address, associate an Elastic IP or point a domain at a stable endpoint. AWS charges for public IPv4 addresses, including Elastic IPs, so check current AWS pricing before keeping one allocated.

## 12. HTTPS before sharing widely

For a public portfolio deployment, add a domain and HTTPS. Nginx is already the public boundary, so TLS can terminate there. Keep the C++ core private behind Node.

## Updating the deployed app later

```bash
cd /home/ubuntu/mensinet
git pull
./scripts/build.sh
sudo systemctl restart mensinet-core mensinet-web
sudo nginx -t && sudo systemctl reload nginx
```

## Troubleshooting

### Browser says core offline

```bash
sudo systemctl status mensinet-core
sudo journalctl -u mensinet-core -n 100 --no-pager
```

### Website does not open

```bash
sudo nginx -t
sudo systemctl status nginx
curl http://127.0.0.1:8080/healthz
```

Also verify EC2 security group allows inbound TCP 80.

### Live chat connects but events do not appear

The Nginx template disables proxy buffering for Server-Sent Events. Confirm you installed `deployment/aws/nginx-mensinet.conf` and reloaded Nginx.

### File upload returns 413

MensiNet intentionally limits browser uploads to 64 MiB. Nginx is also configured with `client_max_body_size 64M`.

## Owner audit dashboard (Docker Compose deployment)

The Docker Compose version can persist a privacy-aware owner audit trail. Before recreating the containers, create a secret `.env` file on EC2:

```bash
cd /home/ubuntu/MensiNet
cat > .env <<'ENV'
MENSINET_ADMIN_PASSWORD=replace-this-with-a-long-random-password
ENV
chmod 600 .env
```

Rebuild/recreate:

```bash
sudo docker compose up -d --build
sudo docker compose ps
```

Public users must accept the logging notice before connecting. The site owner can then open:

```text
http://YOUR_ELASTIC_IP/admin.html
```

After a domain + HTTPS is configured, use:

```text
https://YOUR_DOMAIN/admin.html
```

The owner console displays browser-user names, sent messages, session connect/disconnect events, uploaded filenames/sizes, and authenticated download links for uploaded files. Audit metadata is persisted in the `mensinet_admin_data` Docker volume; uploaded files remain in `mensinet_files` and are mounted read-only into the dashboard container.

Do not put the real admin password in GitHub or `docker-compose.yml`. Keep `.env` out of version control.
