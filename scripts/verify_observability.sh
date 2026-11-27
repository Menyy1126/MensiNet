#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CORE_PORT="${CORE_PORT:-19100}"
HTTP_PORT="${HTTP_PORT:-18100}"
CORE_LOG="${TMPDIR:-/tmp}/mensinet-core-observability.log"
DASH_LOG="${TMPDIR:-/tmp}/mensinet-dashboard-observability.log"
BEFORE="${TMPDIR:-/tmp}/mensinet-before.json"
AFTER="${TMPDIR:-/tmp}/mensinet-after.json"

for cmd in node curl python3; do
  command -v "$cmd" >/dev/null || { echo "Missing required command: $cmd" >&2; exit 1; }
done

if [[ ! -x "$ROOT/build/tcp_server_epoll" || ! -x "$ROOT/build/stress_client" ]]; then
  echo "Build first with ./scripts/build.sh" >&2
  exit 1
fi

cd "$ROOT"
./build/tcp_server_epoll "$CORE_PORT" >"$CORE_LOG" 2>&1 &
CORE_PID=$!
MENSINET_HOST=127.0.0.1 MENSINET_PORT="$CORE_PORT" PORT="$HTTP_PORT" MENSINET_ADMIN_PASSWORD="${MENSINET_ADMIN_PASSWORD:-test-admin-pass}" \
  node frontend/server.js >"$DASH_LOG" 2>&1 &
DASH_PID=$!

cleanup() {
  kill "$DASH_PID" "$CORE_PID" 2>/dev/null || true
  wait "$DASH_PID" 2>/dev/null || true
  wait "$CORE_PID" 2>/dev/null || true
}
trap cleanup EXIT

sleep 1
COOKIE="${TMPDIR:-/tmp}/mensinet-observability-cookie.txt"
curl -fsS -c "$COOKIE" -X POST "http://127.0.0.1:${HTTP_PORT}/api/admin/login" -H 'Content-Type: application/json' --data "{\"password\":\"${MENSINET_ADMIN_PASSWORD:-test-admin-pass}\"}" >/dev/null
curl -fsS -b "$COOKIE" "http://127.0.0.1:${HTTP_PORT}/api/dashboard" >"$BEFORE"
./build/stress_client 127.0.0.1 "$CORE_PORT" 10 >/dev/null
sleep 0.2
curl -fsS -b "$COOKIE" "http://127.0.0.1:${HTTP_PORT}/api/dashboard" >"$AFTER"

python3 - "$BEFORE" "$AFTER" <<'PY'
import json, sys
before=json.load(open(sys.argv[1]))
after=json.load(open(sys.argv[2]))
b=before['core']['stats']; a=after['core']['stats']
assert b['total_connections'] == 0, b
assert b['messages_processed'] == 0, b
assert b['active_monitoring_clients'] == 1, b
assert a['total_connections'] == 10, a
assert a['messages_processed'] == 10, a
assert a['monitoring_connections'] == 1, a
assert a['active_monitoring_clients'] == 1, a
assert a['raw_tcp_connections'] == 11, a
print('Observability separation verified:')
print('  user_connections:', a['total_connections'])
print('  user_messages:', a['messages_processed'])
print('  active_monitoring_clients:', a['active_monitoring_clients'])
print('  raw_tcp_connections:', a['raw_tcp_connections'])
PY
