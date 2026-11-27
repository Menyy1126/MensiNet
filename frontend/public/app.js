const $ = id => document.getElementById(id);
const MAX_VOICE_MESSAGE_BYTES = 64 * 1024 * 1024;
const voiceRecordingSupported = Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia && window.MediaRecorder);

function formatBytes(value) {
  const n = Number(value || 0);
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GiB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(2)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${Math.round(n)} B`;
}

function showNotice(message = '', type = 'info') {
  const notice = $('clientNotice');
  if (!notice) return;
  if (!message) {
    notice.textContent = '';
    notice.className = 'mn-client-notice hidden';
    return;
  }
  notice.textContent = message;
  notice.className = `mn-client-notice ${type}`;
}

async function fetchJson(url, options = {}, timeoutMs = 9000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    let data = {};
    try { data = await response.json(); } catch { data = {}; }
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Connection timed out. Please try again.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

$('year').textContent = new Date().getFullYear();

let webSessionId = localStorage.getItem('mensinet_session') || '';
let webEventSource = null;
let peerRefreshTimer = null;
let currentPeers = [];
let connecting = false;
let mediaRecorder = null;
let voiceStream = null;
let voiceChunks = [];
let voiceBytes = 0;
let voiceTooLarge = false;
let discardVoiceRecording = false;
let voiceStarting = false;

function setButtonLoading(loading) {
  connecting = loading;
  const button = $('webConnect');
  button.classList.toggle('is-loading', loading);
  button.textContent = loading ? 'Connecting…' : 'Connect';
  button.disabled = loading || Boolean(webSessionId);
}

function targetDetails(value) {
  if (value === 'admin') return { title: 'Admin', subtitle: 'Private conversation with the MensiNet owner.', avatar: 'A', kind: 'admin' };
  if (value === 'all' || !value) return { title: 'Everyone', subtitle: 'Messages are visible to connected MensiNet users.', avatar: '#', kind: 'all' };
  if (value.startsWith('session:')) {
    const id = value.slice('session:'.length);
    const peer = currentPeers.find(item => item.session_id === id);
    return { title: peer?.name || 'Private user', subtitle: 'Private conversation. Only the selected recipient receives it.', avatar: (peer?.name || 'U').charAt(0).toUpperCase(), kind: 'user', peer };
  }
  return { title: 'Everyone', subtitle: 'Messages are visible to connected MensiNet users.', avatar: '#', kind: 'all' };
}

function updateConversationUI(value = $('messageTarget')?.value || 'all') {
  const info = targetDetails(value);
  $('conversationTitle').textContent = info.title;
  $('conversationSubtitle').textContent = info.subtitle;
  $('conversationAvatar').textContent = info.avatar;
  $('conversationAvatar').className = `mn-conversation-avatar ${info.kind}`;
  $('messageInput').placeholder = webSessionId
    ? (info.kind === 'all' ? 'Message everyone…' : `Message ${info.title} privately…`)
    : 'Connect to send a message…';

  $('everyoneShortcut').classList.toggle('active', value === 'all');
  $('adminShortcut').classList.toggle('active', value === 'admin');

  document.querySelectorAll('.online-user-chip').forEach(chip => {
    chip.classList.toggle('selected', value === `session:${chip.dataset.sessionId}`);
  });

  if (info.kind === 'user' && info.peer) {
    $('selectedPeerName').textContent = info.peer.name;
    $('selectedPeerBanner').classList.remove('hidden');
  } else {
    $('selectedPeerBanner').classList.add('hidden');
  }
}

function updateComposerActions() {
  const hasMessage = Boolean($('messageInput').value.trim());
  $('messageForm').classList.toggle('has-message', hasMessage);
  $('sendMessage').classList.toggle('mn-send-hidden', !hasMessage);
  $('voiceInput').classList.toggle('mn-voice-hidden', hasMessage);
  $('sendMessage').disabled = !webSessionId || !hasMessage;
}

function closeEmojiPicker() {
  $('emojiPicker').hidden = true;
  $('emojiToggle').setAttribute('aria-expanded', 'false');
}

function insertAtCursor(text) {
  const input = $('messageInput');
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  input.setRangeText(text, start, end, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}

function stopVoiceTracks() {
  voiceStream?.getTracks().forEach(track => track.stop());
  voiceStream = null;
}

function setVoiceRecordingState(recording) {
  $('voiceInput').classList.toggle('is-recording', recording);
  $('voiceInput').setAttribute('aria-pressed', String(recording));
  $('voiceInput').setAttribute('aria-label', recording ? 'Stop and send voice message' : 'Record voice message');
  $('voiceInput').title = recording ? 'Stop and send voice message' : 'Record a voice message';
}

function voiceExtension(mimeType) {
  const type = String(mimeType || '').toLowerCase();
  if (type.includes('mp4')) return 'mp4';
  if (type.includes('ogg')) return 'ogg';
  if (type.includes('wav')) return 'wav';
  return 'webm';
}

async function sendVoiceMessage(blob) {
  if (!webSessionId) throw new Error('Connect before sending a voice message.');
  if (!blob.size || blob.size > MAX_VOICE_MESSAGE_BYTES) throw new Error('Voice message must be between 1 byte and 64 MiB.');

  const filename = `voice-message-${Date.now()}.${voiceExtension(blob.type)}`;
  const target = $('messageTarget').value || 'all';
  const url = `/api/upload?session=${encodeURIComponent(webSessionId)}&filename=${encodeURIComponent(filename)}&to=${encodeURIComponent(target)}&voice_note=1`;
  const result = await fetchJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: blob
  }, 120000);
  $('uploadStatus').textContent = `Voice message sent to ${result.shared_to || 'recipient'}`;
  showNotice(`Voice message sent to ${result.shared_to || 'recipient'}.`, 'success');
  refreshPeers();
}

async function startVoiceRecording() {
  if (!voiceRecordingSupported) {
    showNotice('Audio recording is not supported in this browser. Use a current browser over HTTPS or localhost.', 'error');
    return;
  }
  if (!webSessionId || voiceStarting || mediaRecorder) return;

  voiceStarting = true;
  try {
    voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (!webSessionId) {
      stopVoiceTracks();
      return;
    }

    const Recorder = window.MediaRecorder;
    const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus']
      .find(type => Recorder.isTypeSupported?.(type));
    mediaRecorder = mimeType ? new Recorder(voiceStream, { mimeType }) : new Recorder(voiceStream);
    voiceChunks = [];
    voiceBytes = 0;
    voiceTooLarge = false;
    discardVoiceRecording = false;
    mediaRecorder.ondataavailable = event => {
      if (!event.data.size) return;
      voiceBytes += event.data.size;
      voiceChunks.push(event.data);
      if (voiceBytes > MAX_VOICE_MESSAGE_BYTES) {
        voiceTooLarge = true;
        showNotice('Voice message exceeded the 64 MiB limit and will be discarded.', 'error');
        if (mediaRecorder.state === 'recording') mediaRecorder.stop();
      }
    };
    mediaRecorder.onerror = event => {
      discardVoiceRecording = true;
      showNotice(`Voice recording failed: ${event.error?.message || 'recording error'}.`, 'error');
      if (mediaRecorder?.state === 'recording') mediaRecorder.stop();
    };
    mediaRecorder.onstop = async () => {
      const recorder = mediaRecorder;
      const blob = new Blob(voiceChunks, { type: recorder?.mimeType || voiceChunks[0]?.type || 'audio/webm' });
      const discard = discardVoiceRecording || !webSessionId;
      mediaRecorder = null;
      voiceChunks = [];
      voiceBytes = 0;
      discardVoiceRecording = false;
      stopVoiceTracks();
      setVoiceRecordingState(false);

      if (discard || voiceTooLarge) {
        voiceTooLarge = false;
        return;
      }
      if (!blob.size) {
        showNotice('No audio was recorded. Check your microphone and try again.', 'error');
        return;
      }
      try {
        await sendVoiceMessage(blob);
      } catch (error) {
        showNotice(`Voice message failed: ${error.message}`, 'error');
      }
    };
    mediaRecorder.start(1000);
    setVoiceRecordingState(true);
    showNotice('Recording… select the microphone again to send.', 'info');
  } catch (error) {
    stopVoiceTracks();
    mediaRecorder = null;
    voiceChunks = [];
    setVoiceRecordingState(false);
    const messages = {
      NotAllowedError: 'Microphone permission was denied. Allow microphone access in your browser and try again.',
      NotFoundError: 'No microphone was found. Connect a microphone and try again.',
      NotReadableError: 'The microphone is busy or unavailable. Close other apps using it and try again.'
    };
    showNotice(messages[error.name] || `Could not start recording: ${error.message}`, 'error');
  } finally {
    voiceStarting = false;
  }
}

function stopVoiceRecording(discard = false) {
  if (!mediaRecorder) return;
  discardVoiceRecording = discard;
  if (mediaRecorder.state === 'recording') mediaRecorder.stop();
}

function webSetConnected(connected, name = '') {
  if (!connected && mediaRecorder?.state === 'recording') stopVoiceRecording(true);
  const badge = $('webClientBadge');
  badge.className = `web-client-badge ${connected ? 'online' : 'offline'}`;
  badge.querySelector('span').textContent = connected ? 'Connected' : 'Disconnected';

  $('webName').disabled = connected;
  $('webDisconnect').disabled = !connected;
  $('messageInput').disabled = !connected;
  $('fileInput').disabled = !connected;
  $('messageTarget').disabled = !connected;
  $('fileTarget').disabled = !connected;
  $('everyoneShortcut').disabled = !connected;
  $('adminShortcut').disabled = !connected;
  $('fileShareToggle').disabled = !connected;
  $('emojiToggle').disabled = !connected;
  $('voiceInput').disabled = !connected || !voiceRecordingSupported;
  if (!voiceRecordingSupported) $('voiceInput').title = 'Audio recording requires microphone support and HTTPS or localhost';
  $('uploadFile').disabled = !connected || !$('fileInput').files.length;

  $('webSessionInfo').textContent = connected ? `${name} · live session` : 'No active session';
  document.querySelector('.mn-session-dot')?.classList.toggle('online', connected);

  if (!connected) {
    $('uploadStatus').textContent = 'Waiting for a connection';
    $('uploadProgressText').textContent = '0%';
    $('uploadProgressBar').style.width = '0%';
  }

  if (!connected) closeEmojiPicker();
  setButtonLoading(false);
  updateConversationUI();
  updateComposerActions();
}

function appendWebEvent(kind, text, at = new Date().toISOString(), data = {}) {
  const feed = $('webMessages');
  const empty = feed.querySelector('.chat-empty');
  if (empty) empty.remove();

  const item = document.createElement('div');
  const isMine = kind === 'sent' || kind === 'upload' || data.is_self;
  const isSystem = kind === 'system';
  const isFile = kind === 'direct_file';
  item.className = `chat-event ${isMine ? 'sent' : ''} ${isSystem ? 'system' : ''} ${isFile ? 'upload direct' : ''} ${kind === 'direct_message' ? 'direct' : ''}`.trim();

  const bubble = document.createElement('div');
  bubble.className = 'bubble';

  if (isFile && data.download_url) {
    const title = document.createElement('div');
    title.className = 'mn-file-message-title';
    title.textContent = data.voice_note
      ? (data.is_self ? 'Voice message sent' : `Voice message from ${data.from || 'a user'}`)
      : text;

    const meta = document.createElement('small');
    meta.className = 'mn-file-message-meta';
    const separator = data.download_url.includes('?') ? '&' : '?';
    const downloadUrl = `${data.download_url}${separator}session=${encodeURIComponent(webSessionId)}`;
    if (data.voice_note) {
      meta.textContent = data.bytes ? `Voice message · ${formatBytes(data.bytes)}` : 'Voice message';
      const audio = document.createElement('audio');
      audio.className = 'mn-voice-message';
      audio.controls = true;
      audio.preload = 'metadata';
      audio.setAttribute('aria-label', 'Play voice message');
      audio.src = downloadUrl;

      const link = document.createElement('a');
      link.className = 'chat-file-link mn-voice-download';
      link.href = downloadUrl;
      link.download = data.filename || 'voice-message';
      link.rel = 'noopener';
      link.textContent = 'Download audio ↓';
      bubble.append(title, meta, audio, link);
      if (!data.is_self && data.share_id) {
        const reportButton = document.createElement('button');
        reportButton.type = 'button';
        reportButton.className = 'mn-audio-report';
        reportButton.textContent = 'Report audio';
        reportButton.addEventListener('click', async () => {
          const reason = window.prompt('Why are you reporting this voice message?');
          if (!reason?.trim()) return;
          reportButton.disabled = true;
          try {
            await fetchJson(`/api/report-audio?session=${encodeURIComponent(webSessionId)}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ share_id: data.share_id, reason: reason.trim() })
            });
            reportButton.textContent = 'Reported';
            showNotice('Audio report sent to the owner for review.', 'success');
          } catch (error) {
            reportButton.disabled = false;
            showNotice(`Audio report failed: ${error.message}`, 'error');
          }
        });
        bubble.append(reportButton);
      }
    } else {
      meta.textContent = data.bytes ? formatBytes(data.bytes) : 'Shared file';
      const link = document.createElement('a');
      link.className = 'chat-file-link';
      link.href = downloadUrl;
      link.download = data.filename || 'download';
      link.rel = 'noopener';
      link.textContent = `Download ${data.filename || 'file'} ↓`;
      bubble.append(title, meta, link);
    }
  } else {
    bubble.textContent = text;
  }

  const time = document.createElement('small');
  const date = new Date(at);
  time.textContent = Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  item.append(bubble, time);
  feed.append(item);
  while (feed.children.length > 100) feed.firstElementChild.remove();
  feed.scrollTop = feed.scrollHeight;
}

function closeWebEventSource() {
  if (!webEventSource) return;
  webEventSource.close();
  webEventSource = null;
}

function openWebEvents(sessionId) {
  closeWebEventSource();
  webEventSource = new EventSource(`/api/events?session=${encodeURIComponent(sessionId)}`);

  webEventSource.onmessage = event => {
    try {
      const data = JSON.parse(event.data);
      appendWebEvent(data.kind || 'system', data.text || '', data.at, data);
      if (data.kind === 'upload' && data.phase === 'complete') {
        $('uploadStatus').textContent = data.text;
        $('uploadProgressText').textContent = '100%';
        $('uploadProgressBar').style.width = '100%';
      }
      if (['message', 'direct_message', 'direct_file', 'system'].includes(data.kind)) refreshPeers();
    } catch {}
  };

  webEventSource.onopen = () => {
    if (!webSessionId) return;
    const badge = $('webClientBadge');
    badge.className = 'web-client-badge online';
    badge.querySelector('span').textContent = 'Connected';
  };

  webEventSource.onerror = () => {
    if (!webSessionId) return;
    const badge = $('webClientBadge');
    badge.className = 'web-client-badge busy';
    badge.querySelector('span').textContent = 'Reconnecting';
  };
}

function chooseTarget(value, { syncFile = true, focus = true } = {}) {
  const messageSelect = $('messageTarget');
  const fileSelect = $('fileTarget');
  if ([...messageSelect.options].some(option => option.value === value)) messageSelect.value = value;
  if (syncFile && [...fileSelect.options].some(option => option.value === value)) fileSelect.value = value;
  updateConversationUI(value);

  const info = targetDetails(value);
  if (webSessionId) {
    $('uploadStatus').textContent = info.kind === 'all' ? 'File will be shared with everyone' : `File will be shared privately with ${info.title}`;
  }
  if (focus && webSessionId) $('messageInput').focus();
}

function openConversation(value) {
  chooseTarget(value);
  if (window.matchMedia('(max-width: 560px)').matches) document.body.classList.add('mobile-chat-open');
}

function renderOnlineUsers(peers = [], totalOnline = peers.length + (webSessionId ? 1 : 0)) {
  currentPeers = peers;
  const list = $('onlineUsersList');
  const count = Math.max(0, Number(totalOnline) || 0);
  const query = $('conversationSearch').value.trim().toLocaleLowerCase();
  $('onlineUsersCount').textContent = `${count} online`;
  $('peerStatus').textContent = `${peers.length} other user${peers.length === 1 ? '' : 's'} online`;
  list.replaceChildren();

  if (!webSessionId) {
    const empty = document.createElement('div');
    empty.className = 'online-users-empty';
    empty.textContent = 'Connect to see who is online.';
    list.append(empty);
    return;
  }

  const visiblePeers = peers.filter(peer => peer.name.toLocaleLowerCase().includes(query));
  if (!visiblePeers.length) {
    const empty = document.createElement('div');
    empty.className = 'online-users-empty';
    empty.textContent = query ? 'No online people match your search.' : 'You are the only user online right now.';
    list.append(empty);
    return;
  }

  for (const peer of visiblePeers) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'online-user-chip';
    chip.dataset.sessionId = peer.session_id;
    chip.title = `Private chat with ${peer.name}`;

    const avatar = document.createElement('span');
    avatar.className = 'mn-peer-avatar';
    avatar.textContent = (peer.name || 'U').charAt(0).toUpperCase();

    const copy = document.createElement('span');
    copy.className = 'mn-peer-copy';
    const name = document.createElement('strong');
    name.textContent = peer.name;
    const hint = document.createElement('small');
    hint.textContent = 'Online · Private';
    copy.append(name, hint);

    const arrow = document.createElement('span');
    arrow.className = 'mn-peer-arrow';
    arrow.textContent = '›';
    chip.append(avatar, copy, arrow);
    chip.addEventListener('click', () => openConversation(`session:${peer.session_id}`));
    list.append(chip);
  }
  updateConversationUI();
}

function setPeerOptions(peers = [], totalOnline = peers.length + (webSessionId ? 1 : 0)) {
  const messageSelect = $('messageTarget');
  const fileSelect = $('fileTarget');
  const currentMessage = messageSelect.value || 'all';
  const currentFile = fileSelect.value || 'all';

  const build = (select, baseOptions) => {
    select.replaceChildren();
    for (const [value, label] of baseOptions) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.append(option);
    }
    for (const peer of peers) {
      const option = document.createElement('option');
      option.value = `session:${peer.session_id}`;
      option.textContent = `${peer.name} (Private)`;
      select.append(option);
    }
  };

  build(messageSelect, [['all', 'Everyone'], ['admin', 'Admin']]);
  build(fileSelect, [['all', 'Everyone'], ['admin', 'Admin']]);

  messageSelect.value = [...messageSelect.options].some(option => option.value === currentMessage) ? currentMessage : 'all';
  fileSelect.value = [...fileSelect.options].some(option => option.value === currentFile) ? currentFile : messageSelect.value;
  renderOnlineUsers(peers, totalOnline);
}

async function refreshPeers() {
  if (!webSessionId) {
    currentPeers = [];
    setPeerOptions([], 0);
    return;
  }
  try {
    const data = await fetchJson(`/api/peers?session=${encodeURIComponent(webSessionId)}`, { cache: 'no-store' }, 5000);
    setPeerOptions(data.peers || [], data.total_online);
  } catch {
    renderOnlineUsers([], 1);
  }
}

function startPeerRefresh() {
  if (peerRefreshTimer) clearInterval(peerRefreshTimer);
  refreshPeers();
  peerRefreshTimer = setInterval(refreshPeers, 4000);
}

function stopPeerRefresh() {
  if (peerRefreshTimer) clearInterval(peerRefreshTimer);
  peerRefreshTimer = null;
  currentPeers = [];
  setPeerOptions([], 0);
  chooseTarget('all', { syncFile: true, focus: false });
}

async function connectWebClient() {
  if (connecting || webSessionId) return;
  showNotice();

  const name = $('webName').value.trim();
  if (name.length < 2) {
    showNotice('Enter a display name with at least 2 characters.', 'error');
    $('webName').focus();
    return;
  }
  setButtonLoading(true);
  const badge = $('webClientBadge');
  badge.className = 'web-client-badge busy';
  badge.querySelector('span').textContent = 'Connecting';

  try {
    const data = await fetchJson('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, consent: true })
    }, 10000);

    webSessionId = data.session;
    localStorage.setItem('mensinet_session', webSessionId);
    localStorage.setItem('mensinet_name', data.name);
    $('webName').value = data.name;
    webSetConnected(true, data.name);
    chooseTarget('all', { syncFile: true, focus: false });
    openWebEvents(webSessionId);
    startPeerRefresh();
    appendWebEvent('system', `Connected as ${data.name}`);
    showNotice(`Connected as ${data.name}. You can now chat and share files.`, 'success');
  } catch (error) {
    webSessionId = '';
    localStorage.removeItem('mensinet_session');
    closeWebEventSource();
    webSetConnected(false);
    showNotice(`Could not connect: ${error.message}`, 'error');
  } finally {
    setButtonLoading(false);
  }
}

async function restoreWebSession() {
  $('webName').value = localStorage.getItem('mensinet_name') || '';
  if (!webSessionId) {
    webSetConnected(false);
    stopPeerRefresh();
    return;
  }

  try {
    const data = await fetchJson(`/api/session?session=${encodeURIComponent(webSessionId)}`, { cache: 'no-store' }, 5000);
    $('webName').value = data.name;
    localStorage.setItem('mensinet_name', data.name);
    webSetConnected(true, data.name);
    openWebEvents(webSessionId);
    startPeerRefresh();
    showNotice(`Session restored for ${data.name}.`, 'success');
  } catch {
    webSessionId = '';
    localStorage.removeItem('mensinet_session');
    closeWebEventSource();
    stopPeerRefresh();
    webSetConnected(false);
  }
}

async function disconnectWebClient() {
  if (!webSessionId) return;
  const id = webSessionId;
  webSessionId = '';
  stopVoiceRecording(true);
  closeWebEventSource();
  if (peerRefreshTimer) clearInterval(peerRefreshTimer);
  peerRefreshTimer = null;
  localStorage.removeItem('mensinet_session');

  try {
    await fetch(`/api/session/close?session=${encodeURIComponent(id)}`, { method: 'POST', keepalive: true });
  } catch {}

  webSetConnected(false);
  stopPeerRefresh();
  appendWebEvent('system', 'Disconnected from MensiNet');
  showNotice('Disconnected. You can reconnect anytime.', 'info');
}

async function sendWebMessage(message, to = $('messageTarget').value || 'all') {
  if (!webSessionId) throw new Error('Connect first');
  return fetchJson(`/api/message?session=${encodeURIComponent(webSessionId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, to })
  }, 8000);
}

$('webConnect').addEventListener('click', connectWebClient);
$('webDisconnect').addEventListener('click', disconnectWebClient);
$('webName').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !webSessionId) connectWebClient();
});

$('everyoneShortcut').addEventListener('click', () => openConversation('all'));
$('adminShortcut').addEventListener('click', () => openConversation('admin'));
$('clearPeerSelection').addEventListener('click', () => chooseTarget('all'));
$('conversationSearch').addEventListener('input', () => renderOnlineUsers(currentPeers));
$('mobileChatBack').addEventListener('click', () => document.body.classList.remove('mobile-chat-open'));
$('messageInput').addEventListener('input', updateComposerActions);

$('fileShareToggle').addEventListener('click', () => $('fileShareDialog').showModal());
$('fileShareClose').addEventListener('click', () => $('fileShareDialog').close());
$('fileShareDialog').addEventListener('click', event => {
  if (event.target === $('fileShareDialog')) $('fileShareDialog').close();
});

$('emojiToggle').addEventListener('click', () => {
  const picker = $('emojiPicker');
  picker.hidden = !picker.hidden;
  $('emojiToggle').setAttribute('aria-expanded', String(!picker.hidden));
});
$('emojiPicker').querySelectorAll('button').forEach(button => {
  button.addEventListener('click', () => {
    insertAtCursor(button.textContent);
    closeEmojiPicker();
  });
});
document.addEventListener('click', event => {
  if (!$('emojiPicker').contains(event.target) && !$('emojiToggle').contains(event.target)) closeEmojiPicker();
});
$('voiceInput').addEventListener('click', () => {
  if (mediaRecorder?.state === 'recording') {
    stopVoiceRecording();
    return;
  }
  closeEmojiPicker();
  startVoiceRecording();
});

$('messageTarget').addEventListener('change', () => {
  const value = $('messageTarget').value;
  if ([...$('fileTarget').options].some(option => option.value === value)) $('fileTarget').value = value;
  chooseTarget(value, { syncFile: false });
});

$('fileTarget').addEventListener('change', () => {
  const info = targetDetails($('fileTarget').value);
  if (webSessionId) $('uploadStatus').textContent = info.kind === 'all' ? 'File will be shared with everyone' : `File will be shared privately with ${info.title}`;
});

$('messageForm').addEventListener('submit', async event => {
  event.preventDefault();
  const input = $('messageInput');
  const message = input.value.trim();
  if (!message || !webSessionId) return;

  $('sendMessage').disabled = true;
  try {
    await sendWebMessage(message);
    input.value = '';
    updateComposerActions();
    input.focus();
  } catch (error) {
    appendWebEvent('system', `Send failed: ${error.message}`);
    showNotice(`Message failed: ${error.message}`, 'error');
    if (/recipient|session|connected/i.test(error.message)) refreshPeers();
  } finally {
    updateComposerActions();
  }
});

$('fileInput').addEventListener('change', () => {
  const file = $('fileInput').files[0];
  $('filePickerText').textContent = file ? `${file.name} · ${formatBytes(file.size)}` : 'Choose a file';
  $('uploadFile').disabled = !webSessionId || !file;
  $('uploadStatus').textContent = file ? 'Ready to send' : (webSessionId ? 'Choose a file' : 'Waiting for a connection');
  $('uploadProgressText').textContent = '0%';
  $('uploadProgressBar').style.width = '0%';
});

$('uploadFile').addEventListener('click', () => {
  const file = $('fileInput').files[0];
  if (!webSessionId) {
    showNotice('Connect before sending a file.', 'error');
    return;
  }
  if (!file) {
    showNotice('Choose a file first.', 'error');
    return;
  }
  if (file.size > 64 * 1024 * 1024) {
    $('uploadStatus').textContent = 'File exceeds the 64 MiB limit';
    showNotice('File exceeds the 64 MiB upload limit.', 'error');
    return;
  }

  $('uploadFile').disabled = true;
  $('uploadStatus').textContent = 'Sending file…';
  $('uploadProgressText').textContent = '0%';
  $('uploadProgressBar').style.width = '0%';

  const xhr = new XMLHttpRequest();
  const target = $('fileTarget').value || 'all';
  xhr.open('POST', `/api/upload?session=${encodeURIComponent(webSessionId)}&filename=${encodeURIComponent(file.name)}&to=${encodeURIComponent(target)}`);
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.timeout = 120000;

  xhr.upload.onprogress = event => {
    if (!event.lengthComputable) return;
    const pct = Math.min(100, Math.round((event.loaded / event.total) * 100));
    $('uploadProgressText').textContent = `${pct}%`;
    $('uploadProgressBar').style.width = `${pct}%`;
  };

  xhr.onload = () => {
    try {
      const data = JSON.parse(xhr.responseText || '{}');
      if (xhr.status < 200 || xhr.status >= 300) throw new Error(data.error || 'Upload failed');
      $('uploadProgressText').textContent = '100%';
      $('uploadProgressBar').style.width = '100%';
      $('uploadStatus').textContent = `Sent to ${data.shared_to || 'recipient'}`;
      appendWebEvent('upload', `Sent ${file.name} to ${data.shared_to || 'recipient'}`);
      $('fileInput').value = '';
      $('filePickerText').textContent = 'Choose a file';
      showNotice(`${file.name} sent successfully.`, 'success');
      refreshPeers();
    } catch (error) {
      $('uploadStatus').textContent = error.message;
      appendWebEvent('system', `Upload failed: ${error.message}`);
      showNotice(`File send failed: ${error.message}`, 'error');
    } finally {
      $('uploadFile').disabled = !webSessionId || !$('fileInput').files.length;
    }
  };

  xhr.onerror = () => {
    $('uploadStatus').textContent = 'Network error during upload';
    appendWebEvent('system', 'Upload failed because the web connection was interrupted');
    showNotice('Upload failed because the connection was interrupted.', 'error');
    $('uploadFile').disabled = !webSessionId || !$('fileInput').files.length;
  };

  xhr.ontimeout = () => {
    $('uploadStatus').textContent = 'Upload timed out';
    showNotice('File upload timed out. Please try again.', 'error');
    $('uploadFile').disabled = !webSessionId || !$('fileInput').files.length;
  };

  xhr.send(file);
});

window.addEventListener('beforeunload', () => {
  // Keep the server-side session for refresh/reopen; SSE closes automatically.
  stopVoiceRecording(true);
  stopVoiceTracks();
  mediaRecorder = null;
  voiceChunks = [];
  setVoiceRecordingState(false);
  closeWebEventSource();
});

async function initializeClient() {
  await restoreWebSession();
}

initializeClient();
