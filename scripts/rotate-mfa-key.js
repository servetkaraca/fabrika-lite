'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createEncryptedBackup, verifyEncryptedBackup, parseBackupKey } = require('../lib/encrypted-backup');

const root = path.resolve(__dirname, '..');
const MFA_AAD_PREFIX = 'fabrika-lite:mfa:v1:';
const TABLES = [
  { name: 'user_mfa', label: 'active' },
  { name: 'user_mfa_setup', label: 'setup' },
];

function parseMfaKey(value, label) {
  const configured = String(value || '').trim();
  if (!configured) throw new Error(`${label} is required (32-byte Base64 or 64-character hex).`);
  const key = /^[a-f0-9]{64}$/i.test(configured) ? Buffer.from(configured, 'hex') : Buffer.from(configured, 'base64');
  if (key.length !== 32) throw new Error(`${label} must decode to exactly 32 bytes.`);
  return key;
}

function decryptMfaRow(row, userId, key) {
  const decrypt = bindToUser => {
    const iv = Buffer.from(row.secret_iv, 'base64');
    const tag = Buffer.from(row.secret_tag, 'base64');
    if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid AES-GCM parameters.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    if (bindToUser) decipher.setAAD(Buffer.from(`${MFA_AAD_PREFIX}${userId}`, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(row.secret_ciphertext, 'base64')), decipher.final()]);
  };
  try { return { plaintext: decrypt(true), legacy: false }; }
  catch (_) {
    try { return { plaintext: decrypt(false), legacy: true }; }
    catch (_) { throw new Error('Could not authenticate an MFA secret with the old key; no database changes were committed.'); }
  }
}

function encryptMfaRow(plaintext, userId, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${MFA_AAD_PREFIX}${userId}`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { secret_ciphertext: ciphertext.toString('base64'), secret_iv: iv.toString('base64'), secret_tag: cipher.getAuthTag().toString('base64') };
}

function preflightDatabase(databasePath) {
  const absolute = path.resolve(databasePath);
  const stat = fs.lstatSync(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('DB_FILE must point to a regular SQLite database file.');
  const db = new Database(absolute, { readonly: true, fileMustExist: true });
  try {
    const existing = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    for (const { name } of TABLES) {
      if (!existing.has(name)) throw new Error(`Required MFA table is missing: ${name}`);
      const columns = new Set(db.prepare(`PRAGMA table_info(${name})`).all().map(row => row.name));
      for (const column of ['user_id','secret_ciphertext','secret_iv','secret_tag']) {
        if (!columns.has(column)) throw new Error(`Required column ${name}.${column} is missing.`);
      }
    }
  } finally { db.close(); }
  return absolute;
}

function rotateMfaKeys({ databasePath = process.env.DB_FILE || path.join(root, 'data', 'fabrika-lite.sqlite'),
  backupDir = process.env.BACKUP_DIR || path.join(root, 'data', 'backups'),
  oldKey: oldKeyValue = process.env.MFA_OLD_ENCRYPTION_KEY,
  newKey: newKeyValue = process.env.MFA_NEW_ENCRYPTION_KEY,
  backupKey: backupKeyValue = process.env.BACKUP_ENCRYPTION_KEY,
  databaseQuiesced = false, confirmation = '' } = {}) {
  if (databaseQuiesced !== true) throw new Error('Stop all application processes and set DATABASE_QUIESCED=YES before key rotation.');
  if (confirmation !== 'REWRAP_MFA_SECRETS') throw new Error('Set MFA_ROTATION_CONFIRMATION=REWRAP_MFA_SECRETS to confirm destructive key rotation.');

  const oldKey = parseMfaKey(oldKeyValue, 'MFA_OLD_ENCRYPTION_KEY');
  let newKey;
  let backupKey;
  try {
    newKey = parseMfaKey(newKeyValue, 'MFA_NEW_ENCRYPTION_KEY');
    backupKey = parseBackupKey(backupKeyValue);
    if (crypto.timingSafeEqual(oldKey, newKey)) throw new Error('Old and new MFA keys must be different.');
    if (crypto.timingSafeEqual(backupKey, oldKey) || crypto.timingSafeEqual(backupKey, newKey)) {
      throw new Error('BACKUP_ENCRYPTION_KEY must be distinct from both MFA keys.');
    }

    const absoluteDatabase = preflightDatabase(databasePath);
    // Keep an encrypted, verified-restorable copy of the pre-rotation database
    // before touching any ciphertext. The old key must remain available until this
    // backup has been verified and the application is running with the new key.
    const backup = createEncryptedBackup({ databasePath: absoluteDatabase, backupDir, key: backupKey });
    const verifiedBackup = verifyEncryptedBackup({ filePath: backup.filePath, key: backupKey });
    if (verifiedBackup.integrityCheck !== 'ok') throw new Error('Pre-rotation safety backup failed integrity verification.');
    const db = new Database(absoluteDatabase);
    try {
      db.pragma('foreign_keys = ON');
      const rotate = db.transaction(() => {
        const counts = {};
        for (const { name, label } of TABLES) {
          const rows = db.prepare(`SELECT user_id,secret_ciphertext,secret_iv,secret_tag FROM ${name} ORDER BY user_id`).all();
          const update = db.prepare(`UPDATE ${name} SET secret_ciphertext=?,secret_iv=?,secret_tag=? WHERE user_id=?`);
          let legacyRows = 0;
          for (const row of rows) {
            const { plaintext, legacy } = decryptMfaRow(row, row.user_id, oldKey);
            try {
              const encrypted = encryptMfaRow(plaintext, row.user_id, newKey);
              const verified = decryptMfaRow(encrypted, row.user_id, newKey).plaintext;
              try {
                if (verified.length !== plaintext.length || !crypto.timingSafeEqual(verified, plaintext)) {
                  throw new Error('Post-rotation MFA verification failed; no database changes were committed.');
                }
              } finally { verified.fill(0); }
              update.run(encrypted.secret_ciphertext, encrypted.secret_iv, encrypted.secret_tag, row.user_id);
              if (legacy) legacyRows += 1;
            } finally { plaintext.fill(0); }
          }
          counts[label] = { rotated: rows.length, legacyRewrapped: legacyRows };
        }
        return counts;
      });
      const rotated = rotate.immediate();
      return { databasePath: absoluteDatabase, backupFile: backup.filePath, encryptedBackupBytes: backup.encryptedBytes, rotated };
    } finally { db.close(); }
  } finally {
    oldKey.fill(0);
    newKey?.fill(0);
    backupKey?.fill(0);
  }
}

function main() {
  const result = rotateMfaKeys({
    databaseQuiesced: process.env.DATABASE_QUIESCED === 'YES',
    confirmation: process.env.MFA_ROTATION_CONFIRMATION || '',
  });
  console.log(JSON.stringify({ ok: true, ...result }));
}

if (require.main === module) {
  try { main(); }
  catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 1;
  }
}

module.exports = { MFA_AAD_PREFIX, parseMfaKey, decryptMfaRow, encryptMfaRow, rotateMfaKeys };
