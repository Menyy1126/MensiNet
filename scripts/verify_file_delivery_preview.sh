#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
PORT="${PORT:-18081}"
cleanup(){ [[ -n "${PID:-}" ]] && kill "$PID" 2>/dev/null || true; rm -rf "$TMP"; }
trap cleanup EXIT
mkdir -p "$TMP/files" "$TMP/admin"
printf 'Mensinet preview test\n' > "$TMP/files/demo.txt"
(
  cd "$ROOT"
  PORT="$PORT" MENSINET_ADMIN_PASSWORD='preview-test-pass' ADMIN_DATA_DIR="$TMP/admin" RECEIVED_FILES_DIR="$TMP/files" node frontend/server.js >"$TMP/server.log" 2>&1
) &
PID=$!
sleep 1
curl -fsS -c "$TMP/cookies" -H 'Content-Type: application/json' -d '{"password":"preview-test-pass"}' "http://127.0.0.1:${PORT}/api/admin/login" >/dev/null
curl -fsS -D "$TMP/preview.h" -o "$TMP/preview.b" -b "$TMP/cookies" "http://127.0.0.1:${PORT}/api/admin/file/demo.txt?name=demo.txt&mode=preview" >/dev/null
grep -qi '^Content-Disposition: inline;' "$TMP/preview.h"
grep -qi '^Content-Type: text/plain' "$TMP/preview.h"
curl -fsS -D "$TMP/download.h" -o "$TMP/download.b" -b "$TMP/cookies" "http://127.0.0.1:${PORT}/api/admin/file/demo.txt?name=demo.txt" >/dev/null
grep -qi '^Content-Disposition: attachment;' "$TMP/download.h"
cmp "$TMP/files/demo.txt" "$TMP/preview.b"
cmp "$TMP/files/demo.txt" "$TMP/download.b"
echo 'File delivery + owner preview verification passed.'
