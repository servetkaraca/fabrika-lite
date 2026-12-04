'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const MAGIC = Buffer.from('FBLITEBK'); // 8 bytes; header version is authenticated as AAD.
const TAG_BYTES = 16;
const MAX_SNAPSHOT_BYTES = 512 * 1024 * 1024;
const MAX_HEADER_BYTES = 2048;
const BACKUP_NAME_RE = /^fabrika-full-\d{8}T\d{6}Z-[a-f0-9]{12}\.flb$/;

function parseBackupKey(value = process.env.BACKUP_ENCRYPTION_KEY) {
  const configured = String(value || '').trim();
  if (!configured) throw new Error('BACKUP_ENCRYPTION_KEY is required (32-byte Base64 or 64-character hex).');
  if (/^(?:REPLACE_|CHANGE_ME(?:_|$)|CHANGEME\b|YOUR_|PLACEHOLDER(?:_|$))/i.test(configured)) {
    throw new Error('BACKUP_ENCRYPTION_KEY must be generated, not copied from a deployment template.');
  }
  const key = /^[a-f0-9]{64}$/i.test(configured) ? Buffer.from(configured, 'hex') : Buffer.from(configured, 'base64');
  if (key.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY must decode to exactly 32 bytes.');
  return key;
}

function encryptSnapshot(snapshot, keyValue, createdAt = new Date().toISOString()) {
  if (!Buffer.isBuffer(snapshot) || snapshot.length < 100 || snapshot.length > MAX_SNAPSHOT_BYTES) {
    throw new Error(`SQLite snapshot size must be between 100 bytes and ${MAX_SNAPSHOT_BYTES} bytes.`);
  }
  const key = Buffer.isBuffer(keyValue) ? keyValue : parseBackupKey(keyValue);
  if (key.length !== 32) throw new Error('Backup key must be exactly 32 bytes.');
  const iv = crypto.randomBytes(12);
  const header = Buffer.from(JSON.stringify({ version: 1, createdAt: new Date(createdAt).toISOString(), iv: iv.toString('base64'), plainBytes: snapshot.length }), 'utf8');
  const headerLength = Buffer.alloc(4);
  headerLength.writeUInt32BE(header.length);
  const aad = Buffer.concat([MAGIC, headerLength, header]);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(snapshot), cipher.final()]);
  return Buffer.concat([aad, ciphertext, cipher.getAuthTag()]);
}

function decryptSnapshot(envelope, keyValue) {
  if (!Buffer.isBuffer(envelope) || envelope.length < MAGIC.length + 4 + 16 + TAG_BYTES
      || envelope.length > MAX_SNAPSHOT_BYTES + MAX_HEADER_BYTES + MAGIC.length + 4 + TAG_BYTES) {
    throw new Error('Encrypted backup has an invalid size.');
  }
  if (!envelope.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Encrypted backup format is not recognized.');
  const headerLength = envelope.readUInt32BE(MAGIC.length);
  const headerStart = MAGIC.length + 4;
  const payloadStart = headerStart + headerLength;
  if (!headerLength || headerLength > MAX_HEADER_BYTES || payloadStart + TAG_BYTES > envelope.length) {
    throw new Error('Encrypted backup header is invalid.');
  }
  let header;
  try { header = JSON.parse(envelope.subarray(headerStart, payloadStart).toString('utf8')); }
  catch (_) { throw new Error('Encrypted backup header is invalid.'); }
  if (header?.version !== 1 || !Number.isSafeInteger(header.plainBytes)
      || header.plainBytes < 100 || header.plainBytes > MAX_SNAPSHOT_BYTES) {
    throw new Error('Encrypted backup version or size is unsupported.');
  }
  const iv = Buffer.from(String(header.iv || ''), 'base64');
  if (iv.length !== 12) throw new Error('Encrypted backup nonce is invalid.');
  const key = Buffer.isBuffer(keyValue) ? keyValue : parseBackupKey(keyValue);
  if (key.length !== 32) throw new Error('Backup key must be exactly 32 bytes.');
  const aad = envelope.subarray(0, payloadStart);
  const ciphertext = envelope.subarray(payloadStart, envelope.length - TAG_BYTES);
  const tag = envelope.subarray(envelope.length - TAG_BYTES);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const snapshot = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (snapshot.length !== header.plainBytes) {
      snapshot.fill(0);
      throw new Error('Authenticated SQLite snapshot length does not match its header.');
    }
    return { snapshot, metadata: { version: header.version, createdAt: header.createdAt, plainBytes: header.plainBytes } };
  } catch (error) {
    if (error.message.includes('length does not match')) throw error;
    throw new Error('Backup authentication failed: wrong key or damaged file.');
  }
}

function ensurePrivateDirectory(directory) {
  const absolute = path.resolve(directory);
  fs.mkdirSync(absolute, { recursive: true, mode: 0o700 });
  const stats = fs.lstatSync(absolute);
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('Backup directory must be a real directory, not a symlink.');
  if ((stats.mode & 0o077) !== 0) throw new Error('Backup directory permissions must be 0700 or stricter.');
  return absolute;
}

function atomicWriteFile(filePath, contents, mode = 0o600) {
  const directory = path.dirname(filePath);
  const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tempPath, 'wx', mode);
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tempPath, filePath);
    try { const dirFd = fs.openSync(directory, 'r'); fs.fsyncSync(dirFd); fs.closeSync(dirFd); } catch (_) {}
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.rmSync(tempPath, { force: true }); } catch (_) {}
    throw error;
  }
}

function serializeDatabase(databasePath) {
  const absolute = path.resolve(databasePath);
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) throw new Error(`Database file does not exist: ${absolute}`);
  const db = new Database(absolute, { readonly: true, fileMustExist: true });
  try {
    const snapshot = db.serialize();
    if (!Buffer.isBuffer(snapshot)) throw new Error('SQLite did not return a binary snapshot.');
    return snapshot;
  } finally { db.close(); }
}

function pruneBackups(directory, retentionDays, nowMs = Date.now()) {
  const days = Number(retentionDays);
  if (!Number.isInteger(days) || days < 1) return 0;
  const cutoff = nowMs - days * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !BACKUP_NAME_RE.test(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.mtimeMs >= cutoff) continue;
    fs.unlinkSync(fullPath); removed += 1;
  }
  return removed;
}

function createEncryptedBackup({ databasePath, backupDir, key = process.env.BACKUP_ENCRYPTION_KEY,
  retentionDays = Number(process.env.BACKUP_RETENTION_DAYS || 14), now = new Date() }) {
  const keyBytes = Buffer.isBuffer(key) ? key : parseBackupKey(key);
  const directory = ensurePrivateDirectory(backupDir);
  let snapshot = serializeDatabase(databasePath);
  try {
    const createdAt = new Date(now).toISOString();
    const envelope = encryptSnapshot(snapshot, keyBytes, createdAt);
    const stamp = createdAt.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const filePath = path.join(directory, `fabrika-full-${stamp}-${crypto.randomBytes(6).toString('hex')}.flb`);
    atomicWriteFile(filePath, envelope, 0o600);
    const stat = fs.statSync(filePath);
    if ((stat.mode & 0o077) !== 0) throw new Error('Encrypted backup file permissions must be 0600 or stricter.');
    pruneBackups(directory, retentionDays, new Date(now).getTime());
    return { filePath, encryptedBytes: stat.size, plainBytes: snapshot.length, createdAt };
  } finally { snapshot.fill(0); }
}

function readEncryptedBackup(filePath, key) {
  const absolute = path.resolve(filePath);
  const stat = fs.lstatSync(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Backup input must be a regular file, not a symlink.');
  if (stat.size > MAX_SNAPSHOT_BYTES + MAX_HEADER_BYTES + MAGIC.length + 4 + TAG_BYTES) throw new Error('Encrypted backup exceeds the configured maximum size.');
  return decryptSnapshot(fs.readFileSync(absolute), key);
}

function inspectSQLiteFile(filePath) {
  const db = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    const integrity = db.pragma('integrity_check');
    const integrityCheck = integrity.length === 1 ? Object.values(integrity[0])[0] : 'failed';
    if (integrityCheck !== 'ok') throw new Error(`SQLite integrity_check failed: ${String(integrityCheck).slice(0, 300)}`);
    const tableCount = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n;
    if (!tableCount) throw new Error('SQLite snapshot contains no application tables.');
    return { integrityCheck: 'ok', tableCount };
  } finally { db.close(); }
}

function inspectSnapshot(snapshot) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabrika-full-backup-verify-'));
  try {
    try { fs.chmodSync(tempDir, 0o700); } catch (_) {}
    const tempFile = path.join(tempDir, 'snapshot.sqlite');
    const fd = fs.openSync(tempFile, 'wx', 0o600);
    try { fs.writeFileSync(fd, snapshot); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return inspectSQLiteFile(tempFile);
  } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
}

function verifyEncryptedBackup({ filePath, key = process.env.BACKUP_ENCRYPTION_KEY }) {
  const keyBytes = Buffer.isBuffer(key) ? key : parseBackupKey(key);
  const { snapshot, metadata } = readEncryptedBackup(filePath, keyBytes);
  try { return { ...metadata, ...inspectSnapshot(snapshot) }; }
  finally { snapshot.fill(0); }
}

function restoreEncryptedBackup({ filePath, databasePath, backupDir,
  key = process.env.BACKUP_ENCRYPTION_KEY, allowOverwrite = false, databaseQuiesced = false }) {
  if (!databaseQuiesced) throw new Error('Restore requires DATABASE_QUIESCED=YES; stop all application processes first.');
  const target = path.resolve(databasePath);
  const exists = fs.existsSync(target);
  if (exists && !allowOverwrite) throw new Error('Restore would replace an existing database; explicit confirmation is required.');
  const keyBytes = Buffer.isBuffer(key) ? key : parseBackupKey(key);
  const { snapshot, metadata } = readEncryptedBackup(filePath, keyBytes);
  const targetDirectory = path.dirname(target);
  fs.mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
  const staging = path.join(targetDirectory, `.${path.basename(target)}.restore-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let preRestoreBackup = null;
  try {
    const inspected = inspectSnapshot(snapshot);
    if (exists) {
      if (!backupDir) throw new Error('BACKUP_DIR is required to create a pre-restore safety backup.');
      preRestoreBackup = createEncryptedBackup({ databasePath: target, backupDir, key: keyBytes });
    }
    const fd = fs.openSync(staging, 'wx', 0o600);
    try { fs.writeFileSync(fd, snapshot); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const stagedInspection = inspectSQLiteFile(staging);
    if (stagedInspection.integrityCheck !== 'ok') throw new Error('Staged restore failed SQLite integrity verification.');
    if (exists) {
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${target}${suffix}`;
        if (fs.existsSync(sidecar)) fs.rmSync(sidecar, { force: true });
      }
    }
    fs.renameSync(staging, target);
    fs.chmodSync(target, 0o600);
    try { const dirFd = fs.openSync(targetDirectory, 'r'); fs.fsyncSync(dirFd); fs.closeSync(dirFd); } catch (_) {}
    return { restored: true, databasePath: target, metadata, integrityCheck: inspected.integrityCheck,
      tableCount: inspected.tableCount, preRestoreBackup: preRestoreBackup?.filePath || null };
  } finally {
    snapshot.fill(0);
    try { fs.rmSync(staging, { force: true }); } catch (_) {}
  }
}

module.exports = {
  MAX_SNAPSHOT_BYTES, parseBackupKey, encryptSnapshot, decryptSnapshot,
  createEncryptedBackup, verifyEncryptedBackup, restoreEncryptedBackup,
};
