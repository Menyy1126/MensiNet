#!/usr/bin/env bash
set -euo pipefail

CORE_PORT=${CORE_PORT:-19100}
WEB_PORT=${WEB_PORT:-18180}
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
AUTH_DIR="$(mktemp -d)"
BASE="http://127.0.0.1:$WEB_PORT"
COOKIE_ADMIN="$AUTH_DIR/admin.cookies"

cleanup() {
  if [[ -n "${WEB_PID:-}" ]]; then kill "$WEB_PID" 2>/dev/null || true; wait "$WEB_PID" 2>/dev/null || true; fi
  if [[ -n "${CORE_PID:-}" ]]; then kill "$CORE_PID" 2>/dev/null || true; wait "$CORE_PID" 2>/dev/null || true; fi
  rm -rf "$AUTH_DIR"
}
trap cleanup EXIT

mkdir -p "$AUTH_DIR"
./build/tcp_server_epoll "$CORE_PORT" >/tmp/mensinet-webtest-core.log 2>&1 & CORE_PID=$!
MENSINET_HOST=127.0.0.1 MENSINET_PORT="$CORE_PORT" PORT="$WEB_PORT" ADMIN_DATA_DIR="$AUTH_DIR" MENSINET_PUBLIC_URL="$BASE" MENSINET_ADMIN_PASSWORD="${MENSINET_ADMIN_PASSWORD:-test-admin-pass}" node frontend/server.js >/tmp/mensinet-webtest-node.log 2>&1 & WEB_PID=$!
sleep 1

A=$(curl -fsS -X POST "$BASE/api/session" -H 'Content-Type: application/json' --data '{"name":"BrowserA","consent":true}')
B=$(curl -fsS -X POST "$BASE/api/session" -H 'Content-Type: application/json' --data '{"name":"BrowserB","consent":true}')
A_ID=$(node -e 'let x="";process.stdin.on("data",d=>x+=d).on("end",()=>console.log(JSON.parse(x).session))' <<<"$A")
B_ID=$(node -e 'let x="";process.stdin.on("data",d=>x+=d).on("end",()=>console.log(JSON.parse(x).session))' <<<"$B")

curl -fsS -X POST "$BASE/api/message?session=$A_ID" -H 'Content-Type: application/json' --data '{"message":"hello from browser A"}' >/dev/null
curl -fsS -X POST "$BASE/api/message?session=$B_ID" -H 'Content-Type: application/json' --data '{"message":"hello from browser B"}' >/dev/null
UPLOAD=$(curl -fsS -X POST "$BASE/api/upload?session=$A_ID&filename=demo.txt" -H 'Content-Type: application/octet-stream' --data-binary @sample_files/demo.txt)
curl -fsS -c "$COOKIE_ADMIN" -X POST "$BASE/api/admin/login" -H 'Content-Type: application/json' --data "{\"password\":\"${MENSINET_ADMIN_PASSWORD:-test-admin-pass}\"}" >/dev/null
DASH=$(curl -fsS -b "$COOKIE_ADMIN" "$BASE/api/dashboard")

node - <<'NODE' "$UPLOAD" "$DASH"
const upload = JSON.parse(process.argv[2]);
const dash = JSON.parse(process.argv[3]);
const s = dash.core.stats;
if (!upload.ok || upload.bytes !== 38) throw new Error('browser upload verification failed');
if (Number(s.active_clients) !== 2) throw new Error(`expected 2 active users, got ${s.active_clients}`);
if (Number(s.messages_processed) < 2) throw new Error('expected at least 2 user messages');
if (Number(s.files_received) < 1 || Number(s.file_bytes_received) < 38) throw new Error('file metrics did not update');
console.log('PASS browser sessions:', s.active_clients);
console.log('PASS messages:', s.messages_processed);
console.log('PASS file:', upload.filename, upload.bytes, 'bytes');
console.log('PASS monitoring clients:', s.active_monitoring_clients);
NODE
