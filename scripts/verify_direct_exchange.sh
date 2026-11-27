#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CORE_PORT="${CORE_PORT:-19210}"
WEB_PORT="${WEB_PORT:-18210}"
ADMIN_PASSWORD="${MENSINET_ADMIN_PASSWORD:-MensiNet-Direct-Test}"
TMP_DIR="$(mktemp -d)"
CORE_PID=""; WEB_PID=""
cleanup(){
  if [[ -n "$WEB_PID" ]]; then kill "$WEB_PID" 2>/dev/null || true; wait "$WEB_PID" 2>/dev/null || true; fi
  if [[ -n "$CORE_PID" ]]; then kill "$CORE_PID" 2>/dev/null || true; wait "$CORE_PID" 2>/dev/null || true; fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT
mkdir -p "$TMP_DIR/received_files" "$TMP_DIR/admin_data"
cmake -S "$ROOT/backend" -B "$ROOT/build" -DCMAKE_BUILD_TYPE=Release >/dev/null
cmake --build "$ROOT/build" -j2 --target tcp_server_epoll >/dev/null
( cd "$TMP_DIR"; "$ROOT/build/tcp_server_epoll" "$CORE_PORT" >core.log 2>&1 ) & CORE_PID=$!
MENSINET_HOST=127.0.0.1 MENSINET_PORT="$CORE_PORT" PORT="$WEB_PORT" MENSINET_ADMIN_PASSWORD="$ADMIN_PASSWORD" ADMIN_DATA_DIR="$TMP_DIR/admin_data" RECEIVED_FILES_DIR="$TMP_DIR/received_files" MENSINET_PUBLIC_URL="http://127.0.0.1:$WEB_PORT" node "$ROOT/frontend/server.js" >"$TMP_DIR/web.log" 2>&1 & WEB_PID=$!
sleep 1
python3 - "$WEB_PORT" "$ADMIN_PASSWORD" <<'PY'
import http.cookiejar, json, queue, threading, time, urllib.error, urllib.parse, urllib.request, sys
base=f"http://127.0.0.1:{sys.argv[1]}"; password=sys.argv[2]

def call(path, method='GET', payload=None, opener=None, headers=None, raw=None):
    h=dict(headers or {}); data=raw
    if payload is not None:
        data=json.dumps(payload).encode(); h.setdefault('Content-Type','application/json')
    req=urllib.request.Request(base+path, data=data, method=method, headers=h)
    op=opener or urllib.request.build_opener()
    try:
        with op.open(req, timeout=8) as r: return r.status, r.read(), r.headers
    except urllib.error.HTTPError as e: return e.code, e.read(), e.headers

def session(name):
    st,raw,_=call('/api/session','POST',{'name':name,'consent':True}); assert st==201,(st,raw); return json.loads(raw)['session']

def sse_reader(session_id, q, stop):
    req=urllib.request.Request(base+f'/api/events?session={urllib.parse.quote(session_id)}')
    with urllib.request.urlopen(req, timeout=20) as r:
        while not stop.is_set():
            line=r.readline()
            if not line: break
            if line.startswith(b'data: '):
                try: q.put(json.loads(line[6:].decode()))
                except: pass

def wait_kind(q, kind, timeout=5):
    end=time.time()+timeout
    while time.time()<end:
        try: e=q.get(timeout=.5)
        except queue.Empty: continue
        if e.get('kind')==kind: return e
    raise AssertionError(f'missing SSE event {kind}')

A=session('Alice'); B=session('Bob')
st,raw,_=call(f'/api/peers?session={A}'); assert st==200; presence=json.loads(raw); peers=presence['peers']; assert presence['total_online']==2 and presence['other_users_online']==1; assert any(p['session_id']==B and p['name']=='Bob' for p in peers)
q=queue.Queue(); stop=threading.Event(); t=threading.Thread(target=sse_reader,args=(B,q,stop),daemon=True); t.start(); time.sleep(.25)

st,raw,_=call(f'/api/message?session={A}','POST',{'to':f'session:{B}','message':'private hello'}); assert st==200,(st,raw)
e=wait_kind(q,'direct_message'); assert e['from']=='Alice' and e['message']=='private hello'

payload=b'peer-file-contents\n'
url=f'/api/upload?session={A}&filename=peer.txt&to={urllib.parse.quote("session:"+B)}'
st,raw,_=call(url,'POST',raw=payload,headers={'Content-Type':'application/octet-stream','Content-Length':str(len(payload))}); assert st==200,(st,raw)
e=wait_kind(q,'direct_file'); assert e['from']=='Alice' and e['filename']=='peer.txt'
st,download,_=call(e['download_url']+f'?session={B}'); assert st==200 and download==payload

jar=http.cookiejar.CookieJar(); admin=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
st,raw,_=call('/api/admin/login','POST',{'password':password},admin); assert st==200,(st,raw)
st,raw,_=call('/api/admin/message','POST',{'to_session':B,'message':'admin reply'},admin); assert st==200,(st,raw)
e=wait_kind(q,'direct_message'); assert e['from']=='Admin' and e['message']=='admin reply'

admin_payload=b'admin-file\n'
admin_url=f'/api/admin/upload?to_session={B}&filename=owner.txt'
st,raw,_=call(admin_url,'POST',opener=admin,raw=admin_payload,headers={'Content-Type':'application/octet-stream','Content-Length':str(len(admin_payload))}); assert st==200,(st,raw)
e=wait_kind(q,'direct_file'); assert e['from']=='Admin' and e['filename']=='owner.txt'
st,download,_=call(e['download_url']+f'?session={B}'); assert st==200 and download==admin_payload

st,raw,_=call(f'/api/message?session={A}','POST',{'to':'admin','message':'hello owner'}); assert st==200,(st,raw)
admin_in=b'user-to-admin\n'
st,raw,_=call(f'/api/upload?session={A}&filename=to-admin.txt&to=admin','POST',raw=admin_in,headers={'Content-Type':'application/octet-stream','Content-Length':str(len(admin_in))}); assert st==200,(st,raw)
st,raw,_=call('/api/admin/audit?limit=100',opener=admin); assert st==200; events=json.loads(raw)['events']
assert any(e.get('kind')=='direct_message' and e.get('name')=='Alice' and e.get('recipient_type')=='admin' and e.get('message')=='hello owner' for e in events)
assert any(e.get('kind')=='file_shared' and e.get('name')=='Alice' and e.get('recipient_type')=='admin' and e.get('original_filename')=='to-admin.txt' for e in events)
assert any(e.get('kind')=='admin_message' and e.get('recipient_name')=='Bob' for e in events)
assert any(e.get('kind')=='admin_file_sent' and e.get('recipient_name')=='Bob' for e in events)
stop.set()
print('DIRECT_EXCHANGE_VERIFIED')
print(json.dumps({'total_online':presence['total_online'],'peers':len(peers),'user_to_user_message':True,'user_to_user_file':True,'admin_reply':True,'admin_file':True,'user_to_admin':True},indent=2))
PY
