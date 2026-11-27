'use strict';

const $ = id => document.getElementById(id);
let events = [];
let activeUsers = [];
let bans = [];
let audioReports = [];
let autoRefreshTimer = null;

function fmtTime(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function fmtTimeParts(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return { time: '—', date: '' };
  return {
    time: d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    date: d.toLocaleDateString([], { day: '2-digit', month: 'short', year: 'numeric' })
  };
}

function relativeTime(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  const seconds = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
  if (seconds < 10) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function fmtBytes(value) {
  let bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit += 1; }
  const digits = unit === 0 || bytes >= 10 ? 0 : 1;
  return `${bytes.toFixed(digits)} ${units[unit]}`;
}

function initials(name) {
  const pieces = String(name || 'User').trim().split(/\s+/).filter(Boolean);
  return pieces.slice(0, 2).map(part => part[0]?.toUpperCase() || '').join('') || 'U';
}

function eventLabel(kind) {
  const labels = {
    message: 'Broadcast',
    direct_message: 'Direct Message',
    admin_message: 'Admin Reply',
    file_uploaded: 'File Upload',
    file_shared: 'File Shared',
    admin_file_sent: 'Admin File',
    session_connected: 'Connected',
    session_disconnected: 'Disconnected',
    command: 'Command',
    moderation_block: 'Moderation Block',
    ip_banned: 'IP Banned',
    ip_unbanned: 'IP Unbanned',
    ip_ban_checked: 'IP Ban Check',
    ip_ban_rejected_connection: 'Blocked Connection',
    audio_reported: 'Audio Report',
    audio_report_dismiss: 'Audio Report Dismissed',
    audio_report_remove: 'Audio Removed',
    admin_login_success: 'Admin Login',
    admin_login_failed: 'Login Failed'
  };
  return labels[kind] || String(kind || 'Event').replaceAll('_', ' ');
}

function eventClass(kind) {
  if (kind === 'message' || kind === 'direct_message' || kind === 'admin_message') return 'event-message';
  if (kind === 'file_uploaded' || kind === 'file_shared' || kind === 'admin_file_sent') return 'event-file';
  if (kind === 'session_connected') return 'event-connect';
  if (kind === 'session_disconnected') return 'event-disconnect';
  if (kind === 'command') return 'event-command';
  if (String(kind || '').startsWith('admin_')) return 'event-admin';
  return '';
}


function adminFileUrl(file, mode = 'download') {
  if (!file?.stored_filename) return '';
  const name = file.original_filename || 'download.bin';
  const base = `/api/admin/file/${encodeURIComponent(file.stored_filename)}?name=${encodeURIComponent(name)}`;
  return mode === 'preview' ? `${base}&mode=preview` : base;
}

function previewKind(filename) {
  const ext = String(filename || '').toLowerCase().split('.').pop();
  if (['pdf'].includes(ext)) return 'pdf';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) return 'image';
  if (['txt','log','md','csv','json','xml','yaml','yml','ini','conf','c','cc','cpp','h','hpp','java','py','js','ts','css','html','htm','sql','sh'].includes(ext)) return 'text';
  return 'unsupported';
}

async function openFilePreview(file) {
  if (!file?.stored_filename) return;
  const modal = $('filePreviewModal');
  const body = $('previewBody');
  const filename = file.original_filename || file.stored_filename;
  $('previewTitle').textContent = filename;
  $('previewMeta').textContent = `${file.name || 'Web User'} · ${fmtBytes(file.bytes)} · ${fmtTime(file.at)}`;
  $('previewDownload').href = adminFileUrl(file, 'download');
  $('previewDownload').download = filename;
  body.replaceChildren();
  const loading = document.createElement('div'); loading.className = 'preview-loading'; loading.textContent = 'Loading preview…'; body.append(loading);
  modal.hidden = false; modal.setAttribute('aria-hidden', 'false'); document.body.classList.add('preview-open');
  const kind = previewKind(filename);
  try {
    if (kind === 'pdf') {
      body.replaceChildren();
      const frame = document.createElement('iframe'); frame.className = 'preview-frame'; frame.title = `Preview of ${filename}`; frame.src = adminFileUrl(file, 'preview'); frame.setAttribute('sandbox', 'allow-same-origin'); body.append(frame);
    } else if (kind === 'image') {
      body.replaceChildren();
      const img = document.createElement('img'); img.className = 'preview-image'; img.alt = filename; img.src = adminFileUrl(file, 'preview'); body.append(img);
    } else if (kind === 'text') {
      const response = await fetch(adminFileUrl(file, 'preview'), { cache: 'no-store' });
      if (!response.ok) throw new Error(`Preview failed (${response.status})`);
      const text = await response.text();
      body.replaceChildren();
      const pre = document.createElement('pre'); pre.className = 'preview-text'; pre.textContent = text.slice(0, 1024 * 1024); body.append(pre);
      if (text.length > 1024 * 1024) { const note = document.createElement('p'); note.className = 'preview-note'; note.textContent = 'Preview limited to the first 1 MiB. Download the file to view the complete contents.'; body.append(note); }
    } else {
      body.replaceChildren();
      const box = document.createElement('div'); box.className = 'preview-unsupported'; box.innerHTML = '<span>▱</span><strong>Inline preview is not available for this file type.</strong><p>Use Download to open it with an application on your device.</p>'; body.append(box);
    }
  } catch (error) {
    body.replaceChildren();
    const box = document.createElement('div'); box.className = 'preview-unsupported'; box.innerHTML = `<span>!</span><strong>Could not preview this file.</strong><p>${String(error.message || error)}</p>`; body.append(box);
  }
}

function closeFilePreview() {
  const modal = $('filePreviewModal');
  if (!modal) return;
  modal.hidden = true; modal.setAttribute('aria-hidden', 'true'); $('previewBody').replaceChildren(); document.body.classList.remove('preview-open');
}

function detailFor(e) {
  if (e.kind === 'message') return { main: e.message || '—', sub: 'Broadcast message' };
  if (e.kind === 'direct_message') return { main: e.message || '—', sub: `Direct to ${e.recipient_name || 'recipient'}` };
  if (e.kind === 'admin_message') return { main: e.message || '—', sub: `Admin → ${e.recipient_name || 'user'}` };
  if (e.kind === 'command') return { main: e.command || '—', sub: 'System command' };
  if (e.kind === 'file_uploaded') return { main: e.original_filename || 'Uploaded file', sub: `${fmtBytes(e.bytes)} · stored securely for owner access` };
  if (e.kind === 'file_shared') return { main: e.original_filename || 'Shared file', sub: `${fmtBytes(e.bytes)} · shared with ${e.recipient_name || 'recipient'}` };
  if (e.kind === 'admin_file_sent') return { main: e.original_filename || 'Admin file', sub: `${fmtBytes(e.bytes)} · Admin → ${e.recipient_name || 'user'}` };
  if (e.kind === 'moderation_block') return { main: e.message || 'Message blocked', sub: `${e.category || 'content rule'} · IP ${e.ip || 'unavailable'}` };
  if (e.kind === 'ip_banned') return { main: `${e.ip || 'Unknown IP'} · ${e.reason || 'No reason recorded'}`, sub: `${e.ban_type || 'permanent'} ban${e.expires_at ? ` · expires ${fmtTime(e.expires_at)}` : ''}` };
  if (e.kind === 'ip_unbanned') return { main: e.ip || 'Unknown IP', sub: 'IP access ban removed' };
  if (e.kind === 'ip_ban_checked') return { main: `${e.ip || 'Unknown IP'} · ${e.banned ? 'blocked' : 'not blocked'}`, sub: 'Owner checked IP ban status' };
  if (e.kind === 'ip_ban_rejected_connection') return { main: `${e.ip || 'Unknown IP'} · ${e.reason || 'IP is banned'}`, sub: 'New connection rejected' };
  if (e.kind === 'audio_reported') return { main: e.reason || 'Audio reported', sub: `Sender IP ${e.sender_ip || 'unavailable'} · report ${String(e.report_id || '').slice(0, 8)}` };
  if (e.kind === 'audio_report_dismiss' || e.kind === 'audio_report_remove') return { main: e.stored_filename || 'Reported audio', sub: `Sender IP ${e.sender_ip || 'unavailable'} · report reviewed` };
  if (e.kind === 'session_disconnected') return { main: e.reason || 'Session disconnected', sub: e.session_id ? `Session ${String(e.session_id).slice(0, 8)}` : '' };
  if (e.kind === 'session_connected') return { main: 'Browser session connected', sub: e.session_id ? `Session ${String(e.session_id).slice(0, 8)}` : '' };
  if (e.kind === 'admin_login_success') return { main: 'Owner authentication succeeded', sub: 'Protected console session opened' };
  if (e.kind === 'admin_login_failed') return { main: 'Owner authentication failed', sub: 'Invalid admin password attempt' };
  return { main: 'Audit event', sub: '' };
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    cache: 'no-store'
  });
  const type = response.headers.get('content-type') || '';
  const body = type.includes('application/json') ? await response.json() : null;
  if (!response.ok) throw new Error(body?.error || `Request failed (${response.status})`);
  return body;
}

function setAuthenticated(value) {
  $('loginPanel').hidden = value;
  $('adminPanel').hidden = !value;
  $('logout').hidden = !value;
  $('refresh').hidden = !value;
  if (!value) stopAutoRefresh();
  else configureAutoRefresh();
}

function setSyncStatus(text) {
  $('lastSync').textContent = text;
}

function renderActive(users) {
  $('activeCount').textContent = users.length.toLocaleString();
  $('activeMeta').textContent = `${users.length.toLocaleString()} online`;
  const root = $('activeUsers');
  root.replaceChildren();

  if (!users.length) {
    root.innerHTML = '<div class="empty-state compact"><span>◎</span><strong>No active users</strong><p>Connected browser sessions will appear here.</p></div>';
    populateAdminChatTargets([]);
    return;
  }

  users.forEach(user => {
    const card = document.createElement('article');
    card.className = 'user-card';

    const avatar = document.createElement('div');
    avatar.className = 'user-avatar';
    avatar.textContent = initials(user.name);

    const content = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = user.name || 'Web User';
    const meta = document.createElement('p');
    meta.textContent = `Connected ${fmtTime(user.connected_at)}`;
    const live = document.createElement('div');
    live.className = 'user-live-row';
    live.innerHTML = '<i></i>';
    live.append(document.createTextNode(`Last seen ${relativeTime(user.last_seen)}`));
    content.append(name, meta, live);
    card.append(avatar, content);
    root.append(card);
  });
  populateAdminChatTargets(users);
}

function populateAdminChatTargets(users) {
  const select = $('adminChatTarget');
  if (!select) return;
  const current = select.value;
  select.replaceChildren();
  const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = 'Select an online user'; select.append(placeholder);
  users.forEach(user => {
    const option = document.createElement('option'); option.value = user.session_id; option.textContent = user.name; select.append(option);
  });
  if (users.some(user => user.session_id === current)) select.value = current;
  else select.value = '';
  updateAdminChatControls();
}

function selectedChatUser() {
  const id = $('adminChatTarget')?.value || '';
  return activeUsers.find(user => user.session_id === id) || null;
}

function conversationEvents(sessionId) {
  return events.filter(e => {
    if (e.kind === 'direct_message') return e.session_id === sessionId && e.recipient_type === 'admin';
    if (e.kind === 'admin_message') return e.recipient_session_id === sessionId;
    if (e.kind === 'file_shared') return e.session_id === sessionId && e.recipient_type === 'admin';
    if (e.kind === 'admin_file_sent') return e.recipient_session_id === sessionId;
    return false;
  }).slice().reverse();
}

function renderAdminConversation() {
  const root = $('adminConversation');
  if (!root) return;
  const user = selectedChatUser();
  root.replaceChildren();
  if (!user) {
    root.innerHTML = '<div class="empty-state compact"><span>✦</span><strong>No conversation selected</strong><p>Select an online user to review direct messages and files.</p></div>';
    $('chatTargetMeta').textContent = 'Select a user';
    return;
  }
  $('chatTargetMeta').textContent = `Chatting with ${user.name}`;
  const thread = conversationEvents(user.session_id);
  if (!thread.length) {
    root.innerHTML = `<div class="empty-state compact"><span>✦</span><strong>No direct activity yet</strong><p>Send the first message to ${user.name}.</p></div>`;
    return;
  }
  for (const e of thread) {
    const outgoing = e.kind === 'admin_message' || e.kind === 'admin_file_sent';
    const item = document.createElement('div'); item.className = `admin-chat-bubble ${outgoing ? 'outgoing' : 'incoming'}`;
    const meta = document.createElement('small'); meta.textContent = `${outgoing ? 'Admin' : (e.name || user.name)} · ${fmtTime(e.at)}`;
    const body = document.createElement('div');
    if (e.kind === 'direct_message' || e.kind === 'admin_message') body.textContent = e.message || '';
    else {
      body.textContent = `${outgoing ? 'Sent' : 'Received'} file: ${e.original_filename || 'file'} (${fmtBytes(e.bytes)})`;
      if (e.stored_filename) {
        const actions = document.createElement('span'); actions.className = 'conversation-file-actions';
        const open = document.createElement('button'); open.type = 'button'; open.className = 'conversation-file-link button-link'; open.textContent = 'Open preview'; open.addEventListener('click', () => openFilePreview(e));
        const a = document.createElement('a'); a.className = 'conversation-file-link'; a.textContent = 'Download ↓'; a.download = e.original_filename || 'download.bin';
        a.href = adminFileUrl(e, 'download');
        actions.append(open, a); body.append(document.createElement('br'), actions);
      }
    }
    item.append(meta, body); root.append(item);
  }
  root.scrollTop = root.scrollHeight;
}

function updateAdminChatControls() {
  const user = selectedChatUser();
  const enabled = Boolean(user);
  $('adminMessageInput').disabled = !enabled;
  $('adminMessageSend').disabled = !enabled;
  $('adminFileInput').disabled = !enabled;
  $('adminFileSend').disabled = !enabled || !$('adminFileInput').files.length;
  $('adminFileStatus').textContent = enabled ? `Ready to send privately to ${user.name}.` : 'Select an online user first.';
  renderAdminConversation();
}

function populateUserFilter() {
  const select = $('userFilter');
  const current = select.value;
  const names = [...new Set(events.map(e => String(e.name || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  select.replaceChildren();
  const all = document.createElement('option');
  all.value = 'all'; all.textContent = 'All users';
  select.append(all);
  names.forEach(name => {
    const option = document.createElement('option');
    option.value = name; option.textContent = name;
    select.append(option);
  });
  select.value = names.includes(current) ? current : 'all';
}

function filteredEvents() {
  const kind = $('filter').value;
  const user = $('userFilter').value;
  const query = $('search').value.trim().toLowerCase();
  return events.filter(e => {
    if (kind !== 'all' && e.kind !== kind) return false;
    if (user !== 'all' && e.name !== user) return false;
    if (!query) return true;
    const detail = detailFor(e);
    const haystack = [e.name, e.kind, e.message, e.command, e.original_filename, e.recipient_name, detail.main, detail.sub].join(' ').toLowerCase();
    return haystack.includes(query);
  });
}

function renderSummary() {
  const messages = events.filter(e => ['message', 'direct_message', 'admin_message'].includes(e.kind));
  const files = events.filter(e => e.kind === 'file_uploaded');
  const unique = new Set(events.map(e => String(e.name || '').trim()).filter(Boolean));
  const bytes = files.reduce((sum, e) => sum + Number(e.bytes || 0), 0);
  $('messageCount').textContent = messages.length.toLocaleString();
  $('fileCount').textContent = files.length.toLocaleString();
  $('eventCount').textContent = events.length.toLocaleString();
  $('uniqueCount').textContent = unique.size.toLocaleString();
  $('uploadBytes').textContent = `${fmtBytes(bytes)} in loaded audit window`;

  const latest = events[0];
  if (latest) {
    $('latestEvent').textContent = relativeTime(latest.at);
    $('latestEventType').textContent = eventLabel(latest.kind);
  } else {
    $('latestEvent').textContent = '—';
    $('latestEventType').textContent = 'Waiting for audit data';
  }
}

function renderEvents() {
  const list = filteredEvents();
  const body = $('auditBody');
  body.replaceChildren();
  $('visibleCount').textContent = list.length.toLocaleString();
  $('auditEmpty').hidden = Boolean(list.length);
  $('auditTableWrap')?.toggleAttribute('hidden', !list.length);

  list.forEach(e => {
    const tr = document.createElement('tr');
    const parts = fmtTimeParts(e.at);

    const time = document.createElement('td');
    time.className = 'audit-time';
    const timeStrong = document.createElement('strong'); timeStrong.textContent = parts.time;
    const timeSmall = document.createElement('small'); timeSmall.textContent = parts.date;
    time.append(timeStrong, timeSmall);

    const user = document.createElement('td');
    const userWrap = document.createElement('div'); userWrap.className = 'audit-user';
    const avatar = document.createElement('span'); avatar.className = 'mini-avatar'; avatar.textContent = initials(e.name || 'Admin');
    const userName = document.createElement('strong'); userName.textContent = e.name || (String(e.kind).startsWith('admin_') ? 'Owner' : '—');
    userWrap.append(avatar, userName); user.append(userWrap);

    const kind = document.createElement('td');
    const tag = document.createElement('span'); tag.className = `event-pill ${eventClass(e.kind)}`; tag.textContent = eventLabel(e.kind); kind.append(tag);

    const details = document.createElement('td');
    const detail = detailFor(e);
    const main = document.createElement('div'); main.className = 'detail-main'; main.textContent = detail.main;
    const sub = document.createElement('span'); sub.className = 'detail-sub'; sub.textContent = detail.sub;
    details.append(main, sub);

    const action = document.createElement('td');
    if (e.kind === 'file_uploaded' && e.stored_filename) {
      const wrap = document.createElement('div'); wrap.className = 'table-actions';
      const open = document.createElement('button'); open.type = 'button'; open.className = 'table-action'; open.textContent = 'Open'; open.addEventListener('click', () => openFilePreview(e));
      const a = document.createElement('a'); a.className = 'table-action'; a.textContent = '↓ Download'; a.href = adminFileUrl(e, 'download'); a.download = e.original_filename || 'download.bin';
      wrap.append(open, a); action.append(wrap);
    } else {
      action.textContent = '—';
      action.style.color = '#496582';
    }

    tr.append(time, user, kind, details, action);
    body.append(tr);
  });
}

function renderFiles() {
  const files = events.filter(e => e.kind === 'file_uploaded');
  $('fileMeta').textContent = `${files.length.toLocaleString()} file${files.length === 1 ? '' : 's'}`;
  const root = $('fileGrid');
  root.replaceChildren();

  if (!files.length) {
    root.innerHTML = '<div class="empty-state compact"><span>▱</span><strong>No uploaded files</strong><p>New uploads will appear here with owner download access.</p></div>';
    return;
  }

  files.slice(0, 60).forEach(file => {
    const card = document.createElement('article'); card.className = 'file-card';
    const top = document.createElement('div'); top.className = 'file-card-top';
    const icon = document.createElement('div'); icon.className = 'file-icon'; icon.textContent = '▱';
    const info = document.createElement('div');
    const title = document.createElement('h3'); title.textContent = file.original_filename || 'Uploaded file'; title.title = title.textContent;
    const owner = document.createElement('p'); owner.className = 'file-user'; owner.textContent = `Uploaded by ${file.name || 'Web User'}`;
    info.append(title, owner);
    const size = document.createElement('span'); size.className = 'file-size'; size.textContent = fmtBytes(file.bytes);
    top.append(icon, info, size);

    const bottom = document.createElement('div'); bottom.className = 'file-card-bottom';
    const time = document.createElement('time'); time.textContent = fmtTime(file.at);
    const actions = document.createElement('div'); actions.className = 'file-card-actions';
    const open = document.createElement('button'); open.type = 'button'; open.className = 'file-preview-button'; open.textContent = 'Open';
    const link = document.createElement('a'); link.className = 'file-download-button'; link.textContent = 'Download ↓';
    if (file.stored_filename) { open.addEventListener('click', () => openFilePreview(file)); link.href = adminFileUrl(file, 'download'); link.download = file.original_filename || 'download.bin'; }
    else { open.disabled = true; link.removeAttribute('href'); link.textContent = 'Unavailable'; }
    actions.append(open, link); bottom.append(time, actions);
    card.append(top, bottom); root.append(card);
  });
}

function opsFormatDuration(seconds) {
  seconds = Number(seconds || 0);
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

function opsNum(value, digits = 0) {
  return Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function setOps(id, value) { const el = $(id); if (el) el.textContent = value; }

async function loadSystemOps() {
  try {
    const data = await api('/api/dashboard');
    const health = data.core?.health || {};
    const stats = data.core?.stats || {};
    const rates = data.rates || {};
    const bridge = data.bridge || {};
    setOps('opsCoreStatus', 'Online');
    setOps('opsIoModel', health.io_model || stats.io_model || 'epoll');
    setOps('opsActiveClients', opsNum(stats.active_clients ?? health.active_clients));
    setOps('opsMaxClients', opsNum(stats.max_clients ?? health.max_clients));
    setOps('opsUptime', opsFormatDuration(stats.uptime_seconds ?? health.uptime_seconds));
    setOps('opsConnections', opsNum(stats.total_connections));
    setOps('opsMessages', opsNum(stats.messages_processed));
    setOps('opsFiles', opsNum(stats.files_received));
    setOps('opsFileBytes', fmtBytes(stats.file_bytes_received));
    setOps('opsRequestRate', opsNum(rates.user_requests_per_sec, 2));
    setOps('opsRtt', `${opsNum(bridge.last_core_rtt_ms, 2)} ms`);
    setOps('opsRateLimited', opsNum(stats.rate_limited_requests));
    setOps('opsRejectedConnections', opsNum(stats.rejected_connections));
    setOps('opsRejectedUploads', opsNum(stats.rejected_uploads));
    setOps('opsSlowDisconnects', opsNum(stats.backpressure_disconnects));
    setOps('opsMonitorClients', opsNum(stats.active_monitoring_clients));
    setOps('opsReconnects', opsNum(bridge.reconnects));
    setOps('opsRawTcp', opsNum(stats.raw_tcp_connections));
    setOps('opsUpdated', `Updated ${new Date(data.generated_at).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit', second:'2-digit'})}`);
  } catch (error) {
    setOps('opsCoreStatus', 'Unavailable');
    setOps('opsUpdated', `Ops unavailable: ${error.message}`);
  }
}

function renderBanList() {
  const root = $('banList');
  if (!root) return;
  root.replaceChildren();
  $('banMeta').textContent = `${bans.length.toLocaleString()} active ban${bans.length === 1 ? '' : 's'}`;
  if (!bans.length) {
    root.innerHTML = '<div class="empty-state compact"><strong>No active bans</strong></div>';
    return;
  }
  bans.forEach(ban => {
    const row = document.createElement('article');
    row.className = 'moderation-row';
    const details = document.createElement('div');
    const address = document.createElement('strong');
    address.textContent = ban.ip;
    const summary = document.createElement('p');
    const expiry = ban.type === 'temporary' ? ` · expires ${fmtTime(ban.expires_at)}` : '';
    summary.textContent = `${ban.type} · ${ban.reason} · by ${ban.banned_by}${expiry}`;
    details.append(address, summary);
    const unban = document.createElement('button');
    unban.type = 'button';
    unban.className = 'admin-button secondary small';
    unban.textContent = 'Unban';
    unban.addEventListener('click', async () => {
      unban.disabled = true;
      try {
        await api(`/api/admin/bans/${encodeURIComponent(ban.ip)}`, { method: 'DELETE' });
        await loadBans();
      } catch (error) {
        unban.disabled = false;
        window.alert(error.message);
      }
    });
    row.append(details, unban);
    root.append(row);
  });
}

async function loadBans() {
  const data = await api('/api/admin/bans');
  bans = data.bans || [];
  renderBanList();
}

function renderAudioReports() {
  const root = $('audioReportList');
  if (!root) return;
  root.replaceChildren();
  const openCount = audioReports.filter(report => report.status === 'open').length;
  $('audioReportMeta').textContent = `${openCount.toLocaleString()} open report${openCount === 1 ? '' : 's'}`;
  if (!audioReports.length) {
    root.innerHTML = '<div class="empty-state compact"><strong>No audio reports</strong></div>';
    return;
  }
  audioReports.forEach(report => {
    const row = document.createElement('article');
    row.className = `moderation-row audio-report ${report.status}`;
    const details = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = `${report.original_filename || 'Voice message'} · ${report.status}`;
    const summary = document.createElement('p');
    summary.textContent = `From ${report.sender || 'unknown'} (${report.sender_ip || 'IP unavailable'}) · reported by ${report.reporter || 'user'} · ${report.reason}`;
    details.append(title, summary);
    if (report.status !== 'removed' && report.stored_filename) {
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'none';
      audio.className = 'moderation-audio';
      audio.src = adminFileUrl(report, 'preview');
      audio.setAttribute('aria-label', `Review ${report.original_filename || 'reported audio'}`);
      details.append(audio);
    }

    const actions = document.createElement('div');
    actions.className = 'moderation-actions';
    if (report.status === 'open') {
      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.className = 'admin-button secondary small';
      dismiss.textContent = 'Dismiss';
      dismiss.addEventListener('click', () => reviewAudioReport(report, 'dismiss'));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'admin-button danger-ghost small';
      remove.textContent = 'Remove audio';
      remove.addEventListener('click', () => reviewAudioReport(report, 'remove'));
      actions.append(dismiss, remove);
      if (report.sender_ip) {
        const ban = document.createElement('button');
        ban.type = 'button';
        ban.className = 'admin-button danger-ghost small';
        ban.textContent = 'Ban sender IP';
        ban.addEventListener('click', async () => {
          if (!window.confirm(`Permanently ban ${report.sender_ip}?`)) return;
          try {
            await api('/api/admin/bans', { method: 'POST', body: JSON.stringify({ ip: report.sender_ip, reason: `Reported audio: ${report.reason}`, type: 'permanent' }) });
            await loadBans();
          } catch (error) { window.alert(error.message); }
        });
        actions.append(ban);
      }
    } else {
      const reviewed = document.createElement('small');
      reviewed.textContent = `Reviewed ${fmtTime(report.reviewed_at)} by ${report.reviewed_by || 'Owner'}`;
      actions.append(reviewed);
    }
    row.append(details, actions);
    root.append(row);
  });
}

async function loadAudioReports() {
  const data = await api('/api/admin/audio-reports');
  audioReports = data.reports || [];
  renderAudioReports();
}

async function reviewAudioReport(report, action) {
  const confirmText = action === 'remove'
    ? 'Permanently remove this audio file and revoke access for all users?'
    : 'Dismiss this audio report?';
  if (!window.confirm(confirmText)) return;
  try {
    await api(`/api/admin/audio-reports/${encodeURIComponent(report.id)}`, {
      method: 'POST',
      body: JSON.stringify({ action })
    });
    await loadAudioReports();
    await refresh({ quiet: true });
  } catch (error) {
    window.alert(error.message);
  }
}

function renderAll() {
  renderSummary();
  renderActive(activeUsers);
  populateUserFilter();
  renderEvents();
  renderFiles();
  renderAdminConversation();
}

async function refresh({ quiet = false } = {}) {
  if (!quiet) setSyncStatus('Syncing…');
  try {
    const [data, bansData, reportsData] = await Promise.all([
      api('/api/admin/audit?limit=1000'),
      api('/api/admin/bans'),
      api('/api/admin/audio-reports')
    ]);
    events = data.events || [];
    activeUsers = data.active_web_users || [];
    bans = bansData.bans || [];
    audioReports = reportsData.reports || [];
    renderAll();
    renderBanList();
    renderAudioReports();
    await loadSystemOps();
    setSyncStatus(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  } catch (error) {
    if (/authentication/i.test(error.message)) {
      setAuthenticated(false);
      $('loginMessage').textContent = 'Session expired. Sign in again.';
    } else {
      setSyncStatus('Sync failed');
      if (!quiet) window.alert(error.message);
    }
  }
}

function csvEscape(value) {
  const text = String(value ?? '');
  return `"${text.replaceAll('"', '""')}"`;
}

function exportCsv() {
  const list = filteredEvents();
  const rows = [['Timestamp', 'User', 'Event', 'Details', 'Filename', 'Bytes']];
  list.forEach(e => rows.push([e.at || '', e.name || '', eventLabel(e.kind), detailFor(e).main, e.original_filename || '', e.bytes || '']));
  const csv = rows.map(row => row.map(csvEscape).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `mensinet-audit-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}

function stopAutoRefresh() {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer);
  autoRefreshTimer = null;
}

function configureAutoRefresh() {
  stopAutoRefresh();
  if (!$('autoRefresh')?.checked || $('adminPanel').hidden) return;
  autoRefreshTimer = setInterval(() => refresh({ quiet: true }), 15000);
}

async function status() {
  try {
    const data = await api('/api/admin/status');
    if (!data.enabled) {
      $('loginMessage').textContent = 'Admin access is disabled. Set MENSINET_ADMIN_PASSWORD on the server and restart the dashboard container.';
      return;
    }
    setAuthenticated(Boolean(data.authenticated));
    if (data.authenticated) await refresh();
  } catch (error) {
    $('loginMessage').textContent = error.message;
  }
}

$('loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  $('loginMessage').textContent = '';
  const submit = event.submitter;
  if (submit) { submit.disabled = true; submit.textContent = 'Signing in…'; }
  try {
    await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: $('password').value }) });
    $('password').value = '';
    setAuthenticated(true);
    await refresh();
  } catch (error) {
    $('loginMessage').textContent = error.message;
  } finally {
    if (submit) { submit.disabled = false; submit.textContent = 'Open owner console'; }
  }
});

$('togglePassword').addEventListener('click', () => {
  const input = $('password');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('togglePassword').textContent = show ? 'Hide' : 'Show';
  $('togglePassword').setAttribute('aria-label', show ? 'Hide password' : 'Show password');
});

$('logout').addEventListener('click', async () => {
  try { await api('/api/admin/logout', { method: 'POST', body: '{}' }); } catch {}
  setAuthenticated(false);
  setSyncStatus('Not synced');
});

$('refresh').addEventListener('click', () => refresh());
$('filter').addEventListener('change', renderEvents);
$('userFilter').addEventListener('change', renderEvents);
$('search').addEventListener('input', renderEvents);
$('exportCsv').addEventListener('click', exportCsv);
$('autoRefresh').addEventListener('change', configureAutoRefresh);
$('banType').addEventListener('change', () => {
  $('banDurationWrap').hidden = $('banType').value !== 'temporary';
});
$('banForm').addEventListener('submit', async event => {
  event.preventDefault();
  const body = {
    ip: $('banIp').value.trim(),
    reason: $('banReason').value.trim(),
    type: $('banType').value
  };
  if (body.type === 'temporary') body.duration_minutes = Number($('banDuration').value);
  try {
    await api('/api/admin/bans', { method: 'POST', body: JSON.stringify(body) });
    $('banReason').value = '';
    await loadBans();
  } catch (error) {
    window.alert(error.message);
  }
});
$('banCheck').addEventListener('click', async () => {
  const ip = $('banCheckIp').value.trim();
  if (!ip) return;
  $('banCheckStatus').textContent = 'Checking…';
  try {
    const data = await api(`/api/admin/bans?ip=${encodeURIComponent(ip)}`);
    $('banCheckStatus').textContent = data.banned
      ? `Blocked (${data.ban.type}): ${data.ban.reason}`
      : 'This IP is not blocked.';
  } catch (error) {
    $('banCheckStatus').textContent = error.message;
  }
});

for (const link of document.querySelectorAll('.admin-nav-item[href^="#"]')) {
  link.addEventListener('click', () => {
    document.querySelectorAll('.admin-nav-item').forEach(item => item.classList.remove('active'));
    link.classList.add('active');
  });
}

$('adminChatTarget').addEventListener('change', updateAdminChatControls);
$('adminFileInput').addEventListener('change', () => {
  const user = selectedChatUser();
  const file = $('adminFileInput').files[0];
  $('adminFileSend').disabled = !user || !file;
  $('adminFileStatus').textContent = file && user ? `${file.name} · ${fmtBytes(file.size)} → ${user.name}` : (user ? `Ready to send privately to ${user.name}.` : 'Select an online user first.');
});
$('adminMessageForm').addEventListener('submit', async event => {
  event.preventDefault();
  const user = selectedChatUser();
  const message = $('adminMessageInput').value.trim();
  if (!user || !message) return;
  $('adminMessageSend').disabled = true;
  try {
    await api('/api/admin/message', { method: 'POST', body: JSON.stringify({ to_session: user.session_id, message }) });
    $('adminMessageInput').value = '';
    await refresh({ quiet: true });
  } catch (error) {
    window.alert(error.message);
  } finally {
    $('adminMessageSend').disabled = !selectedChatUser();
  }
});
$('adminFileSend').addEventListener('click', () => {
  const user = selectedChatUser();
  const file = $('adminFileInput').files[0];
  if (!user || !file) return;
  if (file.size > 64 * 1024 * 1024) { $('adminFileStatus').textContent = 'File exceeds 64 MiB limit.'; return; }
  $('adminFileSend').disabled = true;
  $('adminFileStatus').textContent = `Sending ${file.name} to ${user.name}…`;
  const xhr = new XMLHttpRequest();
  xhr.open('POST', `/api/admin/upload?to_session=${encodeURIComponent(user.session_id)}&filename=${encodeURIComponent(file.name)}`);
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.onload = async () => {
    try {
      const data = JSON.parse(xhr.responseText || '{}');
      if (xhr.status < 200 || xhr.status >= 300) throw new Error(data.error || 'File send failed');
      $('adminFileStatus').textContent = `Sent ${data.filename} to ${data.to}.`;
      $('adminFileInput').value = '';
      await refresh({ quiet: true });
    } catch (error) { $('adminFileStatus').textContent = error.message; }
    finally { updateAdminChatControls(); }
  };
  xhr.onerror = () => { $('adminFileStatus').textContent = 'Network error while sending file.'; updateAdminChatControls(); };
  xhr.send(file);
});


$('previewClose')?.addEventListener('click', closeFilePreview);
document.querySelectorAll('[data-preview-close]').forEach(el => el.addEventListener('click', closeFilePreview));
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !$('filePreviewModal')?.hidden) closeFilePreview(); });

status();
