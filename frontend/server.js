'use strict';

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { Readable } = require('stream');
const { once } = require('events');
const { AuthStore, createToken, hashToken, hashPassword, verifyPassword } = require('./auth-store');

const HTTP_PORT = Number(process.env.PORT || 8080);
const CORE_HOST = process.env.MENSINET_HOST || '127.0.0.1';
const CORE_PORT = Number(process.env.MENSINET_PORT || 9000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const ADMIN_DATA_DIR = process.env.ADMIN_DATA_DIR || path.join(__dirname, 'admin_data');
const AUDIT_LOG_FILE = path.join(ADMIN_DATA_DIR, 'audit.jsonl');
const AUDIO_REPORT_FILE = path.join(ADMIN_DATA_DIR, 'audio_reports.jsonl');
const AUTH_DATABASE_FILE = path.join(ADMIN_DATA_DIR, 'users.sqlite');
const BAN_FILE = process.env.MENSINET_BAN_FILE || path.join(ADMIN_DATA_DIR, 'bans.json');
const RECEIVED_FILES_DIR = process.env.RECEIVED_FILES_DIR || '/data/received_files';
const ADMIN_PASSWORD = process.env.MENSINET_ADMIN_PASSWORD || '';
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const USER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 20 * 60 * 1000;
const USER_COOKIE_NAME = 'mensinet_user';
const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const SMTP_FROM = process.env.SMTP_FROM || '';
const EMAIL_DELIVERY_CONFIGURED = Boolean(
  SMTP_HOST && SMTP_FROM && Number.isInteger(SMTP_PORT) &&
  SMTP_PORT > 0 && SMTP_PORT <= 65535 && Boolean(SMTP_USER) === Boolean(SMTP_PASS)
);
const PUBLIC_BASE_URL = (() => {
  const value = String(process.env.MENSINET_PUBLIC_URL || `http://localhost:${HTTP_PORT}`).replace(/\/+$/, '');
  const parsed = new URL(value);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new Error('MENSINET_PUBLIC_URL must be an HTTP(S) base URL without credentials, a query, or a fragment.');
  }
  return value;
})();
const TRUSTED_PROXIES = new Set((process.env.MENSINET_TRUSTED_PROXIES || '').split(',').map(value => value.trim()).filter(Boolean));

fs.mkdirSync(ADMIN_DATA_DIR, { recursive: true, mode: 0o700 });
fs.chmodSync(ADMIN_DATA_DIR, 0o700);
fs.mkdirSync(path.dirname(BAN_FILE), { recursive: true });
const authStore = new AuthStore(AUTH_DATABASE_FILE);
authStore.prune();
const adminSessions = new Map();
const fileShares = new Map();
const FILE_SHARE_TTL_MS = 8 * 60 * 60 * 1000;

const PROTOCOL_VERSION = 1;
const TYPE_TEXT = 1;
const TYPE_FILE_META = 2;
const TYPE_FILE_CHUNK = 3;
const TYPE_FILE_END = 4;
const TYPE_SYSTEM = 5;
const TYPE_QUIT = 6;
const TYPE_REGISTER = 7;
const MAX_PAYLOAD = 16 * 1024 * 1024;
const MAX_WEB_UPLOAD = 64 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 4096;
const USER_SESSION_IDLE_MS = 30 * 60 * 1000;
let nextRequestId = 1000;

function nextId() {
  nextRequestId = (nextRequestId + 1) >>> 0;
  if (nextRequestId === 0) nextRequestId = 1;
  return nextRequestId;
}

function encodeFrame(type, payload, requestId = 0) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '', 'utf8');
  if (body.length > MAX_PAYLOAD) throw new Error('Payload exceeds MensiNet frame limit');
  const frame = Buffer.alloc(10 + body.length);
  frame.writeUInt32BE(body.length, 0);
  frame.writeUInt8(PROTOCOL_VERSION, 4);
  frame.writeUInt8(type, 5);
  frame.writeUInt32BE(requestId >>> 0, 6);
  body.copy(frame, 10);
  return frame;
}

function extractFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (buffer.length - offset >= 10) {
    const length = buffer.readUInt32BE(offset);
    const version = buffer.readUInt8(offset + 4);
    const type = buffer.readUInt8(offset + 5);
    const requestId = buffer.readUInt32BE(offset + 6);
    if (version !== PROTOCOL_VERSION || length > MAX_PAYLOAD) {
      throw new Error('Invalid MensiNet protocol frame');
    }
    if (buffer.length - offset < 10 + length) break;
    const payload = buffer.subarray(offset + 10, offset + 10 + length);
    frames.push({ version, type, requestId, payload, text: payload.toString('utf8') });
    offset += 10 + length;
  }
  return { frames, remaining: buffer.subarray(offset) };
}

function parseHealth(text) {
  const result = {};
  for (const part of text.trim().split(/\s+/)) {
    const index = part.indexOf('=');
    if (index > 0) result[part.slice(0, index)] = part.slice(index + 1);
  }
  return result;
}

function parseStats(text) {
  const result = {};
  for (const line of text.split('\n').slice(1)) {
    const match = line.trim().match(/^([^:]+):\s*(.*)$/);
    if (!match) continue;
    const key = match[1].trim();
    const raw = match[2].trim();
    result[key] = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
  }
  return result;
}

function safeLabel(value) {
  const label = String(value || '').trim().replace(/[^a-zA-Z0-9 _.-]/g, '').slice(0, 24);
  return label || 'Web User';
}

function safeFilename(value) {
  const base = path.basename(String(value || 'upload.bin')).replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 120);
  return base || 'upload.bin';
}



function previewContentType(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const types = {
    '.pdf': 'application/pdf',
    '.webm': 'audio/webm',
    '.mp4': 'audio/mp4',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.txt': 'text/plain; charset=utf-8',
    '.log': 'text/plain; charset=utf-8',
    '.md': 'text/plain; charset=utf-8',
    '.csv': 'text/plain; charset=utf-8',
    '.json': 'text/plain; charset=utf-8',
    '.xml': 'text/plain; charset=utf-8',
    '.yaml': 'text/plain; charset=utf-8',
    '.yml': 'text/plain; charset=utf-8',
    '.ini': 'text/plain; charset=utf-8',
    '.conf': 'text/plain; charset=utf-8',
    '.c': 'text/plain; charset=utf-8',
    '.cc': 'text/plain; charset=utf-8',
    '.cpp': 'text/plain; charset=utf-8',
    '.h': 'text/plain; charset=utf-8',
    '.hpp': 'text/plain; charset=utf-8',
    '.java': 'text/plain; charset=utf-8',
    '.py': 'text/plain; charset=utf-8',
    '.js': 'text/plain; charset=utf-8',
    '.ts': 'text/plain; charset=utf-8',
    '.css': 'text/plain; charset=utf-8',
    '.html': 'text/plain; charset=utf-8',
    '.htm': 'text/plain; charset=utf-8',
    '.sql': 'text/plain; charset=utf-8',
    '.sh': 'text/plain; charset=utf-8'
  };
  return types[ext] || '';
}

function auditEvent(event) {
  const record = {
    at: new Date().toISOString(),
    ...event
  };
  fs.appendFileSync(AUDIT_LOG_FILE, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  return record;
}

function normalizeIp(value) {
  const raw = String(value || '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const family = net.isIP(raw);
  if (family === 4) return raw;
  if (family !== 6) throw Object.assign(new Error('A valid IPv4 or IPv6 address is required.'), { statusCode: 400 });

  let expandedRaw = raw;
  if (raw.includes('.')) {
    const lastColon = raw.lastIndexOf(':');
    const ipv4 = raw.slice(lastColon + 1).split('.').map(Number);
    if (ipv4.length !== 4) throw Object.assign(new Error('Invalid IPv6 address.'), { statusCode: 400 });
    expandedRaw = `${raw.slice(0, lastColon)}:${((ipv4[0] << 8) | ipv4[1]).toString(16)}:${((ipv4[2] << 8) | ipv4[3]).toString(16)}`;
  }
  const halves = expandedRaw.split('::');
  const expand = half => half ? half.split(':') : [];
  const left = expand(halves[0]);
  const right = expand(halves[1]);
  const missing = 8 - left.length - right.length;
  const segments = halves.length === 2
    ? [...left, ...Array(Math.max(0, missing)).fill('0'), ...right]
    : left;
  if (segments.length !== 8) throw Object.assign(new Error('Invalid IPv6 address.'), { statusCode: 400 });
  const normalized = segments.map(segment => parseInt(segment || '0', 16).toString(16));
  if (normalized.slice(0, 5).every(segment => segment === '0') && normalized[5] === 'ffff') {
    const high = parseInt(normalized[6], 16);
    const low = parseInt(normalized[7], 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return normalized.join(':');
}

function readBanList() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(BAN_FILE, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error(`Could not read IP ban store: ${error.message}`);
  }
  if (!Array.isArray(parsed)) throw new Error('IP ban store must contain a JSON array.');
  return parsed.map(ban => {
    if (!ban || typeof ban.ip !== 'string' || typeof ban.reason !== 'string' ||
        typeof ban.banned_at !== 'string' || typeof ban.banned_by !== 'string' ||
        !['permanent', 'temporary'].includes(ban.type) ||
        (ban.type === 'temporary' && !Number.isFinite(Number(ban.expires_at)))) {
      throw new Error('IP ban store contains an invalid entry.');
    }
    return { ...ban, ip: normalizeIp(ban.ip) };
  });
}

function writeBanList(bans) {
  const temporary = `${BAN_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o644);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(bans, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, BAN_FILE);
}

function findActiveBan(ip) {
  const address = normalizeIp(ip);
  const now = Date.now();
  return readBanList().find(ban =>
    normalizeIp(ban.ip) === address &&
    (ban.type === 'permanent' || Number(ban.expires_at) > now)
  ) || null;
}

function remoteAddress(req) {
  const remote = normalizeIp(req.socket.remoteAddress || '');
  const trusted = [...TRUSTED_PROXIES].some(value => {
    try { return normalizeIp(value) === remote; } catch { return false; }
  });
  if (trusted) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    try { return normalizeIp(forwarded); } catch {}
  }
  return remote;
}

const moderationTerms = (process.env.MENSINET_BLOCKED_TERMS || '')
  .split(',')
  .map(term => term.trim().toLocaleLowerCase())
  .filter(Boolean);

function moderateText(session, message) {
  const text = String(message || '').toLocaleLowerCase();
  const categories = [
    { id: 'sexual_content', pattern: /\b(?:sex|porn(?:ography)?|nudes?|naked|xxx|sexual chat)\b/i },
    { id: 'threat', pattern: /\b(?:i(?:'m| am| will|'ll) (?:going to )?(?:kill|hurt|shoot|attack|rape) (?:you|him|her|them))\b/i },
    { id: 'profanity', pattern: /\b(?:fuck(?:ing)?|shit|bitch|asshole|bastard)\b/i }
  ];
  const matched = categories.find(category => category.pattern.test(text));
  if (matched) return matched.id;
  if (moderationTerms.some(term => text.includes(term))) return 'custom_term';

  const now = Date.now();
  session.recentMessages = (session.recentMessages || []).filter(item => now - item.at < 30_000);
  const fingerprint = text.replace(/\s+/g, ' ').trim();
  const repeats = session.recentMessages.filter(item => item.text === fingerprint).length;
  session.recentMessages.push({ at: now, text: fingerprint });
  if (fingerprint && repeats >= 2) return 'repeated_spam';
  return null;
}

function rejectModeratedMessage(session, message, category) {
  auditEvent({
    kind: 'moderation_block',
    category,
    session_id: session.id,
    name: session.label,
    ip: session.clientIp || '',
    message
  });
  throw Object.assign(new Error('Message blocked by the content safety filter.'), { statusCode: 422 });
}

const initialBans = readBanList();
if (!fs.existsSync(BAN_FILE)) writeBanList(initialBans);

function readAuditEvents(limit = 250) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 250, 1000));
  try {
    const stat = fs.statSync(AUDIT_LOG_FILE);
    const maxBytes = Math.min(stat.size, 2 * 1024 * 1024);
    const fd = fs.openSync(AUDIT_LOG_FILE, 'r');
    const buffer = Buffer.alloc(maxBytes);
    fs.readSync(fd, buffer, 0, maxBytes, Math.max(0, stat.size - maxBytes));
    fs.closeSync(fd);
    const lines = buffer.toString('utf8').split('\n').filter(Boolean);
    const parsed = [];
    for (const line of lines) {
      try { parsed.push(JSON.parse(line)); } catch {}
    }
    return parsed.slice(-safeLimit).reverse();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function parseCookies(req) {
  const result = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) result[key] = decodeURIComponent(value);
  }
  return result;
}

function adminSession(req) {
  const token = parseCookies(req).mensinet_admin;
  if (!token) return null;
  const session = adminSessions.get(token);
  if (!session || session.expiresAt < Date.now()) {
    if (token) adminSessions.delete(token);
    return null;
  }
  session.expiresAt = Date.now() + ADMIN_SESSION_TTL_MS;
  return session;
}

function requireAdmin(req, res) {
  if (!ADMIN_PASSWORD) {
    sendJson(res, 503, { ok: false, error: 'Admin access is disabled until MENSINET_ADMIN_PASSWORD is configured.' });
    return false;
  }
  if (!adminSession(req)) {
    sendJson(res, 401, { ok: false, error: 'Admin authentication required.' });
    return false;
  }
  return true;
}

function secureCompare(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(data)
  });
  res.end(data);
}

function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (Buffer.byteLength(email) > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw Object.assign(new Error('Enter a valid email address.'), { statusCode: 400 });
  }
  return email;
}

function normalizedEmailOrEmpty(value) {
  const email = String(value || '').trim().toLowerCase();
  return Buffer.byteLength(email) <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

function validateUsername(value) {
  const username = String(value || '').trim();
  if (username.length < 2 || username.length > 24 || !/^[a-zA-Z0-9 _.-]+$/.test(username)) {
    throw Object.assign(new Error('Username must be 2–24 characters and use letters, numbers, spaces, dots, underscores, or hyphens.'), { statusCode: 400 });
  }
  return safeLabel(username);
}

function validatePassword(value) {
  const password = String(value || '');
  const bytes = Buffer.byteLength(password, 'utf8');
  if (password.length < 12 || bytes > 128) {
    throw Object.assign(new Error('Password must be at least 12 characters and no more than 128 bytes.'), { statusCode: 400 });
  }
  return password;
}

function publicUser(user) {
  return { id: user.id || user.user_id, username: user.username, email: user.email };
}

function setUserCookie(res, token) {
  const maxAge = Math.floor(USER_SESSION_TTL_MS / 1000);
  const secure = PUBLIC_BASE_URL.startsWith('https://') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${USER_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`);
}

function clearUserCookie(res) {
  const secure = PUBLIC_BASE_URL.startsWith('https://') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${USER_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
}

function authenticatedUser(req) {
  const token = parseCookies(req)[USER_COOKIE_NAME] || '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const tokenHash = hashToken(token);
  const session = authStore.getSession(tokenHash);
  if (!session) {
    authStore.revokeSession(tokenHash);
    return null;
  }
  return { ...session, tokenHash };
}

function requireAuthenticatedUser(req, res) {
  const user = authenticatedUser(req);
  if (!user) {
    sendJson(res, 401, { ok: false, error: 'Sign in with a verified account to continue.' });
    return null;
  }
  return user;
}

const authRateBuckets = new Map();
let dummyPasswordHashPromise = null;
function allowAuthAttempt(req, res, action, limit, windowMs) {
  const key = `${action}:${remoteAddress(req)}`;
  const now = Date.now();
  let bucket = authRateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    authRateBuckets.set(key, bucket);
  }
  if (bucket.count >= limit) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
    sendJson(res, 429, { ok: false, error: 'Too many account requests. Please try again later.' });
    return false;
  }
  bucket.count += 1;
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of authRateBuckets) {
    if (bucket.resetAt <= now) authRateBuckets.delete(key);
  }
  try {
    authStore.prune(now);
  } catch (error) {
    console.error(`Could not prune expired authentication data: ${error.message}`);
  }
}, 5 * 60 * 1000).unref();

let mailTransporter = null;
let emailUnavailableWarningLogged = false;
async function sendAccountEmail(to, subject, text, html) {
  if (!EMAIL_DELIVERY_CONFIGURED) {
    if (!emailUnavailableWarningLogged) {
      console.warn('SMTP email delivery is not configured or is incomplete; verification and reset emails cannot be sent.');
      emailUnavailableWarningLogged = true;
    }
    return false;
  }
  try {
    if (!mailTransporter) {
      mailTransporter = nodemailer.createTransport({
        host: SMTP_HOST,
        port: SMTP_PORT,
        secure: SMTP_PORT === 465,
        auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
        tls: { minVersion: 'TLSv1.2' }
      });
    }
    await mailTransporter.sendMail({ from: SMTP_FROM, to, subject, text, html });
    return true;
  } catch (error) {
    console.error(`SMTP email delivery failed: ${error.message}`);
    return false;
  }
}

async function sendVerificationEmail(user, token) {
  const link = `${PUBLIC_BASE_URL}/verify-email.html?token=${encodeURIComponent(token)}`;
  const safeLink = link.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return sendAccountEmail(
    user.email,
    'Verify your MensiNet account',
    `Verify your email address using this one-time link (expires in 24 hours):\n\n${link}\n\nIf you did not create this account, you can ignore this email.`,
    `<p>Verify your MensiNet email address using this one-time link. It expires in 24 hours.</p><p><a href="${safeLink}">Verify email address</a></p><p>If you did not create this account, you can ignore this email.</p>`
  );
}

async function sendPasswordResetEmail(user, token) {
  const link = `${PUBLIC_BASE_URL}/reset-password.html?token=${encodeURIComponent(token)}`;
  const safeLink = link.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return sendAccountEmail(
    user.email,
    'Reset your MensiNet password',
    `Set a new MensiNet password using this one-time link (expires in 20 minutes):\n\n${link}\n\nIf you did not request a reset, you can ignore this email.`,
    `<p>Use this one-time link to set a new MensiNet password. It expires in 20 minutes.</p><p><a href="${safeLink}">Reset password</a></p><p>If you did not request a reset, you can ignore this email.</p>`
  );
}

function issueVerificationEmail(user) {
  const token = createToken();
  authStore.createVerificationToken(user.id, hashToken(token), Date.now() + EMAIL_VERIFICATION_TTL_MS);
  return sendVerificationEmail(user, token);
}

function issuePasswordResetEmail(user) {
  const token = createToken();
  authStore.createPasswordReset(user.id, hashToken(token), Date.now() + PASSWORD_RESET_TTL_MS);
  return sendPasswordResetEmail(user, token);
}

async function readJson(req, limit = 16 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('Request body must be a JSON object.'), { statusCode: 400 });
  }
  return parsed;
}

async function readRequestBuffer(req, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw Object.assign(new Error('Audio exceeds the 64 MiB upload limit.'), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function isValidAudioFile(filename, buffer) {
  const ext = path.extname(filename).toLowerCase();
  if (['.webm'].includes(ext)) return buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (['.ogg', '.opus'].includes(ext)) return buffer.subarray(0, 4).toString('ascii') === 'OggS';
  if (['.mp4', '.m4a'].includes(ext)) return buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
  if (ext === '.wav') return buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WAVE';
  if (ext === '.mp3') {
    return buffer.subarray(0, 3).toString('ascii') === 'ID3' ||
      (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0);
  }
  if (ext === '.aac') return buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0;
  if (ext === '.flac') return buffer.subarray(0, 4).toString('ascii') === 'fLaC';
  return false;
}

function isAudioFilename(filename) {
  return /\.(?:aac|flac|m4a|mp3|mp4|ogg|opus|wav|webm)$/i.test(filename);
}

function readAudioReports() {
  try {
    return fs.readFileSync(AUDIO_REPORT_FILE, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error(`Could not read audio moderation reports: ${error.message}`);
  }
}

function writeAudioReport(report) {
  fs.appendFileSync(AUDIO_REPORT_FILE, `${JSON.stringify(report)}\n`, { encoding: 'utf8', mode: 0o600 });
}

function isRemovedAudioFile(storedFilename) {
  return readAudioReports().some(report =>
    report.status === 'removed' && report.stored_filename === storedFilename
  );
}

function removeReportedAudio(report) {
  const directory = path.resolve(RECEIVED_FILES_DIR);
  const filePath = path.resolve(directory, safeFilename(report.stored_filename));
  if (!filePath.startsWith(`${directory}${path.sep}`)) {
    throw new Error('Reported audio path is outside the received-files directory.');
  }
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('Reported audio is not a regular file.');
    }
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw new Error(`Could not remove reported audio file: ${error.message}`);
  }
}

function contentType(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.svg')) return 'image/svg+xml';
  if (file.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
}

function serveStatic(req, res) {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const requested = pathname === '/' ? '/index.html' : pathname;
  const normalized = path.normalize(requested).replace(/^(\.\.(\/|\\|$))+/, '');
  const file = path.join(PUBLIC_DIR, normalized);
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, {
      'Content-Type': contentType(file),
      'Cache-Control': 'no-cache',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(data);
  });
}

class CoreBridge {
  constructor() {
    this.socket = null;
    this.incoming = Buffer.alloc(0);
    this.pending = new Map();
    this.connectPromise = null;
    this.ready = false;
    this.everConnected = false;
    this.reconnects = 0;
    this.coreRequests = 0;
    this.latencies = [];
    this.lastLatencyMs = 0;
  }

  _recordLatency(ms) {
    this.lastLatencyMs = ms;
    this.latencies.push(ms);
    if (this.latencies.length > 100) this.latencies.shift();
  }

  _averageLatency() {
    if (!this.latencies.length) return 0;
    return this.latencies.reduce((a, b) => a + b, 0) / this.latencies.length;
  }

  _rejectAll(error) {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  _handleData(chunk) {
    try {
      this.incoming = Buffer.concat([this.incoming, chunk]);
      const parsed = extractFrames(this.incoming);
      this.incoming = parsed.remaining;
      for (const frame of parsed.frames) {
        if (frame.type !== TYPE_SYSTEM || frame.requestId === 0) continue;
        const pending = this.pending.get(frame.requestId);
        if (!pending) continue;
        this.pending.delete(frame.requestId);
        clearTimeout(pending.timer);
        const elapsedMs = Number(process.hrtime.bigint() - pending.started) / 1e6;
        if (pending.recordLatency) this._recordLatency(elapsedMs);
        pending.resolve(frame.text);
      }
    } catch (error) {
      if (this.socket) this.socket.destroy(error);
    }
  }

  _requestOnConnectedSocket(type, text, timeoutMs = 2500, recordLatency = true) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new Error('Monitoring bridge is not connected'));
        return;
      }
      const requestId = nextId();
      const started = process.hrtime.bigint();
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('MensiNet core timed out'));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer, started, recordLatency });
      this.socket.write(encodeFrame(type, text, requestId), error => {
        if (!error) return;
        const pending = this.pending.get(requestId);
        if (!pending) return;
        this.pending.delete(requestId);
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  async ensureConnected() {
    if (this.ready && this.socket && !this.socket.destroyed) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: CORE_HOST, port: CORE_PORT });
      this.socket = socket;
      this.incoming = Buffer.alloc(0);
      let settled = false;

      const failConnect = error => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      socket.setNoDelay(true);
      socket.on('data', chunk => this._handleData(chunk));
      socket.on('error', error => {
        if (!this.ready) failConnect(error);
      });
      socket.on('close', () => {
        const wasReady = this.ready;
        this.ready = false;
        this.socket = null;
        this.incoming = Buffer.alloc(0);
        this._rejectAll(new Error('MensiNet core connection closed'));
        if (wasReady && this.everConnected) this.reconnects += 1;
      });

      socket.on('connect', async () => {
        try {
          const ack = await this._requestOnConnectedSocket(TYPE_REGISTER, 'monitor', 2500, false);
          if (!ack.includes('role=monitor')) throw new Error(`Core rejected monitoring role: ${ack}`);
          this.ready = true;
          this.everConnected = true;
          settled = true;
          resolve();
        } catch (error) {
          socket.destroy();
          failConnect(error);
        }
      });
    }).finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  async query(command) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.ensureConnected();
        this.coreRequests += 1;
        return await this._requestOnConnectedSocket(TYPE_TEXT, command, 2500, true);
      } catch (error) {
        if (this.socket) this.socket.destroy();
        this.ready = false;
        if (attempt === 1) throw error;
      }
    }
    throw new Error('MensiNet core unavailable');
  }

  metrics() {
    return {
      connected: this.ready,
      core_requests: this.coreRequests,
      average_core_rtt_ms: Number(this._averageLatency().toFixed(2)),
      last_core_rtt_ms: Number(this.lastLatencyMs.toFixed(2)),
      reconnects: this.reconnects
    };
  }
}

class WebUserSession {
  constructor(id, label, options = {}) {
    this.id = id;
    this.label = safeLabel(label);
    this.userId = options.userId || '';
    this.authTokenHash = options.authTokenHash || '';
    this.clientIp = options.clientIp || '';
    this.auditEnabled = options.audit !== false;
    this.auditConnected = false;
    this.socket = null;
    this.incoming = Buffer.alloc(0);
    this.pending = new Map();
    this.sseClients = new Set();
    this.ready = false;
    this.closed = false;
    this.lastSeen = Date.now();
    this.createdAt = Date.now();
    this.recentMessages = [];
  }

  touch() { this.lastSeen = Date.now(); }

  emit(kind, text, extra = {}) {
    const event = { kind, text, at: new Date().toISOString(), ...extra };
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of [...this.sseClients]) {
      try { res.write(data); } catch { this.sseClients.delete(res); }
    }
  }

  addSse(res) {
    this.touch();
    this.sseClients.add(res);
    res.write(`data: ${JSON.stringify({ kind: 'system', text: `Connected as ${this.label}`, at: new Date().toISOString() })}\n\n`);
    res.on('close', () => this.sseClients.delete(res));
  }

  _rejectAll(error) {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  _handleData(chunk) {
    try {
      this.incoming = Buffer.concat([this.incoming, chunk]);
      const parsed = extractFrames(this.incoming);
      this.incoming = parsed.remaining;
      for (const frame of parsed.frames) {
        if (frame.type === TYPE_SYSTEM && frame.requestId !== 0) {
          const pending = this.pending.get(frame.requestId);
          if (pending) {
            this.pending.delete(frame.requestId);
            clearTimeout(pending.timer);
            pending.resolve(frame.text);
            continue;
          }
        }
        if (frame.type === TYPE_TEXT) this.emit('message', frame.text);
        else if (frame.type === TYPE_SYSTEM) this.emit('system', frame.text);
      }
    } catch (error) {
      if (this.socket) this.socket.destroy(error);
    }
  }

  async connect() {
    if (this.ready) return;
    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: CORE_HOST, port: CORE_PORT });
      this.socket = socket;
      socket.setNoDelay(true);
      socket.on('data', chunk => this._handleData(chunk));
      socket.once('error', reject);
      socket.on('close', () => {
        this.ready = false;
        this._rejectAll(new Error('User TCP session closed'));
        if (!this.closed) this.emit('system', 'Connection to MensiNet core closed. Reconnect from the web client.');
      });
      socket.once('connect', resolve);
    });
    const ack = await this.request(TYPE_REGISTER, 'user', 3000);
    if (!ack.includes('role=user')) throw new Error(`Core rejected user role: ${ack}`);
    this.ready = true;
    this.auditConnected = this.auditEnabled;
    if (this.auditEnabled) auditEvent({ kind: 'session_connected', session_id: this.id, name: this.label });
    this.emit('system', `MensiNet data-plane session ready for ${this.label}`);
  }

  async writeFrame(type, payload, requestId = 0) {
    if (!this.socket || this.socket.destroyed) throw new Error('User session is not connected');
    const frame = encodeFrame(type, payload, requestId);
    if (!this.socket.write(frame)) await once(this.socket, 'drain');
  }

  request(type, payload, timeoutMs = 4000, requestId = nextId()) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('MensiNet core request timed out'));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      this.writeFrame(type, payload, requestId).catch(error => {
        const pending = this.pending.get(requestId);
        if (!pending) return;
        this.pending.delete(requestId);
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  async sendMessage(message) {
    this.touch();
    const text = String(message || '').trim();
    if (!text) throw Object.assign(new Error('Message cannot be empty'), { statusCode: 400 });
    if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES) throw Object.assign(new Error('Message is too large'), { statusCode: 413 });
    const moderationCategory = moderateText(this, text);
    if (moderationCategory) rejectModeratedMessage(this, text, moderationCategory);

    if (text === '/health' || text === '/stats') {
      auditEvent({ kind: 'command', session_id: this.id, name: this.label, command: text });
      const reply = await this.request(TYPE_TEXT, text, 3000);
      this.emit('system', reply, { command: text });
      return { command: text, reply };
    }

    const wireText = `${this.label}: ${text}`;
    await this.writeFrame(TYPE_TEXT, wireText, nextId());
    auditEvent({ kind: 'message', session_id: this.id, name: this.label, message: text });
    this.emit('sent', text, { label: this.label });
    return { sent: true };
  }

  async upload(req, filename, declaredSize) {
    this.touch();
    const clean = safeFilename(filename);
    if (Number.isFinite(declaredSize) && declaredSize > MAX_WEB_UPLOAD) {
      throw Object.assign(new Error('File exceeds the 64 MiB upload limit'), { statusCode: 413 });
    }

    const requestId = nextId();
    const storageName = `${Date.now()}_${this.id.slice(0, 8)}_${clean}`;
    const metaAck = await this.request(TYPE_FILE_META, storageName, 5000, requestId);
    if (!metaAck.startsWith('Receiving file:')) throw new Error(metaAck);
    this.emit('upload', `Receiving file: ${clean}`, { filename: clean, phase: 'receiving' });

    let total = 0;
    for await (const incomingChunk of req) {
      total += incomingChunk.length;
      if (total > MAX_WEB_UPLOAD) {
        this.destroy('Upload exceeded the 64 MiB limit');
        throw Object.assign(new Error('File exceeds the 64 MiB upload limit'), { statusCode: 413 });
      }
      for (let offset = 0; offset < incomingChunk.length; offset += 64 * 1024) {
        const chunk = incomingChunk.subarray(offset, Math.min(incomingChunk.length, offset + 64 * 1024));
        await this.writeFrame(TYPE_FILE_CHUNK, chunk, requestId);
      }
    }

    const completionPromise = this.request(TYPE_FILE_END, Buffer.alloc(0), 10000, requestId);
    await completionPromise;
    const completion = `Upload complete: ${clean} (${total} bytes)`;
    if (this.auditEnabled) auditEvent({
      kind: 'file_uploaded',
      session_id: this.id,
      name: this.label,
      original_filename: clean,
      stored_filename: storageName,
      bytes: total
    });
    this.emit('upload', completion, { filename: clean, bytes: total, phase: 'complete' });
    return { filename: clean, stored_filename: storageName, bytes: total, message: completion };
  }

  destroy(reason = 'Disconnected') {
    if (this.closed) return;
    this.closed = true;
    if (this.auditConnected) {
      auditEvent({ kind: 'session_disconnected', session_id: this.id, name: this.label, reason });
      this.auditConnected = false;
    }
    this.ready = false;
    try { if (this.socket && !this.socket.destroyed) this.socket.write(encodeFrame(TYPE_QUIT, Buffer.alloc(0), nextId())); } catch {}
    try { if (this.socket) this.socket.destroy(); } catch {}
    this._rejectAll(new Error(reason));
    this.emit('system', reason);
    for (const res of this.sseClients) {
      try { res.end(); } catch {}
    }
    this.sseClients.clear();
  }
}

const bridge = new CoreBridge();
const userSessions = new Map();
let dashboardApiRequests = 0;
let previousSnapshot = null;

function getSession(id) {
  const session = userSessions.get(String(id || ''));
  if (!session || session.closed) return null;
  session.touch();
  return session;
}

function activeUsers(excludeSessionId = '') {
  return [...userSessions.values()]
    .filter(session => session.ready && !session.closed && session.id !== excludeSessionId)
    .map(session => ({ session_id: session.id, name: session.label, connected_at: new Date(session.createdAt).toISOString(), last_seen: new Date(session.lastSeen).toISOString() }));
}

function disconnectBannedSessions(ip) {
  for (const [id, session] of userSessions) {
    if (session.clientIp !== ip) continue;
    userSessions.delete(id);
    session.destroy('Session blocked by the IP ban list.');
  }
}

function resolveRecipient(value, senderSession = null) {
  const raw = String(value || 'all').trim();
  if (!raw || raw === 'all') return { type: 'all', id: 'all', name: 'Everyone' };
  if (raw === 'admin') return { type: 'admin', id: 'admin', name: 'Admin' };
  const id = raw.startsWith('session:') ? raw.slice('session:'.length) : raw;
  const session = getSession(id);
  if (!session) throw Object.assign(new Error('Recipient is no longer connected.'), { statusCode: 404 });
  if (senderSession && session.id === senderSession.id) throw Object.assign(new Error('Choose another recipient.'), { statusCode: 400 });
  return { type: 'user', id: session.id, name: session.label, session };
}

function createFileShare({ storedFilename, originalFilename, fromSessionId = 'admin', fromName = 'Admin', fromIp = '', recipient, voiceNote = false }) {
  const token = crypto.randomBytes(24).toString('hex');
  const share = {
    token,
    stored_filename: safeFilename(storedFilename),
    original_filename: safeFilename(originalFilename),
    from_session_id: fromSessionId,
    from_name: safeLabel(fromName),
    from_ip: fromIp,
    to_type: recipient.type,
    to_id: recipient.id,
    to_name: recipient.name,
    voice_note: voiceNote,
    created_at: new Date().toISOString(),
    expires_at: Date.now() + FILE_SHARE_TTL_MS
  };
  fileShares.set(token, share);
  return share;
}

function shareDownloadUrl(share) {
  return `/api/shared-file/${encodeURIComponent(share.token)}`;
}

function sendFileShareEvent(share, bytes = 0) {
  const event = {
    kind: 'direct_file',
    text: share.voice_note ? `${share.from_name} sent a voice message` : `${share.from_name} sent ${share.original_filename}`,
    from: share.from_name,
    filename: share.original_filename,
    bytes,
    voice_note: Boolean(share.voice_note),
    share_id: share.token,
    download_url: shareDownloadUrl(share),
    at: new Date().toISOString()
  };
  if (share.to_type === 'user') {
    const target = getSession(share.to_id);
    if (target) target.emit(event.kind, event.text, event);
  } else if (share.to_type === 'all') {
    for (const target of userSessions.values()) {
      if (!target.ready || target.closed || target.id === share.from_session_id) continue;
      target.emit(event.kind, event.text, event);
    }
  }
  if (share.voice_note) {
    const sender = getSession(share.from_session_id);
    if (sender) sender.emit(event.kind, event.text, { ...event, is_self: true });
  }
}

function canDownloadShare(share, session) {
  if (!share || share.expires_at < Date.now()) return false;
  if (share.voice_note && session && session.id === share.from_session_id) return Boolean(session.ready && !session.closed);
  if (share.to_type === 'all') return Boolean(session && session.ready && !session.closed);
  if (share.to_type === 'user') return Boolean(session && session.id === share.to_id);
  return false;
}

function directMessage(sender, recipientValue, message) {
  const text = String(message || '').trim();
  if (!text) throw Object.assign(new Error('Message cannot be empty'), { statusCode: 400 });
  if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES) throw Object.assign(new Error('Message is too large'), { statusCode: 413 });
  const recipient = resolveRecipient(recipientValue, sender);

  if (recipient.type === 'all') return sender.sendMessage(text);

  const moderationCategory = moderateText(sender, text);
  if (moderationCategory) rejectModeratedMessage(sender, text, moderationCategory);
  const eventText = `${sender.label}: ${text}`;
  if (recipient.type === 'user') {
    recipient.session.emit('direct_message', eventText, { from: sender.label, from_session_id: sender.id, to: recipient.name, message: text });
  }
  auditEvent({
    kind: 'direct_message',
    session_id: sender.id,
    name: sender.label,
    recipient_type: recipient.type,
    recipient_session_id: recipient.type === 'user' ? recipient.id : undefined,
    recipient_name: recipient.name,
    message: text
  });
  sender.emit('sent', `To ${recipient.name}: ${text}`, { to: recipient.name, direct: true });
  return { sent: true, direct: true, to: recipient.name };
}

async function streamAdminFile(req, filename, targetSession) {
  const clean = safeFilename(filename);
  const declaredSize = Number(req.headers['content-length']);
  if (Number.isFinite(declaredSize) && declaredSize > MAX_WEB_UPLOAD) throw Object.assign(new Error('File exceeds the 64 MiB upload limit'), { statusCode: 413 });

  const transfer = new WebUserSession(`admin-${crypto.randomUUID()}`, 'Admin', { audit: false });
  try {
    await transfer.connect();
    const result = await transfer.upload(req, clean, Number.isFinite(declaredSize) ? declaredSize : NaN);
    const recipient = { type: 'user', id: targetSession.id, name: targetSession.label, session: targetSession };
    const share = createFileShare({ storedFilename: result.stored_filename, originalFilename: result.filename, fromName: 'Admin', recipient });
    sendFileShareEvent(share, result.bytes);
    auditEvent({ kind: 'admin_file_sent', name: 'Admin', recipient_session_id: targetSession.id, recipient_name: targetSession.label, original_filename: result.filename, stored_filename: result.stored_filename, bytes: result.bytes });
    return { filename: result.filename, bytes: result.bytes, to: targetSession.label };
  } finally {
    transfer.destroy('Admin transfer complete');
  }
}

async function createSession(label, consent, clientIp) {
  if (consent !== true) throw Object.assign(new Error('Consent is required because MensiNet stores your display name, IP address, messages, uploaded files, and moderation reports for owner review.'), { statusCode: 400 });
  const displayName = String(label || '').trim();
  const normalizedName = displayName.replace(/[^a-zA-Z0-9 _.-]/g, '').slice(0, 24);
  if (displayName.length < 2 || displayName.length > 24 || normalizedName.trim().length < 2) {
    throw Object.assign(new Error('Display name must be 2–24 characters and contain letters or numbers.'), { statusCode: 400 });
  }
  const ban = findActiveBan(clientIp);
  if (ban) throw Object.assign(new Error(`This IP is blocked from MensiNet: ${ban.reason}`), { statusCode: 403 });
  const id = crypto.randomUUID();
  const session = new WebUserSession(id, displayName, { clientIp });
  userSessions.set(id, session);
  try {
    await session.connect();
    return session;
  } catch (error) {
    userSessions.delete(id);
    session.destroy('Session creation failed');
    throw error;
  }
}

function closeUserSessionsForAuthToken(tokenHash, reason) {
  for (const [id, session] of userSessions) {
    if (session.authTokenHash !== tokenHash) continue;
    userSessions.delete(id);
    session.destroy(reason);
  }
}

function closeUserSessions(userId, reason) {
  for (const [id, session] of userSessions) {
    if (session.userId !== userId) continue;
    userSessions.delete(id);
    session.destroy(reason);
  }
}

setInterval(() => {
  const cutoff = Date.now() - USER_SESSION_IDLE_MS;
  for (const [id, session] of userSessions) {
    if (session.lastSeen < cutoff && session.sseClients.size === 0) {
      session.destroy('Session expired after inactivity');
      userSessions.delete(id);
    }
  }
  for (const [token, share] of fileShares) {
    if (share.expires_at < Date.now()) fileShares.delete(token);
  }
}, 60 * 1000).unref();

function rateSnapshot(stats) {
  const now = Date.now();
  const current = {
    at: now,
    messages: Number(stats.messages_processed || 0),
    bytes: Number(stats.file_bytes_received || 0),
    connections: Number(stats.total_connections || 0)
  };

  const rates = { user_requests_per_sec: 0, transfer_bytes_per_sec: 0, user_connections_per_sec: 0 };
  if (previousSnapshot && current.at > previousSnapshot.at) {
    const seconds = (current.at - previousSnapshot.at) / 1000;
    const delta = key => Math.max(0, current[key] - previousSnapshot[key]);
    rates.user_requests_per_sec = Number((delta('messages') / seconds).toFixed(2));
    rates.transfer_bytes_per_sec = Number((delta('bytes') / seconds).toFixed(2));
    rates.user_connections_per_sec = Number((delta('connections') / seconds).toFixed(2));
  }
  previousSnapshot = current;
  return rates;
}

async function dashboardSnapshot() {
  const [healthRaw, statsRaw] = await Promise.all([
    bridge.query('/health'),
    bridge.query('/stats')
  ]);
  const health = parseHealth(healthRaw);
  const stats = parseStats(statsRaw);
  return {
    ok: true,
    core: { health, stats },
    rates: rateSnapshot(stats),
    bridge: {
      ...bridge.metrics(),
      dashboard_api_requests: dashboardApiRequests,
      web_sessions: [...userSessions.values()].filter(s => s.ready && !s.closed).length
    },
    generated_at: new Date().toISOString()
  };
}

function requireSession(url, res) {
  const session = getSession(url.searchParams.get('session'));
  if (!session) {
    sendJson(res, 404, { ok: false, error: 'Web client session not found. Connect again.' });
    return null;
  }
  const ban = findActiveBan(session.clientIp);
  if (ban) {
    userSessions.delete(session.id);
    session.destroy('Session blocked by the IP ban list.');
    sendJson(res, 403, { ok: false, error: 'This client IP is blocked from MensiNet.' });
    return null;
  }
  return session;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'POST' && url.pathname === '/api/auth/signup') {
      if (!allowAuthAttempt(req, res, 'signup', 5, 15 * 60 * 1000)) return;
      const body = await readJson(req, 8 * 1024);
      const email = normalizeEmail(body.email);
      const username = validateUsername(body.username);
      const password = validatePassword(body.password);
      if (authStore.getUserByEmail(email)) {
        return sendJson(res, 409, { ok: false, error: 'An account with that email already exists. Try signing in or resetting the password.' });
      }
      let user;
      try {
        user = authStore.createUser({
          id: crypto.randomUUID(),
          username,
          email,
          passwordHash: await hashPassword(password),
          createdAt: Date.now()
        });
      } catch (error) {
        if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
          return sendJson(res, 409, { ok: false, error: 'An account with that email already exists. Try signing in or resetting the password.' });
        }
        throw error;
      }
      const delivered = await issueVerificationEmail(user);
      return sendJson(res, 201, {
        ok: true,
        message: delivered
          ? 'Account created. Check your email for the verification link before signing in.'
          : 'Account created, but the verification email could not be sent. Check the email settings and request a new verification link.'
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      if (!allowAuthAttempt(req, res, 'login', 10, 15 * 60 * 1000)) return;
      const body = await readJson(req, 8 * 1024);
      const email = normalizeEmail(body.email);
      const password = typeof body.password === 'string' ? body.password : '';
      const oversizedPassword = Buffer.byteLength(password, 'utf8') > 128;
      const account = authStore.getUserByEmail(email);
      let passwordHash = account?.password_hash;
      if (!passwordHash) {
        if (!dummyPasswordHashPromise) {
          dummyPasswordHashPromise = hashPassword(crypto.randomBytes(32).toString('base64url'));
        }
        passwordHash = await dummyPasswordHashPromise;
      }
      const passwordMatches = await verifyPassword(oversizedPassword ? '' : password, passwordHash);
      if (!account || !passwordMatches || oversizedPassword) {
        return sendJson(res, 401, { ok: false, error: 'Email or password is incorrect.' });
      }
      if (!account.email_verified) {
        return sendJson(res, 403, { ok: false, error: 'Verify your email address before signing in.' });
      }
      const token = createToken();
      const sessionCreated = authStore.createSession(
        hashToken(token),
        account.id,
        Date.now() + USER_SESSION_TTL_MS,
        account.password_hash
      );
      if (!sessionCreated) {
        return sendJson(res, 401, { ok: false, error: 'Email or password is incorrect.' });
      }
      setUserCookie(res, token);
      return sendJson(res, 200, { ok: true, user: publicUser(account) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
      const token = parseCookies(req)[USER_COOKIE_NAME] || '';
      if (/^[A-Za-z0-9_-]{43}$/.test(token)) {
        const tokenHash = hashToken(token);
        authStore.revokeSession(tokenHash);
        closeUserSessionsForAuthToken(tokenHash, 'Signed out');
      }
      clearUserCookie(res);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      const user = authenticatedUser(req);
      if (!user) clearUserCookie(res);
      return sendJson(res, 200, { ok: true, user: user ? publicUser(user) : null });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/resend-verification') {
      if (!allowAuthAttempt(req, res, 'verification', 5, 15 * 60 * 1000)) return;
      const body = await readJson(req, 8 * 1024);
      const email = normalizedEmailOrEmpty(body.email);
      const user = email ? authStore.getUserByEmail(email) : null;
      if (EMAIL_DELIVERY_CONFIGURED && user && !user.email_verified) await issueVerificationEmail(user);
      if (!EMAIL_DELIVERY_CONFIGURED) {
        return sendJson(res, 200, {
          ok: true,
          message: 'Email delivery is not configured on this server. Contact the site owner to set up SMTP before requesting a verification link.'
        });
      }
      return sendJson(res, 200, { ok: true, message: 'If that account needs verification, a link will be sent to its email address.' });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/verify-email') {
      if (!allowAuthAttempt(req, res, 'verify-email', 20, 15 * 60 * 1000)) return;
      const body = await readJson(req, 8 * 1024);
      const token = String(body.token || '');
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
        return sendJson(res, 400, { ok: false, error: 'This verification link is invalid or expired.' });
      }
      const user = authStore.verifyEmail(hashToken(token));
      if (!user) return sendJson(res, 400, { ok: false, error: 'This verification link is invalid or expired.' });
      return sendJson(res, 200, { ok: true, message: 'Email verified. You can now sign in.' });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/forgot-password') {
      if (!allowAuthAttempt(req, res, 'password-reset', 5, 15 * 60 * 1000)) return;
      const body = await readJson(req, 8 * 1024);
      const email = normalizedEmailOrEmpty(body.email);
      const user = email ? authStore.getUserByEmail(email) : null;
      if (EMAIL_DELIVERY_CONFIGURED && user && user.email_verified) await issuePasswordResetEmail(user);
      if (!EMAIL_DELIVERY_CONFIGURED) {
        return sendJson(res, 200, {
          ok: true,
          message: 'Email delivery is not configured on this server. Contact the site owner to set up SMTP before requesting a reset link.'
        });
      }
      return sendJson(res, 200, { ok: true, message: 'If a verified account exists for that email, a password reset link will be sent.' });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/reset-password') {
      if (!allowAuthAttempt(req, res, 'reset-password', 5, 15 * 60 * 1000)) return;
      const body = await readJson(req, 8 * 1024);
      const token = String(body.token || '');
      const password = validatePassword(body.password);
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
        return sendJson(res, 400, { ok: false, error: 'This reset link is invalid or expired.' });
      }
      const updatedUser = await authStore.resetPassword(hashToken(token), await hashPassword(password));
      if (!updatedUser) return sendJson(res, 400, { ok: false, error: 'This reset link is invalid or expired.' });
      closeUserSessions(updatedUser.id, 'Password changed');
      clearUserCookie(res);
      return sendJson(res, 200, { ok: true, message: 'Password updated. Sign in with your new password.' });
    }

    if (req.method === 'POST' && url.pathname === '/api/admin/login') {
      if (!ADMIN_PASSWORD) return sendJson(res, 503, { ok: false, error: 'Set MENSINET_ADMIN_PASSWORD on the server first.' });
      const body = await readJson(req, 8 * 1024);
      if (!secureCompare(body.password, ADMIN_PASSWORD)) {
        auditEvent({ kind: 'admin_login_failed' });
        return sendJson(res, 401, { ok: false, error: 'Invalid admin password.' });
      }
      const token = crypto.randomBytes(32).toString('hex');
      adminSessions.set(token, { expiresAt: Date.now() + ADMIN_SESSION_TTL_MS });
      const secure = String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https' ? '; Secure' : '';
      res.setHeader('Set-Cookie', `mensinet_admin=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS / 1000)}${secure}`);
      auditEvent({ kind: 'admin_login_success' });
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/logout') {
      const token = parseCookies(req).mensinet_admin;
      if (token) adminSessions.delete(token);
      res.setHeader('Set-Cookie', 'mensinet_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/status') {
      return sendJson(res, 200, { ok: true, enabled: Boolean(ADMIN_PASSWORD), authenticated: Boolean(adminSession(req)) });
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/audit') {
      if (!requireAdmin(req, res)) return;
      return sendJson(res, 200, {
        ok: true,
        events: readAuditEvents(url.searchParams.get('limit')),
        active_web_users: activeUsers()
      });
    }
    if (url.pathname === '/api/admin/bans' && req.method === 'GET') {
      if (!requireAdmin(req, res)) return;
      const activeBans = readBanList().filter(ban =>
        ban.type === 'permanent' || Number(ban.expires_at) > Date.now()
      );
      if (activeBans.length !== readBanList().length) writeBanList(activeBans);
      const queryIp = url.searchParams.get('ip');
      if (queryIp) {
        const ip = normalizeIp(queryIp);
        const ban = activeBans.find(item => normalizeIp(item.ip) === ip) || null;
        auditEvent({ kind: 'ip_ban_checked', ip, banned: Boolean(ban), name: 'Owner' });
        return sendJson(res, 200, { ok: true, ip, banned: Boolean(ban), ban });
      }
      return sendJson(res, 200, { ok: true, bans: activeBans });
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/bans') {
      if (!requireAdmin(req, res)) return;
      const body = await readJson(req, 8 * 1024);
      const ip = normalizeIp(body.ip);
      const reason = String(body.reason || '').trim().slice(0, 500);
      if (!reason) return sendJson(res, 400, { ok: false, error: 'A reason is required to create a ban.' });
      const type = body.type === 'temporary' ? 'temporary' : body.type === 'permanent' ? 'permanent' : '';
      if (!type) return sendJson(res, 400, { ok: false, error: 'Ban type must be permanent or temporary.' });
      const durationMinutes = Number(body.duration_minutes);
      if (type === 'temporary' && (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 525600)) {
        return sendJson(res, 400, { ok: false, error: 'Temporary ban duration must be from 1 to 525600 minutes.' });
      }
      const bans = readBanList().filter(ban => normalizeIp(ban.ip) !== ip);
      const record = {
        ip,
        reason,
        banned_at: new Date().toISOString(),
        banned_by: adminSession(req)?.id || 'owner',
        type,
        expires_at: type === 'temporary' ? Date.now() + durationMinutes * 60_000 : null
      };
      bans.push(record);
      writeBanList(bans);
      auditEvent({ kind: 'ip_banned', name: record.banned_by, ip, reason, ban_type: type, expires_at: record.expires_at });
      disconnectBannedSessions(ip);
      return sendJson(res, 201, { ok: true, ban: record });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/admin/bans/')) {
      if (!requireAdmin(req, res)) return;
      const ip = normalizeIp(decodeURIComponent(url.pathname.slice('/api/admin/bans/'.length)));
      const bans = readBanList();
      const remaining = bans.filter(ban => normalizeIp(ban.ip) !== ip);
      if (remaining.length === bans.length) return sendJson(res, 404, { ok: false, error: 'No ban exists for that IP.' });
      writeBanList(remaining);
      auditEvent({ kind: 'ip_unbanned', name: adminSession(req)?.id || 'owner', ip });
      return sendJson(res, 200, { ok: true, ip });
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/audio-reports') {
      if (!requireAdmin(req, res)) return;
      const reports = new Map();
      for (const report of readAudioReports()) reports.set(report.id, report);
      return sendJson(res, 200, { ok: true, reports: [...reports.values()].reverse() });
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/admin/audio-reports/')) {
      if (!requireAdmin(req, res)) return;
      const reportId = decodeURIComponent(url.pathname.slice('/api/admin/audio-reports/'.length));
      const body = await readJson(req, 8 * 1024);
      const reports = new Map();
      for (const report of readAudioReports()) reports.set(report.id, report);
      const report = reports.get(reportId);
      if (!report) return sendJson(res, 404, { ok: false, error: 'Audio report not found.' });
      if (!['dismiss', 'remove'].includes(body.action)) return sendJson(res, 400, { ok: false, error: 'Action must be dismiss or remove.' });
      const updated = {
        ...report,
        status: body.action === 'remove' ? 'removed' : 'dismissed',
        reviewed_at: new Date().toISOString(),
        reviewed_by: adminSession(req)?.id || 'owner'
      };
      if (body.action === 'remove') {
        removeReportedAudio(report);
        fileShares.delete(report.share_id);
      }
      writeAudioReport(updated);
      auditEvent({ kind: `audio_report_${body.action}`, name: updated.reviewed_by, report_id: reportId, stored_filename: report.stored_filename, sender_ip: report.sender_ip });
      return sendJson(res, 200, { ok: true, report: updated });
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/message') {
      if (!requireAdmin(req, res)) return;
      const body = await readJson(req, 16 * 1024);
      const target = getSession(body.to_session);
      if (!target) return sendJson(res, 404, { ok: false, error: 'User is no longer connected.' });
      const message = String(body.message || '').trim();
      if (!message) return sendJson(res, 400, { ok: false, error: 'Message cannot be empty.' });
      if (Buffer.byteLength(message) > MAX_MESSAGE_BYTES) return sendJson(res, 413, { ok: false, error: 'Message is too large.' });
      target.emit('direct_message', `Admin: ${message}`, { from: 'Admin', from_session_id: 'admin', to: target.label, message });
      auditEvent({ kind: 'admin_message', name: 'Admin', recipient_session_id: target.id, recipient_name: target.label, message });
      return sendJson(res, 200, { ok: true, sent: true, to: target.label });
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/upload') {
      if (!requireAdmin(req, res)) return;
      const target = getSession(url.searchParams.get('to_session'));
      if (!target) return sendJson(res, 404, { ok: false, error: 'User is no longer connected.' });
      const result = await streamAdminFile(req, url.searchParams.get('filename'), target);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/admin/file/')) {
      if (!requireAdmin(req, res)) return;
      const stored = safeFilename(decodeURIComponent(url.pathname.slice('/api/admin/file/'.length)));
      if (isRemovedAudioFile(stored)) return sendJson(res, 410, { ok: false, error: 'This audio has been removed by an administrator.' });
      const filePath = path.join(RECEIVED_FILES_DIR, stored);
      if (!filePath.startsWith(path.resolve(RECEIVED_FILES_DIR))) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      let stat;
      try { stat = fs.statSync(filePath); } catch { res.writeHead(404); res.end('File not found'); return; }
      if (!stat.isFile()) { res.writeHead(404); res.end('File not found'); return; }
      const original = url.searchParams.get('name') ? safeFilename(url.searchParams.get('name')) : stored;
      const wantsPreview = url.searchParams.get('mode') === 'preview';
      const previewType = previewContentType(original);
      const disposition = wantsPreview && previewType ? 'inline' : 'attachment';
      res.writeHead(200, {
        'Content-Type': wantsPreview && previewType ? previewType : 'application/octet-stream',
        'Content-Length': stat.size,
        'Content-Disposition': `${disposition}; filename="${original.replace(/"/g, '')}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/peers') {
      const session = requireSession(url, res, req);
      if (!session) return;
      const peers = activeUsers(session.id);
      const totalOnline = activeUsers().length;
      return sendJson(res, 200, {
        ok: true,
        total_online: totalOnline,
        other_users_online: peers.length,
        peers,
        admin: { id: 'admin', name: 'Admin' }
      });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/shared-file/')) {
      const session = requireSession(url, res, req);
      if (!session) return;
      const token = decodeURIComponent(url.pathname.slice('/api/shared-file/'.length));
      const share = fileShares.get(token);
      if (share?.voice_note && isRemovedAudioFile(share.stored_filename)) {
        return sendJson(res, 410, { ok: false, error: 'This audio has been removed by an administrator.' });
      }
      if (!canDownloadShare(share, session)) return sendJson(res, 403, { ok: false, error: 'This file is not shared with your session, or the share expired.' });
      const filePath = path.join(RECEIVED_FILES_DIR, safeFilename(share.stored_filename));
      let stat;
      try { stat = fs.statSync(filePath); } catch { return sendJson(res, 404, { ok: false, error: 'File not found.' }); }
      const voiceNote = Boolean(share.voice_note);
      const headers = {
        'Content-Type': voiceNote ? previewContentType(share.original_filename) : 'application/octet-stream',
        'Content-Disposition': `${voiceNote ? 'inline' : 'attachment'}; filename="${share.original_filename.replace(/"/g, '')}"`,
        'Cache-Control': 'no-store'
      };
      if (voiceNote) {
        headers['Accept-Ranges'] = 'bytes';
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        if (req.headers.range && !range) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
          return res.end();
        }
        if (range) {
          const suffixLength = Number(range[2]);
          const start = range[1] ? Number(range[1]) : Math.max(stat.size - suffixLength, 0);
          const end = range[2] && range[1] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
          if (!stat.size || start >= stat.size || start > end) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
            return res.end();
          }
          headers['Content-Length'] = end - start + 1;
          headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
          res.writeHead(206, headers);
          fs.createReadStream(filePath, { start, end }).pipe(res);
          return;
        }
      }
      headers['Content-Length'] = stat.size;
      res.writeHead(200, headers);
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, service: 'mensinet-web' });
    }
    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      if (!requireAdmin(req, res)) return;
      dashboardApiRequests += 1;
      return sendJson(res, 200, await dashboardSnapshot());
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      if (!requireAdmin(req, res)) return;
      const raw = await bridge.query('/health');
      return sendJson(res, 200, { ok: true, core: parseHealth(raw), bridge: bridge.metrics(), raw });
    }
    if (req.method === 'GET' && url.pathname === '/api/stats') {
      if (!requireAdmin(req, res)) return;
      const raw = await bridge.query('/stats');
      return sendJson(res, 200, { ok: true, stats: parseStats(raw), bridge: bridge.metrics(), raw });
    }
    if (req.method === 'GET' && url.pathname === '/api/info') {
      if (!requireAdmin(req, res)) return;
      return sendJson(res, 200, {
        name: 'MensiNet',
        owner: 'Mensi Borad',
        architecture: 'Browser + Node.js web interaction bridge + C++17 epoll/non-blocking TCP core + observability dashboard',
        core: `${CORE_HOST}:${CORE_PORT}`,
        browser_features: ['persistent web user session', 'broadcast and direct chat', 'peer/admin file sharing', 'live chat via SSE', 'streaming file upload', 'owner-only operations dashboard']
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/session') {
      const clientIp = remoteAddress(req);
      const ban = findActiveBan(clientIp);
      if (ban) {
        auditEvent({ kind: 'ip_ban_rejected_connection', ip: clientIp, reason: ban.reason });
        return sendJson(res, 403, { ok: false, error: 'This client IP is blocked from MensiNet.' });
      }
      const body = await readJson(req, 8 * 1024);
      const session = await createSession(body.name, body.consent, clientIp);
      return sendJson(res, 201, { ok: true, session: session.id, name: session.label });
    }
    if (req.method === 'GET' && url.pathname === '/api/session') {
      const session = requireSession(url, res, req);
      if (!session) return;
      return sendJson(res, 200, { ok: true, session: session.id, name: session.label, connected: session.ready });
    }
    if ((req.method === 'DELETE' || req.method === 'POST') && url.pathname === '/api/session/close') {
      const session = requireSession(url, res, req);
      if (!session) return;
      userSessions.delete(session.id);
      session.destroy('Web client disconnected');
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      const session = requireSession(url, res, req);
      if (!session) return;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(': MensiNet live event stream\n\n');
      session.addSse(res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/message') {
      const session = requireSession(url, res, req);
      if (!session) return;
      const body = await readJson(req, 16 * 1024);
      const result = await directMessage(session, body.to || 'all', body.message);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (req.method === 'POST' && url.pathname === '/api/report-audio') {
      const session = requireSession(url, res, req);
      if (!session) return;
      const body = await readJson(req, 8 * 1024);
      const share = fileShares.get(String(body.share_id || ''));
      if (!share?.voice_note || !canDownloadShare(share, session) || share.from_session_id === session.id) {
        return sendJson(res, 404, { ok: false, error: 'Voice message not found or unavailable for reporting.' });
      }
      const reports = new Map();
      for (const report of readAudioReports()) reports.set(report.id, report);
      const prior = [...reports.values()].find(report =>
        report.share_id === share.token &&
        report.reporter_session_id === session.id &&
        report.status === 'open'
      );
      if (prior) return sendJson(res, 200, { ok: true, report_id: prior.id });
      const reason = String(body.reason || '').trim().slice(0, 500);
      if (!reason) return sendJson(res, 400, { ok: false, error: 'A report reason is required.' });
      const report = {
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        status: 'open',
        share_id: share.token,
        stored_filename: share.stored_filename,
        original_filename: share.original_filename,
        sender: share.from_name,
        sender_ip: share.from_ip,
        reporter: session.label,
        reporter_session_id: session.id,
        reason
      };
      writeAudioReport(report);
      auditEvent({ kind: 'audio_reported', name: session.label, report_id: report.id, sender_ip: share.from_ip, reason });
      return sendJson(res, 201, { ok: true, report_id: report.id });
    }
    if (req.method === 'POST' && url.pathname === '/api/upload') {
      const session = requireSession(url, res, req);
      if (!session) return;
      const filename = safeFilename(url.searchParams.get('filename'));
      const contentLength = Number(req.headers['content-length']);
      const recipient = resolveRecipient(url.searchParams.get('to') || 'admin', session);
      const voiceNote = url.searchParams.get('voice_note') === '1';
      let uploadBody = req;
      let declaredSize = Number.isFinite(contentLength) ? contentLength : NaN;
      if (voiceNote || isAudioFilename(filename)) {
        const audio = await readRequestBuffer(req, MAX_WEB_UPLOAD);
        if (!audio.length || !isValidAudioFile(filename, audio)) {
          return sendJson(res, 415, { ok: false, error: 'Unsupported or invalid audio format.' });
        }
        uploadBody = Readable.from([audio]);
        declaredSize = audio.length;
      }
      const result = await session.upload(uploadBody, filename, declaredSize);
      const share = createFileShare({ storedFilename: result.stored_filename, originalFilename: result.filename, fromSessionId: session.id, fromName: session.label, fromIp: session.clientIp, recipient, voiceNote });
      sendFileShareEvent(share, result.bytes);
      auditEvent({ kind: 'file_shared', session_id: session.id, name: session.label, recipient_type: recipient.type, recipient_session_id: recipient.type === 'user' ? recipient.id : undefined, recipient_name: recipient.name, original_filename: result.filename, stored_filename: result.stored_filename, bytes: result.bytes, voice_note: voiceNote });
      session.emit('sent', `File sent to ${recipient.name}: ${result.filename}`, { to: recipient.name, filename: result.filename, direct: recipient.type !== 'all' });
      return sendJson(res, 200, { ok: true, ...result, shared_to: recipient.name });
    }

    if (req.method === 'GET') return serveStatic(req, res);
    res.writeHead(405); res.end('Method not allowed');
  } catch (error) {
    const status = error.statusCode || 503;
    sendJson(res, status, { ok: false, error: error.message, bridge: bridge.metrics() });
  }
});

server.listen(HTTP_PORT, '0.0.0.0', () => {
  console.log(`MensiNet web app listening on http://0.0.0.0:${HTTP_PORT}`);
  console.log(`Persistent monitoring bridge target: ${CORE_HOST}:${CORE_PORT}`);
  console.log('Browser clients use persistent user TCP sessions; raw core port can remain private.');
  console.log(ADMIN_PASSWORD ? 'Owner audit dashboard enabled at /admin.html' : 'WARNING: owner audit dashboard disabled; set MENSINET_ADMIN_PASSWORD.');
});
