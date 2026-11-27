# MensiNet Deployment Guide

## Local deployment with Docker Compose

The deployment contains two independently deployable services:

1. **mensinet-core** — C++17 non-blocking `epoll` TCP service on port `9000`
2. **mensinet-dashboard** — Node.js browser chat/file bridge + HTTP/REST/SSE operations dashboard on port `8080`

```bash
docker compose up --build
```

Then open:

```text
http://localhost:8080
```

If host port `8080` is unavailable on Windows, set a different host port in PowerShell and open that port instead:

```powershell
$env:MENSINET_DASHBOARD_PORT = "8081"
docker compose up --build
```

Then open `http://localhost:8081`. The dashboard continues listening on port `8080` inside the container.

The browser can create real user sessions, send messages and stream file uploads through the Node bridge. A CLI client can still connect directly to raw TCP port `9000` for local development.

## Why two services?

The raw TCP core and the web layer have different responsibilities and scaling characteristics. Keeping them separate preserves the low-level protocol while allowing normal browser clients to use HTTP/JSON for commands/uploads and SSE for live events.

```text
Browser
  |
HTTP/JSON + SSE :8080
  |
Web bridge / Dashboard service
  |
MensiNet binary protocol
  |
C++ epoll core :9000
```

## Cloud deployment model

For a small portfolio deployment, one Linux VM can run both services. Put Nginx in front, expose only 80/443 publicly, and keep ports 8080/9000 private.

For a more production-oriented design:

```text
Internet
   |
   +---------------- HTTPS ----------------+
   |                                       |
HTTP load balancer                    TCP load balancer
   |                                       |
Dashboard/API replicas               MensiNet core replicas
   |                                       |
Central logs/metrics              Shared durable state (if required)
```

### AWS-oriented mapping

- Dashboard/API: container service or VM behind an HTTP/HTTPS load balancer.
- Raw MensiNet TCP service: expose through a TCP-capable load balancer rather than an HTTP-only proxy.
- TLS should terminate at the appropriate boundary or be implemented end-to-end for the custom TCP protocol.
- Persist received files in object storage rather than local container disk if multiple core replicas are used.
- Export telemetry to a centralized metrics/logging system.

## Environment variables

Web bridge / Dashboard service:

```text
PORT=8080
MENSINET_HOST=mensinet-core
MENSINET_PORT=9000
```

## Production hardening still needed

Before calling this an internet-facing production service, add:

- authentication and authorization
- TLS for the raw TCP protocol
- file-integrity verification
- persistent storage/object storage
- externally aggregated metrics
- secrets management
- automated deployment pipeline
- firewall/security-group restrictions
- resource limits and container health policies


## AWS EC2

For the concrete Nginx + systemd deployment that lets any remote PC use browser chat and file upload, see [`AWS_EC2_STEP_BY_STEP.md`](AWS_EC2_STEP_BY_STEP.md). Templates live in `deployment/aws/`.
