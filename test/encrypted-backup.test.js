'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  createEncryptedBackup, verifyEncryptedBackup, restoreEncryptedBackup, parseBackupKey,
} = require('../lib/encrypted-backup');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabrika-full-backup-test-'));
after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test('backup-key parser rejects public deployment placeholders, even if their base64 length is valid', () => {
  const templateKey = 'REPLACE_WITH_DISTINCT_32_BYTE_BASE64_SECRET';
  assert.equal(Buffer.from(templateKey, 'base64').length, 32);
  assert.throws(() => parseBackupKey(templateKey), /deployment template/);
});

function createFixture(filePath, prefix) {
  const db = new Database(filePath);
  try {
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE organizations(id TEXT PRIMARY KEY,name TEXT);
      CREATE TABLE sites(id TEXT PRIMARY KEY,organization_id TEXT,name TEXT);
      CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT,password_hash TEXT);
      CREATE TABLE role_assignments(id TEXT PRIMARY KEY,user_id TEXT,site_id TEXT,role TEXT);
      CREATE TABLE web_sessions(sid TEXT PRIMARY KEY,session_json TEXT,expires_at INTEGER);
      CREATE TABLE user_mfa(user_id TEXT PRIMARY KEY,secret_ciphertext TEXT);
      CREATE TABLE audit_logs(id TEXT PRIMARY KEY,action TEXT);`);
    const tx = db.transaction(() => {
      db.prepare('INSERT INTO users VALUES(?,?,?)').run(`${prefix}-u`, `${prefix}@example.test`, 'scrypt:private-hash');
      db.prepare('INSERT INTO role_assignments VALUES(?,?,?,?)').run(`${prefix}-r`, `${prefix}-u`, `${prefix}-site`, 'admin');
      db.prepare('INSERT INTO web_sessions VALUES(?,?,?)').run(`${prefix}-sid`, JSON.stringify({ userId: `${prefix}-u`, siteId: `${prefix}-site` }), Date.now() + 3600000);
      db.prepare('INSERT INTO user_mfa VALUES(?,?)').run(`${prefix}-u`, 'encrypted-totp-secret');
      db.prepare('INSERT INTO audit_logs VALUES(?,?)').run(`${prefix}-a`, 'restore-test');
    });
    tx();
  } finally { db.close(); }
}

test('encrypted full SQLite backup authenticates, verifies and restores user/security state', () => {
  const key = crypto.randomBytes(32);
  const sourcePath = path.join(tempDir, 'source.sqlite');
  const targetPath = path.join(tempDir, 'target.sqlite');
  const backupDir = path.join(tempDir, 'private-backups');
  createFixture(sourcePath, 'source');
  createFixture(targetPath, 'old');

  const created = createEncryptedBackup({ databasePath: sourcePath, backupDir, key, retentionDays: 14 });
  assert.match(path.basename(created.filePath), /^fabrika-full-\d{8}T\d{6}Z-[a-f0-9]{12}\.flb$/);
  const cliBackupDir = path.join(tempDir, 'cli-backups');
  const cliCreate = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'full-backup.js'), 'create'], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, DB_FILE: sourcePath, BACKUP_DIR: cliBackupDir, BACKUP_ENCRYPTION_KEY: key.toString('base64') },
  });
  assert.equal(cliCreate.status, 0, cliCreate.stderr);
  const cliResult = JSON.parse(cliCreate.stdout);
  assert.equal(cliResult.verified, true);
  assert.equal(cliResult.integrityCheck, 'ok');
  assert.equal(verifyEncryptedBackup({ filePath: cliResult.file, key }).integrityCheck, 'ok');
  assert.equal(fs.statSync(created.filePath).mode & 0o777, 0o600, 'backup file is private to its owner');
  assert.equal(fs.statSync(backupDir).mode & 0o777, 0o700, 'backup directory is private to its owner');
  assert.notEqual(fs.readFileSync(created.filePath).includes(Buffer.from('scrypt:private-hash')), true,
    'ciphertext never contains a plaintext password hash');
  const verified = verifyEncryptedBackup({ filePath: created.filePath, key });
  assert.equal(verified.integrityCheck, 'ok');
  assert.equal(verified.tableCount, 7);
  assert.equal(verified.plainBytes, created.plainBytes);
  const rehearsal = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'restore-rehearsal.js'), created.filePath], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, BACKUP_ENCRYPTION_KEY: key.toString('base64') },
  });
  assert.equal(rehearsal.status, 0, rehearsal.stderr);
  assert.match(rehearsal.stdout, /"restoreDrill":"passed"/);
  assert.throws(() => verifyEncryptedBackup({ filePath: created.filePath, key: crypto.randomBytes(32) }), /authentication failed/i);
  assert.throws(() => restoreEncryptedBackup({ filePath: created.filePath, databasePath: targetPath,
    backupDir, key, allowOverwrite: true, databaseQuiesced: false }), /DATABASE_QUIESCED/);

  const restored = restoreEncryptedBackup({ filePath: created.filePath, databasePath: targetPath,
    backupDir, key, allowOverwrite: true, databaseQuiesced: true });
  assert.equal(restored.restored, true);
  assert.equal(restored.integrityCheck, 'ok');
  assert.ok(restored.preRestoreBackup, 'restore preserves the pre-restore database as an encrypted backup');
  assert.equal(verifyEncryptedBackup({ filePath: restored.preRestoreBackup, key }).integrityCheck, 'ok');

  const db = new Database(targetPath, { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(db.prepare('SELECT id,email,password_hash FROM users').get(), {
      id: 'source-u', email: 'source@example.test', password_hash: 'scrypt:private-hash',
    });
    assert.equal(db.prepare('SELECT role FROM role_assignments WHERE user_id=?').get('source-u').role, 'admin');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM web_sessions WHERE sid=?').get('source-sid').n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_mfa WHERE user_id=?').get('source-u').n, 1);
    assert.equal(db.prepare('SELECT action FROM audit_logs WHERE id=?').get('source-a').action, 'restore-test');
  } finally { db.close(); }

  const damagedPath = path.join(tempDir, 'damaged.flb');
  const damaged = fs.readFileSync(created.filePath);
  damaged[damaged.length - 1] ^= 0xff;
  fs.writeFileSync(damagedPath, damaged, { mode: 0o600 });
  assert.throws(() => verifyEncryptedBackup({ filePath: damagedPath, key }), /authentication failed/i);
});
