'use strict';

const crypto = require('crypto');
const fs = require('fs');
const Database = require('better-sqlite3');

const SCRYPT_N = 1 << 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_BYTES = 64;

class AuthStore {
  constructor(filename) {
    this.db = new Database(filename);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
        created_at INTEGER NOT NULL,
        verified_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS email_verifications (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS password_resets (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS email_verifications_by_user ON email_verifications(user_id);
      CREATE INDEX IF NOT EXISTS password_resets_by_user ON password_resets(user_id);
    `);
    fs.chmodSync(filename, 0o600);
    this.statements = {
      userByEmail: this.db.prepare('SELECT * FROM users WHERE email = ?'),
      userById: this.db.prepare('SELECT * FROM users WHERE id = ?'),
      insertUser: this.db.prepare('INSERT INTO users (id, username, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)'),
      insertVerification: this.db.prepare('INSERT INTO email_verifications (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
      verification: this.db.prepare('SELECT user_id, expires_at, used_at FROM email_verifications WHERE token_hash = ?'),
      markVerificationUsed: this.db.prepare('UPDATE email_verifications SET used_at = ? WHERE token_hash = ? AND used_at IS NULL'),
      markUserVerified: this.db.prepare('UPDATE users SET email_verified = 1, verified_at = ? WHERE id = ?'),
      insertSessionForPassword: this.db.prepare(`
        INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
        SELECT ?, id, ?, ? FROM users
        WHERE id = ? AND password_hash = ? AND email_verified = 1
      `),
      session: this.db.prepare(`
        SELECT sessions.token_hash, sessions.user_id, sessions.expires_at,
               users.username, users.email, users.email_verified
        FROM sessions JOIN users ON users.id = sessions.user_id
        WHERE sessions.token_hash = ? AND sessions.expires_at > ?
      `),
      updateSessionExpiry: this.db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?'),
      deleteSession: this.db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
      deleteUserSessions: this.db.prepare('DELETE FROM sessions WHERE user_id = ?'),
      insertReset: this.db.prepare('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
      reset: this.db.prepare('SELECT user_id, expires_at, used_at FROM password_resets WHERE token_hash = ?'),
      markResetUsed: this.db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL'),
      updatePassword: this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?'),
      deletePendingVerifications: this.db.prepare('DELETE FROM email_verifications WHERE user_id = ? AND used_at IS NULL'),
      deletePendingResets: this.db.prepare('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL'),
      deleteExpired: this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
      deleteExpiredVerifications: this.db.prepare('DELETE FROM email_verifications WHERE expires_at <= ? OR used_at IS NOT NULL'),
      deleteExpiredResets: this.db.prepare('DELETE FROM password_resets WHERE expires_at <= ? OR used_at IS NOT NULL')
    };
    this.consumeVerification = this.db.transaction((tokenHash, now) => {
      const token = this.statements.verification.get(tokenHash);
      if (!token || token.used_at !== null || token.expires_at <= now) return null;
      if (this.statements.markVerificationUsed.run(now, tokenHash).changes !== 1) return null;
      this.statements.markUserVerified.run(now, token.user_id);
      return this.statements.userById.get(token.user_id);
    });
    this.consumeReset = this.db.transaction((tokenHash, passwordHash, now) => {
      const token = this.statements.reset.get(tokenHash);
      if (!token || token.used_at !== null || token.expires_at <= now) return null;
      if (this.statements.markResetUsed.run(now, tokenHash).changes !== 1) return null;
      this.statements.updatePassword.run(passwordHash, token.user_id);
      this.statements.deleteUserSessions.run(token.user_id);
      this.statements.deletePendingResets.run(token.user_id);
      return this.statements.userById.get(token.user_id);
    });
  }

  getUserByEmail(email) {
    return this.statements.userByEmail.get(email) || null;
  }

  getUserById(userId) {
    return this.statements.userById.get(userId) || null;
  }

  createUser({ id, username, email, passwordHash, createdAt }) {
    this.statements.insertUser.run(id, username, email, passwordHash, createdAt);
    return this.getUserById(id);
  }

  createVerificationToken(userId, tokenHash, expiresAt) {
    const create = this.db.transaction(() => {
      this.statements.deletePendingVerifications.run(userId);
      this.statements.insertVerification.run(tokenHash, userId, expiresAt);
    });
    create();
  }

  verifyEmail(tokenHash, now = Date.now()) {
    return this.consumeVerification(tokenHash, now);
  }

  createSession(tokenHash, userId, expiresAt, expectedPasswordHash, createdAt = Date.now()) {
    return this.statements.insertSessionForPassword.run(
      tokenHash,
      expiresAt,
      createdAt,
      userId,
      expectedPasswordHash
    ).changes === 1;
  }

  getSession(tokenHash, now = Date.now()) {
    const session = this.statements.session.get(tokenHash, now);
    return session && session.email_verified ? session : null;
  }

  touchSession(tokenHash, expiresAt) {
    this.statements.updateSessionExpiry.run(expiresAt, tokenHash);
  }

  revokeSession(tokenHash) {
    this.statements.deleteSession.run(tokenHash);
  }

  revokeUserSessions(userId) {
    this.statements.deleteUserSessions.run(userId);
  }

  createPasswordReset(userId, tokenHash, expiresAt) {
    const create = this.db.transaction(() => {
      this.statements.deletePendingResets.run(userId);
      this.statements.insertReset.run(tokenHash, userId, expiresAt);
    });
    create();
  }

  resetPassword(tokenHash, passwordHash, now = Date.now()) {
    return this.consumeReset(tokenHash, passwordHash, now);
  }

  prune(now = Date.now()) {
    this.statements.deleteExpired.run(now);
    this.statements.deleteExpiredVerifications.run(now);
    this.statements.deleteExpiredResets.run(now);
  }

  close() {
    this.db.close();
  }
}

function createToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function derivePassword(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT_KEY_BYTES, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: 64 * 1024 * 1024
    }, (error, key) => error ? reject(error) : resolve(key));
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await derivePassword(String(password), salt);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

async function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt' ||
      Number(parts[1]) !== SCRYPT_N || Number(parts[2]) !== SCRYPT_R ||
      Number(parts[3]) !== SCRYPT_P) return false;
  const salt = Buffer.from(parts[4], 'base64url');
  const expected = Buffer.from(parts[5], 'base64url');
  if (salt.length !== 16 || expected.length !== SCRYPT_KEY_BYTES) return false;
  const actual = await derivePassword(String(password), salt);
  return crypto.timingSafeEqual(actual, expected);
}

module.exports = {
  AuthStore,
  createToken,
  hashToken,
  hashPassword,
  verifyPassword
};
