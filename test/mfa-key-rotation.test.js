'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { verifyEncryptedBackup } = require('../lib/encrypted-backup');
const { MFA_AAD_PREFIX, rotateMfaKeys } = require('../scripts/rotate-mfa-key');

const OLD_KEY = Buffer.alloc(32, 0x31);
const NEW_KEY = Buffer.alloc(32, 0x52);
const BACKUP_KEY = Buffer.alloc(32, 0x73);
const options = (fixture, overrides = {}) => ({
  databasePath: fixture.databasePath,
  backupDir: fixture.backupDir,
  oldKey: OLD_KEY.toString('base64'),
  newKey: NEW_KEY.toString('base64'),
  backupKey: BACKUP_KEY.toString('base64'),
  databaseQuiesced: true,
  confirmation: 'REWRAP_MFA_SECRETS',
  ...overrides,
});

function makeFixture() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabrika-mfa-rotation-'));
  const databasePath = path.join(tempDir, 'app.sqlite');
  const backupDir = path.join(tempDir, 'backups');
  const db = new Database(databasePath);
  db.exec(`CREATE TABLE user_mfa (
    user_id TEXT PRIMARY KEY, secret_ciphertext TEXT NOT NULL, secret_iv TEXT NOT NULL, secret_tag TEXT NOT NULL
  );
  CREATE TABLE user_mfa_setup (
    user_id TEXT PRIMARY KEY, secret_ciphertext TEXT NOT NULL, secret_iv TEXT NOT NULL, secret_tag TEXT NOT NULL
  );`);
  db.close();
  return { tempDir, databasePath, backupDir };
}

function encryptForFixture(secret, userId, key, bindToUser) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (bindToUser) cipher.setAAD(Buffer.from(`${MFA_AAD_PREFIX}${userId}`));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return { secret_ciphertext: ciphertext.toString('base64'), secret_iv: iv.toString('base64'), secret_tag: cipher.getAuthTag().toString('base64') };
}

function decryptBound(row, userId, key) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(row.secret_iv, 'base64'));
  decipher.setAAD(Buffer.from(`${MFA_AAD_PREFIX}${userId}`));
  decipher.setAuthTag(Buffer.from(row.secret_tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(row.secret_ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

function insertRow(databasePath, table, userId, encrypted) {
  const db = new Database(databasePath);
  try {
    db.prepare(`INSERT INTO ${table}(user_id,secret_ciphertext,secret_iv,secret_tag) VALUES(?,?,?,?)`)
      .run(userId, encrypted.secret_ciphertext, encrypted.secret_iv, encrypted.secret_tag);
  } finally { db.close(); }
}

test('MFA key rotation rewraps current and legacy records and verifies a distinct encrypted safety backup', () => {
  const fixture = makeFixture();
  try {
    const expected = {
      activeLegacy: 'JBSWY3DPEHPK3PXP',
      activeBound: 'KRSXG5DSNFXGOIDB',
      setupLegacy: 'MFRGGZDFMZTWQ2LK',
      setupBound: 'ONSWG4TFOQ======',
    };
    insertRow(fixture.databasePath, 'user_mfa', 'active-legacy', encryptForFixture(expected.activeLegacy, 'active-legacy', OLD_KEY, false));
    insertRow(fixture.databasePath, 'user_mfa', 'active-bound', encryptForFixture(expected.activeBound, 'active-bound', OLD_KEY, true));
    insertRow(fixture.databasePath, 'user_mfa_setup', 'setup-legacy', encryptForFixture(expected.setupLegacy, 'setup-legacy', OLD_KEY, false));
    insertRow(fixture.databasePath, 'user_mfa_setup', 'setup-bound', encryptForFixture(expected.setupBound, 'setup-bound', OLD_KEY, true));

    const result = rotateMfaKeys(options(fixture));
    assert.deepEqual(result.rotated, {
      active: { rotated: 2, legacyRewrapped: 1 },
      setup: { rotated: 2, legacyRewrapped: 1 },
    });
    assert.equal(fs.existsSync(result.backupFile), true);
    assert.equal(verifyEncryptedBackup({ filePath: result.backupFile, key: BACKUP_KEY }).integrityCheck, 'ok');

    const db = new Database(fixture.databasePath, { readonly: true });
    try {
      for (const [table, userId, secret] of [
        ['user_mfa', 'active-legacy', expected.activeLegacy],
        ['user_mfa', 'active-bound', expected.activeBound],
        ['user_mfa_setup', 'setup-legacy', expected.setupLegacy],
        ['user_mfa_setup', 'setup-bound', expected.setupBound],
      ]) {
        const row = db.prepare(`SELECT * FROM ${table} WHERE user_id=?`).get(userId);
        assert.equal(decryptBound(row, userId, NEW_KEY), secret, `${table}/${userId} was rewrapped for the new key and AAD`);
        assert.throws(() => decryptBound(row, 'different-user', NEW_KEY), undefined,
          'rotated MFA ciphertext remains bound to its original user');
      }
    } finally { db.close(); }
  } finally { fs.rmSync(fixture.tempDir, { recursive: true, force: true }); }
});

test('MFA key rotation is all-or-nothing if any row fails authentication', () => {
  const fixture = makeFixture();
  try {
    const good = encryptForFixture('JBSWY3DPEHPK3PXP', 'a-valid-row', OLD_KEY, false);
    insertRow(fixture.databasePath, 'user_mfa', 'a-valid-row', good);
    insertRow(fixture.databasePath, 'user_mfa', 'z-corrupt-row', {
      secret_ciphertext: Buffer.from('bad').toString('base64'), secret_iv: crypto.randomBytes(12).toString('base64'),
      secret_tag: crypto.randomBytes(16).toString('base64'),
    });

    assert.throws(() => rotateMfaKeys(options(fixture)), /Could not authenticate an MFA secret/);
    const db = new Database(fixture.databasePath, { readonly: true });
    try {
      const unchanged = db.prepare("SELECT secret_ciphertext,secret_iv,secret_tag FROM user_mfa WHERE user_id='a-valid-row'").get();
      assert.deepEqual(unchanged, good, 'earlier rows roll back when a later row cannot be decrypted');
    } finally { db.close(); }
    const backups = fs.readdirSync(fixture.backupDir).filter(name => name.endsWith('.flb'));
    assert.equal(backups.length, 1, 'a pre-rotation recovery backup remains after an aborted migration');
  } finally { fs.rmSync(fixture.tempDir, { recursive: true, force: true }); }
});

test('MFA key rotation refuses to run without quiescence and explicit confirmation', () => {
  assert.throws(() => rotateMfaKeys({ databaseQuiesced: false }), /DATABASE_QUIESCED=YES/);
  assert.throws(() => rotateMfaKeys({ databaseQuiesced: true }), /MFA_ROTATION_CONFIRMATION/);
});
