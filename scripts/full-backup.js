'use strict';

const path = require('node:path');
const {
  createEncryptedBackup, verifyEncryptedBackup, restoreEncryptedBackup, parseBackupKey,
} = require('../lib/encrypted-backup');

const root = path.resolve(__dirname, '..');
const databasePath = path.resolve(process.env.DB_FILE || path.join(root, 'data', 'fabrika-lite.sqlite'));
const backupDir = path.resolve(process.env.BACKUP_DIR || path.join(root, 'data', 'backups'));
const command = process.argv[2] || 'create';

function usage() {
  console.error(`Usage:\n  node scripts/full-backup.js create\n  node scripts/full-backup.js verify <encrypted-file>\n  node scripts/full-backup.js restore <encrypted-file>  # requires DATABASE_QUIESCED=YES and RESTORE_CONFIRMATION=REPLACE_DATABASE\n\nRequired: BACKUP_ENCRYPTION_KEY (32-byte Base64 or 64-character hex).\nOptional: DB_FILE, BACKUP_DIR, BACKUP_RETENTION_DAYS (default 14).`);
  process.exitCode = 2;
}

try {
  const key = parseBackupKey(process.env.BACKUP_ENCRYPTION_KEY);
  if (command === 'create') {
    const result = createEncryptedBackup({ databasePath, backupDir, key,
      retentionDays: Number(process.env.BACKUP_RETENTION_DAYS || 14) });
    const verification = verifyEncryptedBackup({ filePath: result.filePath, key });
    if (verification.integrityCheck !== 'ok') throw new Error('New encrypted backup failed read-after-write integrity verification.');
    console.log(JSON.stringify({ ok: true, file: result.filePath, encryptedBytes: result.encryptedBytes,
      snapshotBytes: result.plainBytes, createdAt: result.createdAt, verified: true,
      integrityCheck: verification.integrityCheck, tableCount: verification.tableCount }));
  } else if (command === 'verify') {
    const filePath = process.argv[3];
    if (!filePath) { usage(); }
    else {
      const result = verifyEncryptedBackup({ filePath, key });
      console.log(JSON.stringify({ ok: true, file: path.resolve(filePath), ...result }));
    }
  } else if (command === 'restore') {
    const filePath = process.argv[3];
    if (!filePath) { usage(); }
    else {
      if (process.env.DATABASE_QUIESCED !== 'YES') throw new Error('Stop all application processes and set DATABASE_QUIESCED=YES before restore.');
      if (process.env.RESTORE_CONFIRMATION !== 'REPLACE_DATABASE') throw new Error('Set RESTORE_CONFIRMATION=REPLACE_DATABASE to confirm destructive database replacement.');
      const result = restoreEncryptedBackup({ filePath, databasePath, backupDir, key,
        allowOverwrite: true, databaseQuiesced: true });
      console.log(JSON.stringify({ ok: true, ...result }));
    }
  } else usage();
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message }));
  process.exitCode = 1;
}
