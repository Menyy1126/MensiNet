'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { AuthStore, createToken, hashToken, hashPassword, verifyPassword } = require('./auth-store');

function createTestStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mensinet-auth-'));
  const store = new AuthStore(path.join(directory, 'users.sqlite'));
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return store;
}

test('password hashes verify without storing plaintext', async () => {
  const password = 'Test-password-1234';
  const passwordHash = await hashPassword(password);
  assert.notEqual(passwordHash, password);
  assert.equal(await verifyPassword(password, passwordHash), true);
  assert.equal(await verifyPassword('incorrect-password', passwordHash), false);
});

test('email verification tokens expire and can only be consumed once', async t => {
  const store = createTestStore(t);
  const user = store.createUser({
    id: crypto.randomUUID(),
    username: 'VerifiedUser',
    email: 'verified@example.test',
    passwordHash: await hashPassword('Test-password-1234'),
    createdAt: 1000
  });
  const expiredToken = createToken();
  store.createVerificationToken(user.id, hashToken(expiredToken), 2000);
  assert.equal(store.verifyEmail(hashToken(expiredToken), 2000), null);

  const token = createToken();
  store.createVerificationToken(user.id, hashToken(token), 3000);
  const verified = store.verifyEmail(hashToken(token), 2500);
  assert.equal(verified.email_verified, 1);
  assert.equal(store.verifyEmail(hashToken(token), 2500), null);
});

test('password reset is one-use and invalidates every active session', async t => {
  const store = createTestStore(t);
  const oldPasswordHash = await hashPassword('Old-password-1234');
  const user = store.createUser({
    id: crypto.randomUUID(),
    username: 'ResetUser',
    email: 'reset@example.test',
    passwordHash: oldPasswordHash,
    createdAt: 1000
  });
  const verificationToken = createToken();
  store.createVerificationToken(user.id, hashToken(verificationToken), 3000);
  assert.ok(store.verifyEmail(hashToken(verificationToken), 2000));

  const sessionToken = createToken();
  assert.equal(store.createSession(hashToken(sessionToken), user.id, 10_000, oldPasswordHash, 2000), true);
  const resetToken = createToken();
  store.createPasswordReset(user.id, hashToken(resetToken), 5000);
  const newPasswordHash = await hashPassword('New-password-5678');
  const updatedUser = store.resetPassword(hashToken(resetToken), newPasswordHash, 4000);

  assert.equal(updatedUser.id, user.id);
  assert.equal(store.getSession(hashToken(sessionToken), 4000), null);
  assert.equal(store.createSession(hashToken(createToken()), user.id, 10_000, oldPasswordHash, 4000), false);
  assert.equal(await verifyPassword('New-password-5678', updatedUser.password_hash), true);
  assert.equal(store.resetPassword(hashToken(resetToken), newPasswordHash, 4000), null);
});
