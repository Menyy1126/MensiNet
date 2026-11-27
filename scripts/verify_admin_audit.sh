#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CORE_PORT="${CORE_PORT:-19100}"
WEB_PORT="${WEB_PORT:-18100}"
ADMIN_PASSWORD="${MENSINET_ADMIN_PASSWORD:-MensiNet-Test-Admin-Only}"
TMP_DIR="$(mktemp -d)"
CORE_PID=""
WEB_PID=""

cleanup() {
  if [[ -n "$WEB_PID" ]]; then kill "$WEB_PID" 2>/dev/null || true; wait "$WEB_PID" 2>/dev/null || true; fi
  if [[ -n "$CORE_PID" ]]; then kill "$CORE_PID" 2>/dev/null || true; wait "$CORE_PID" 2>/dev/null || true; fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

mkdir -p "$TMP_DIR/received_files" "$TMP_DIR/admin_data"
cmake -S "$ROOT/backend" -B "$ROOT/build" -DCMAKE_BUILD_TYPE=Release >/dev/null
cmake --build "$ROOT/build" -j2 --target tcp_server_epoll >/dev/null

(
  cd "$TMP_DIR"
  "$ROOT/build/tcp_server_epoll" "$CORE_PORT" >core.log 2>&1
) &
CORE_PID=$!

MENSINET_HOST=127.0.0.1 \
MENSINET_PORT="$CORE_PORT" \
PORT="$WEB_PORT" \
MENSINET_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
ADMIN_DATA_DIR="$TMP_DIR/admin_data" \
RECEIVED_FILES_DIR="$TMP_DIR/received_files" \
MENSINET_PUBLIC_URL="http://127.0.0.1:$WEB_PORT" \
node "$ROOT/frontend/server.js" >"$TMP_DIR/web.log" 2>&1 &
WEB_PID=$!

sleep 1
python3 - "$ROOT" "$WEB_PORT" "$ADMIN_PASSWORD" <<'PY'
import http.cookiejar, json, pathlib, sys, urllib.error, urllib.parse, urllib.request
root = pathlib.Path(sys.argv[1])
port = sys.argv[2]
password = sys.argv[3]
base = f"http://127.0.0.1:{port}"

def call(path, method="GET", payload=None, opener=None, headers=None):
    data = None
    h = dict(headers or {})
    if payload is not None:
        data = json.dumps(payload).encode()
        h.setdefault("Content-Type", "application/json")
    request = urllib.request.Request(base + path, data=data, method=method, headers=h)
    op = opener or urllib.request.build_opener()
    try:
        with op.open(request, timeout=8) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()

status, _ = call("/api/session", "POST", {"name":"AuditTest", "consent":False})
assert status == 400, status
status, raw = call("/api/session", "POST", {"name":"AuditTest", "consent":True})
assert status == 201, (status, raw)
session = json.loads(raw)["session"]
status, _ = call(f"/api/message?session={session}", "POST", {"message":"owner audit test"})
assert status == 200, status
payload = (root / "sample_files" / "demo.txt").read_bytes()
request = urllib.request.Request(
    base + f"/api/upload?session={urllib.parse.quote(session)}&filename=demo.pdf",
    data=payload,
    method="POST",
    headers={"Content-Type":"application/pdf", "Content-Length":str(len(payload))},
)
with urllib.request.urlopen(request, timeout=8) as response:
    assert response.status == 200

jar = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
status, _ = call("/api/admin/login", "POST", {"password":password}, opener)
assert status == 200, status
status, raw = call("/api/admin/audit?limit=50", opener=opener)
assert status == 200, status
events = json.loads(raw)["events"]
assert any(e.get("kind") == "message" and e.get("name") == "AuditTest" and e.get("message") == "owner audit test" for e in events)
file_event = next(e for e in events if e.get("kind") == "file_uploaded" and e.get("name") == "AuditTest")
file_url = "/api/admin/file/" + urllib.parse.quote(file_event["stored_filename"]) + "?name=demo.pdf"
status, downloaded = call(file_url, opener=opener)
assert status == 200 and downloaded == payload
print("ADMIN_AUDIT_VERIFIED")
print(json.dumps({"user":"AuditTest","events":len(events),"file_bytes":len(payload)}, indent=2))
PY
