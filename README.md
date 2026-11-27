
## Public Client vs Owner Console

- `/` is intentionally a clean communication client: live presence, broadcast/private/admin chat, voice notes, and file sharing.
- `/admin.html` is the protected owner console for audit logs, uploaded-file preview, admin conversations, protection metrics, runtime telemetry, and architecture.
- Internal observability APIs (`/api/dashboard`, `/api/health`, `/api/stats`, `/api/info`) require an authenticated admin session. Docker health checks use the minimal `/healthz` endpoint.

# MensiNet — Event-Driven Linux TCP Platform
> **Windows/WSL quick start:** see [`RUN_WINDOWS_WSL.md`](RUN_WINDOWS_WSL.md) for exact step-by-step commands.

**Project Owner & Developer:** Mensi Borad
**Portfolio focus:** C++17 · Linux · TCP/IP · `epoll` · Non-blocking I/O · Protocol Design · Full Stack · System Design · Deployment

MensiNet is a systems-oriented software engineering project that starts with a custom TCP protocol and evolves it into a small full-stack platform. The core service is written in C++17 on Linux; a separate Node.js web layer exposes browser chat, streaming file uploads and operations APIs while translating those actions into the custom TCP protocol; a browser dashboard visualizes health and runtime metrics; Docker Compose and AWS deployment templates provide reproducible deployment paths.

> Independent educational/portfolio project. It is not affiliated with Qualcomm or any other employer.

### Brand identity

The operations dashboard includes a custom **MensiNet** mark: a network hexagon around the letter **M**, representing connected TCP endpoints, Linux systems networking, and the project name. The vector assets live in `frontend/public/logo.svg` and `frontend/public/favicon.svg`, so they remain crisp at any screen size.

## Why this project exists

The goal is not to build another CRUD application. MensiNet demonstrates how a software engineer can connect low-level systems concepts to product-facing software:

- TCP byte-stream framing and partial reads/writes
- blocking vs event-driven I/O
- Linux `epoll` and non-blocking sockets
- bounded resources, rate limiting, backpressure and upload limits
- request correlation and protocol versioning
- health checks and runtime telemetry
- explicit user-vs-monitor traffic classification
- persistent observability connection that does not inflate user counters
- browser chat + streaming file upload without exposing the raw TCP port
- live Server-Sent Events (SSE) from C++ broadcasts back to browsers
- frontend/backend integration without removing the custom TCP layer
- testability, CI and deployability

## Architecture

```text
                     Browser
                        |
                   HTTP / JSON
                        |
              +---------v----------+
              | Node.js Web Bridge |
              | Chat + Upload + Ops |
              +---------+----------+
                        |
              MensiNet binary protocol
                        |
              +---------v-----------+
              | C++17 TCP Core      |
              | non-blocking epoll  |
              +---------+-----------+
                        |
           +------------+-------------+
           |            |             |
      Messaging    File streaming   Metrics
```

The repository intentionally keeps the web layer separate from the TCP core. This makes the system suitable for explaining **frontend, backend, networking and system-design trade-offs** in one project.

## Two server implementations

### 1. `tcp_server` — baseline threaded model

- one worker thread per client
- blocking socket I/O
- mutex-protected client registry
- per-client send mutex
- useful as a simple correctness-first implementation

### 2. `tcp_server_epoll` — scalable event-driven model

- Linux `epoll`
- non-blocking listener and client sockets
- single event loop monitors many connections
- incremental frame parsing from TCP input buffers
- queued non-blocking writes with `EPOLLOUT`
- 4 MiB per-client outbound queue cap for slow-consumer protection
- up to 4096 admitted active clients by design
- no per-client networking thread

Keeping both versions makes the architectural evolution explicit instead of hiding the trade-off.

## Core protocol

Protocol version: `v1`

```text
[ payload length: 4 ][ version: 1 ][ type: 1 ][ request id: 4 ][ payload ]
```

Implemented message types:

- text
- file metadata
- file chunks
- file completion
- system response
- quit
- role registration (`user` / `monitor`)

Request IDs act as correlation IDs for `/health`, `/stats`, logs and future asynchronous operations.

## Reliability and system-design features

- protocol version validation
- maximum 16 MiB frame payload
- 64 MiB maximum uploaded file
- 64 KiB streaming file chunks
- filename sanitization
- per-client text rate limit
- connection admission limits
- graceful signal-driven process cleanup
- structured timestamped logs
- health endpoint
- live runtime metrics
- non-blocking output queues
- slow-consumer/backpressure disconnect protection

## Full-stack dashboard

The browser client uses guest sessions identified by a user-selected display name; no user account or email setup is required to chat.

The Node.js layer also provides optional verified-user accounts for account-based features. It supports registration, email verification, sign-in, forgot-password and reset-password flows, using Nodemailer when SMTP is configured. Account passwords and verification/reset tokens are managed by the SQLite-backed auth store.

Backend responsibilities:

- serves the frontend
- exposes owner-authenticated `GET /api/dashboard`, `GET /api/health`, `GET /api/stats`, and a minimal public `GET /healthz` for container health checks
- creates one persistent `role=user` TCP connection per guest browser session
- accepts browser chat messages and translates them to MensiNet text frames
- streams browser file uploads to C++ using `FileMeta` / 64 KiB `FileChunk` / `FileEnd` frames
- returns live C++ broadcasts and system events to browsers over Server-Sent Events (SSE)
- keeps one separate persistent TCP monitoring connection to the C++ core
- registers that connection with the protocol role `monitor`
- correlates multiple in-flight TCP requests using request IDs
- measures rolling bridge-to-core round-trip latency
- derives user request, connection and transfer rates from successive snapshots

Frontend responsibilities:

- no-CLI browser client: enter a display name, accept the activity notice, and click Connect
- live chat send/receive view
- file picker, upload progress and C++ completion response
- quick `/health` and `/stats` actions through a real user connection
- live core status and I/O model
- active/max **user** clients and peak concurrent users
- user connections/messages separated from monitoring traffic
- request rate, connection rate and file-transfer rate
- rate-limit, rejection and backpressure metrics
- average/last monitoring round-trip latency
- a dedicated monitoring-plane panel showing health polls, stats polls and bridge reconnects
- automatic refresh every 3 seconds

The monitoring connection is explicitly excluded from user-facing connection and message counters. This prevents dashboard polling from making application traffic look larger than it really is.

Run it locally after starting the C++ server:

```bash
cd frontend
npm ci
MENSINET_HOST=127.0.0.1 MENSINET_PORT=9000 PORT=8081 MENSINET_PUBLIC_URL=http://localhost:8081 node server.js
```

Open:

```text
http://localhost:8081
```

Enter a display name and click **Connect**. Connecting acknowledges the activity notice shown below the name field. A second browser can join with another display name.

## Build on Ubuntu / WSL

```bash
sudo apt update
sudo apt install -y build-essential cmake gdb valgrind
./scripts/build.sh
```

The Node.js web and test layer requires **Node.js 22 or newer** and npm.

Run automated tests:

```bash
ctest --test-dir build --output-on-failure
npm --prefix frontend test
```

Verify that dashboard polling is separated from real user traffic:

```bash
./scripts/verify_observability.sh
```

Verify browser chat/file integration end-to-end:

```bash
./scripts/verify_web_client.sh
```

The verification script starts the epoll core and dashboard on temporary ports, confirms that monitoring creates one persistent `monitor` connection without increasing user counters, then sends 10 real stress clients and checks that only the user metrics increase.

## Run the recommended epoll server

```bash
./build/tcp_server_epoll 9000
```

Run a CLI client:

```bash
./build/tcp_client 127.0.0.1 9000
```

Commands:

```text
/health
/stats
/file sample_files/demo.txt
/quit
```

Run the baseline threaded server for comparison:

```bash
./build/tcp_server 9000
```

## Stress validation

```bash
./build/stress_client 127.0.0.1 9000 100
```

During development, the epoll implementation was validated with 100 concurrent health-check clients plus file-transfer testing. Reproduce benchmark numbers on your own machine before quoting them on a resume or in an interview.

## Docker deployment

```bash
docker compose up --build
```

Services:

- raw TCP core: private to the Compose network
- web dashboard/API: `http://localhost:8081` by default

Docker binds the dashboard to host port `8081` by default. To choose another available port:

```powershell
$env:MENSINET_DASHBOARD_PORT = "8081"
docker compose up --build
```

Then open `http://localhost:8081`. The override applies to the host port and the default email-link URL; the dashboard still listens on port `8080` inside its container. Set `MENSINET_PUBLIC_URL` explicitly when using a non-local address or HTTPS.

See [`deployment/DEPLOYMENT.md`](deployment/DEPLOYMENT.md) and the complete [`deployment/AWS_EC2_STEP_BY_STEP.md`](deployment/AWS_EC2_STEP_BY_STEP.md).

## System-design topics demonstrated

- thread-per-client vs event-driven I/O
- `epoll` readiness notification
- blocking vs non-blocking sockets
- partial reads and writes
- application-level framing over TCP
- incremental parsing
- output buffering and backpressure
- rate limiting and admission control
- protocol compatibility/versioning
- request correlation
- observability and health checks
- stateful TCP connections behind load balancers
- vertical vs horizontal scaling
- separating data plane and control/observability plane

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/INTERVIEW.md`](docs/INTERVIEW.md).

## Where this pattern can be used

The project is a portfolio implementation, but similar building blocks appear in:

- IoT and embedded gateways
- device telemetry collectors
- persistent device-control channels
- networked tools and agents
- firmware/file-transfer services
- multiplayer/game session services
- internal binary protocol services
- edge gateways maintaining many long-lived connections

## High-value next improvements

1. bounded worker pool for CPU/storage-heavy tasks while `epoll` remains the I/O layer
2. TLS/OpenSSL
3. stronger role-based authorization and production identity controls
4. SHA-256 file integrity verification
5. persistent metrics exporter
6. durable/object storage for uploads
7. expanded automated end-to-end tests for the dashboard/API
8. infrastructure-as-a-code and a cloud deployment pipeline

## Resume-ready positioning

**MensiNet — Event-Driven Linux TCP Platform | C++17, Linux, epoll, TCP/IP, Node.js, Docker**

- Engineered a versioned TCP service in C++17 using Linux `epoll` and non-blocking sockets, with incremental frame parsing, request correlation, queued writes and bounded backpressure for concurrent long-lived connections.
- Implemented production-inspired controls including rate limiting, connection/file limits, chunked file streaming, health checks, runtime telemetry, structured logging and graceful process cleanup.
- Built a Node.js REST bridge and browser operations dashboard over the custom binary protocol, and packaged the multi-service architecture with Docker Compose plus automated CMake/CTest CI workflows.

## Author

**Mensi Borad**
Final-Year Computer Engineering Student
Software Engineering · C++ · Linux · Systems Programming · Full Stack

### Authorship note

This repository is intended to represent Mensi Borad's engineering ownership, testing, learning and ability to explain and extend the system. Development tools and assistants can be used as aids; every feature presented in an interview should be understood, reproducible and modifiable by the author.

## Owner audit dashboard (privacy-aware)

MensiNet can optionally keep an owner-visible audit trail for public browser users. This is **not enabled as covert monitoring**: the Browser Client shows a required consent notice before it creates a session.

When enabled, the protected owner console at `/admin.html` can show:

- connected browser user's display name
- connect/disconnect timestamps
- messages sent through the web client
- `/health` and `/stats` commands used by that browser session
- uploaded file name and size
- authenticated download of the actual uploaded file

Uploaded files use a unique internal storage name to prevent two users uploading `resume.pdf` from overwriting each other. The original filename remains visible to the owner.

### Enable owner access locally / with Docker Compose

Create a local `.env` file (do **not** commit it):

```bash
cat > .env <<'ENV'
MENSINET_ADMIN_PASSWORD=replace-with-a-long-random-password
ENV
chmod 600 .env
```

Then start/recreate the stack:

```bash
docker compose up -d --build
```

Open:

```text
http://localhost:8081/admin.html
```

On AWS behind Nginx:

```text
http://YOUR_DOMAIN_OR_ELASTIC_IP/admin.html
```

Use HTTPS before treating the owner login as production-ready. The Docker setup stores audit data in the `mensinet_admin_data` volume and mounts uploaded files into the dashboard container for authenticated owner downloads.

### Privacy note

Do not ask users to upload confidential or sensitive documents to a public portfolio demo. If this evolves beyond a demo, add a retention policy, deletion controls, HTTPS, stronger identity/authentication, and a proper privacy notice.

### Owner Console UI (updated)

The protected `/admin.html` console now includes a production-style owner workspace with live KPI cards, connected-user cards, searchable and filterable audit events, user filtering, a dedicated uploaded-files view, authenticated file downloads, CSV audit export, and optional 15-second auto-refresh. The underlying audit API and consent model remain unchanged.

### Content moderation, IP bans, and audio reports

The owner console includes **IP Bans** and **Audio Reports** sections. Sign in with `MENSINET_ADMIN_PASSWORD` to create permanent or timed IP bans, check an address, and remove a ban. Ban records (address, reason, time, owner, type, and expiry) are stored in the persistent `mensinet_moderation` Docker volume. New TCP connections are rejected by both core server implementations; active web sessions are disconnected when their IP is banned.

The web gateway and TCP core reject selected sexual terms, threats, profanity, configured terms, and repeated identical messages. To add comma-separated terms, set `MENSINET_BLOCKED_TERMS` in the root `.env` file and recreate the containers. This is a basic English-language heuristic, not semantic or multilingual moderation; it can miss harmful content or block harmless text. Review moderation events in the owner audit log. A ban applies to an IP address, so it can affect people sharing a network and can be bypassed if the sender changes addresses. If the dashboard is behind a reverse proxy, set `MENSINET_TRUSTED_PROXIES` to the proxy's exact IP address(es) so the gateway can safely use the forwarded client address; do not trust arbitrary client-provided forwarding headers.

Voice-note uploads are limited to 64 MiB and checked against supported audio file signatures. Users can report voice notes for manual owner review; the owner can listen, dismiss a report, permanently remove the stored audio, or ban the sender IP. Audio is not transcribed or automatically classified. Image uploads remain enabled and unscanned by design.

Add configuration to the root `.env` file (keep it out of version control), then rebuild:

```dotenv
MENSINET_ADMIN_PASSWORD=use-a-long-random-secret
MENSINET_BLOCKED_TERMS=term1,term2
MENSINET_TRUSTED_PROXIES=127.0.0.1
```

`MENSINET_TRUSTED_PROXIES` is only needed when a trusted reverse proxy sits in front of the dashboard. After changing environment values, run `docker compose up -d --build` and sign in at `/admin.html`.


## Multi-user direct chat and file exchange

The browser interaction layer now supports three communication targets:

- **Everyone** — existing broadcast chat through the C++17 MensiNet TCP data plane.
- **Admin** — private user-to-owner messages and files visible in the protected owner console.
- **Specific online user** — private browser-to-browser messages and file shares selected from the live peer list.

Direct browser messages are routed by the Node.js session gateway so they are not broadcast to unrelated users. File uploads still stream through the custom MensiNet TCP file protocol into the C++ core; after the upload completes, the intended recipient receives a private expiring download card. Voice notes are recorded in the browser with `MediaRecorder`, use the same upload/share path, and play in the chat; microphone permission is required. The owner console can reply to any connected user and send files back through the same C++ upload path.

### Owner conversation workflow

1. Sign in at `/admin.html`.
2. Open **Conversations**.
3. Select a connected user.
4. Review that user's messages/files sent to Admin.
5. Reply privately or send a file.

All direct/admin message and file-transfer actions are added to the audit log. The existing user consent notice remains enabled.


### File delivery and owner preview
- Recipient users receive an authenticated **Download to device** action. The server sends `Content-Disposition: attachment`, so the browser downloads the file using the user's normal download settings (typically the Downloads folder).
- The protected owner console provides **Open** and **Download** actions. PDF, PNG/JPEG/WebP/GIF, and text/code formats can be previewed directly inside the admin dashboard. Unsupported formats fall back to download.
- Admin previews stay behind the existing HttpOnly admin session and are served with `no-store` and `nosniff` headers. HTML/JS are previewed as plain text rather than executed.

## Live online-user presence

Connected browser users now see a live **Online Users** panel with the total number of active user sessions. Selecting a user sets both the chat recipient and file recipient to that session, enabling one-click private messaging and private document transfer. The presence list refreshes every 5 seconds and automatically drops disconnected sessions.


### First-visit branded loader
The public client shows the MensiNet launch animation for about 2.8 seconds on the first visit in a browser. A localStorage marker makes later visits use a short ~0.7 second loader, keeping repeat navigation fast.
