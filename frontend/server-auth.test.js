'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');

function listenOnFreePort(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

async function unusedPort() {
  const server = net.createServer();
  const port = await listenOnFreePort(server);
  await new Promise(resolve => server.close(resolve));
  return port;
}

function startSmtpSink() {
  const messages = [];
  const server = net.createServer(socket => {
    socket.setEncoding('utf8');
    socket.write('220 localhost ESMTP\r\n');
    let buffer = '';
    let currentMessage = '';
    let receivingMessage = false;
    socket.on('data', chunk => {
      buffer += chunk;
      while (buffer.includes('\r\n')) {
        const boundary = buffer.indexOf('\r\n');
        const line = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (receivingMessage) {
          if (line === '.') {
            messages.push(currentMessage);
            currentMessage = '';
            receivingMessage = false;
            socket.write('250 queued\r\n');
          } else {
            currentMessage += `${line}\r\n`;
          }
        } else if (/^(EHLO|HELO)\b/i.test(line)) {
          socket.write('250-localhost\r\n250 SIZE 10485760\r\n');
        } else if (/^(MAIL FROM|RCPT TO)\b/i.test(line)) {
          socket.write('250 accepted\r\n');
        } else if (/^DATA\b/i.test(line)) {
          receivingMessage = true;
          socket.write('354 send message\r\n');
        } else if (/^QUIT\b/i.test(line)) {
          socket.write('221 goodbye\r\n');
          socket.end();
        } else {
          socket.write('250 ok\r\n');
        }
      }
    });
  });
  return { server, messages };
}

function startCoreSink() {
  const server = net.createServer(socket => {
    let buffer = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 10) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length < 10 + length) break;
        const version = buffer.readUInt8(4);
        const type = buffer.readUInt8(5);
        const requestId = buffer.readUInt32BE(6);
        const request = buffer.subarray(10, 10 + length).toString('utf8');
        buffer = buffer.subarray(10 + length);
        if (version !== 1 || type !== 7) continue;
        const role = request.includes('monitor') ? 'monitor' : 'user';
        const payload = Buffer.from(`role=${role}`);
        const response = Buffer.alloc(10 + payload.length);
        response.writeUInt32BE(payload.length, 0);
        response.writeUInt8(1, 4);
        response.writeUInt8(5, 5);
        response.writeUInt32BE(requestId, 6);
        payload.copy(response, 10);
        socket.write(response);
      }
    });
  });
  return { server };
}

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function emailToken(message, page) {
  const unfolded = message
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[\r\n]/g, '');
  return unfolded.match(new RegExp(`${page}\\.html\\?token=([A-Za-z0-9_-]{43})`))?.[1] || null;
}

test('signup, verification, login, reset, and SMTP failure are handled end to end', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mensinet-auth-api-'));
  fs.mkdirSync(path.join(directory, 'files'));
  const smtp = startSmtpSink();
  const core = startCoreSink();
  const smtpPort = await listenOnFreePort(smtp.server);
  const corePort = await listenOnFreePort(core.server);
  const httpPort = await unusedPort();
  const baseUrl = `http://127.0.0.1:${httpPort}`;
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      PORT: String(httpPort),
      ADMIN_DATA_DIR: directory,
      RECEIVED_FILES_DIR: path.join(directory, 'files'),
      MENSINET_HOST: '127.0.0.1',
      MENSINET_PORT: String(corePort),
      MENSINET_PUBLIC_URL: baseUrl,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtpPort),
      SMTP_FROM: 'no-reply@example.test',
      SMTP_USER: '',
      SMTP_PASS: ''
    },
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null) {
      await new Promise(resolve => {
        child.once('exit', resolve);
        child.kill();
      });
    }
    if (smtp.server.listening) await new Promise(resolve => smtp.server.close(resolve));
    if (core.server.listening) await new Promise(resolve => core.server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });

  let ready = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Account API process exited with ${child.exitCode}.`);
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {}
    await wait(100);
  }
  assert.equal(ready, true, 'Account API did not start.');

  async function post(url, body, cookie) {
    const response = await fetch(`${baseUrl}${url}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {})
      },
      body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') || '' };
  }

  const signup = await post('/api/auth/signup', {
    username: 'AccountTester',
    email: 'account@example.test',
    password: 'Test-password-1234'
  });
  assert.equal(signup.status, 201);
  assert.equal(smtp.messages.length, 1);
  const verificationToken = emailToken(smtp.messages[0], 'verify-email');
  assert.ok(verificationToken, 'Verification email did not contain a one-time link.');

  assert.equal((await post('/api/session', { consent: true })).status, 400);
  const guestSession = await post('/api/session', { name: 'Guest Tester', consent: true });
  assert.equal(guestSession.status, 201);
  assert.equal(guestSession.body.name, 'Guest Tester');
  const guestStatus = await fetch(`${baseUrl}/api/session?session=${encodeURIComponent(guestSession.body.session)}`);
  assert.equal(guestStatus.status, 200);
  assert.equal((await post('/api/auth/login', { email: 'account@example.test', password: 'Test-password-1234' })).status, 403);
  assert.equal((await post('/api/auth/verify-email', { token: verificationToken })).status, 200);
  assert.equal((await post('/api/auth/verify-email', { token: verificationToken })).status, 400);

  const login = await post('/api/auth/login', {
    email: 'account@example.test',
    password: 'Test-password-1234'
  });
  assert.equal(login.status, 200);
  const cookie = login.cookie.split(';', 1)[0];
  assert.match(cookie, /^mensinet_user=/);
  const connected = await post('/api/session', { consent: true, name: 'Another Guest' }, cookie);
  assert.equal(connected.status, 201);
  assert.equal(connected.body.name, 'Another Guest');
  const sessionId = connected.body.session;
  const foreignSession = await fetch(`${baseUrl}/api/session?session=${encodeURIComponent(sessionId)}`, {
  });
  assert.equal(foreignSession.status, 200);
  const sessionStatus = await fetch(`${baseUrl}/api/session?session=${encodeURIComponent(sessionId)}`, {
  });
  assert.equal(sessionStatus.status, 200);

  const requestedReset = await post('/api/auth/forgot-password', { email: 'account@example.test' });
  const unknownReset = await post('/api/auth/forgot-password', { email: 'unknown@example.test' });
  assert.equal(requestedReset.status, 200);
  assert.deepEqual(requestedReset.body, unknownReset.body);
  assert.equal(smtp.messages.length, 2);
  const resetToken = emailToken(smtp.messages[1], 'reset-password');
  assert.ok(resetToken, 'Reset email did not contain a one-time link.');

  const reset = await post('/api/auth/reset-password', {
    token: resetToken,
    password: 'New-password-5678'
  });
  assert.equal(reset.status, 200);
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } })).json()).user, null);
  assert.equal((await post('/api/auth/login', { email: 'account@example.test', password: 'Test-password-1234' })).status, 401);
  assert.equal((await post('/api/auth/login', { email: 'account@example.test', password: 'New-password-5678' })).status, 200);

  await new Promise(resolve => smtp.server.close(resolve));
  const mailUnavailable = await post('/api/auth/forgot-password', { email: 'account@example.test' });
  assert.equal(mailUnavailable.status, 200);
  assert.equal((await fetch(`${baseUrl}/healthz`)).status, 200);
});

test('account recovery explains when SMTP has not been configured', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mensinet-no-smtp-'));
  const port = await unusedPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      ADMIN_DATA_DIR: directory,
      RECEIVED_FILES_DIR: directory,
      MENSINET_PUBLIC_URL: baseUrl,
      SMTP_HOST: '',
      SMTP_PORT: '587',
      SMTP_USER: '',
      SMTP_PASS: '',
      SMTP_FROM: ''
    },
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null) {
      await new Promise(resolve => {
        child.once('exit', resolve);
        child.kill();
      });
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  let ready = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Account API process exited with ${child.exitCode}.`);
    try {
      if ((await fetch(`${baseUrl}/healthz`)).ok) {
        ready = true;
        break;
      }
    } catch {}
    await wait(100);
  }
  assert.equal(ready, true, 'Account API did not start.');

  for (const endpoint of ['/api/auth/forgot-password', '/api/auth/resend-verification']) {
    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'account@example.test' })
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.match(body.message, /Email delivery is not configured/);
  }
});
