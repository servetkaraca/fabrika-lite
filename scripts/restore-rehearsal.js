'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { parseBackupKey, restoreEncryptedBackup } = require('../lib/encrypted-backup');

const backupFile = process.argv[2];
if (!backupFile) {
  console.error('Usage: node scripts/restore-rehearsal.js <encrypted-backup-file>');
  process.exit(2);
}

const key = parseBackupKey(process.env.BACKUP_ENCRYPTION_KEY);
const rehearsalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabrika-restore-rehearsal-'));
try {
  try { fs.chmodSync(rehearsalDir, 0o700); } catch (_) {}
  const restoredPath = path.join(rehearsalDir, 'rehearsal.sqlite');
  const result = restoreEncryptedBackup({ filePath: backupFile, databasePath: restoredPath,
    key, allowOverwrite: false, databaseQuiesced: true });
  const db = new Database(restoredPath, { readonly: true, fileMustExist: true });
  let report;
  try {
    const requiredTables = ['organizations','sites','users','role_assignments','web_sessions','user_mfa','audit_logs'];
    const missingTables = requiredTables.filter(name => !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    if (missingTables.length) throw new Error(`Restored database is missing required tables: ${missingTables.join(', ')}`);
    const foreignKeyIssues = db.pragma('foreign_key_check');
    if (foreignKeyIssues.length) throw new Error(`Restore drill found ${foreignKeyIssues.length} foreign-key issue(s).`);
    report = {
      organizations: db.prepare('SELECT COUNT(*) AS n FROM organizations').get().n,
      sites: db.prepare('SELECT COUNT(*) AS n FROM sites').get().n,
      users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
      roleAssignments: db.prepare('SELECT COUNT(*) AS n FROM role_assignments').get().n,
      sessions: db.prepare('SELECT COUNT(*) AS n FROM web_sessions').get().n,
      enabledMfaAccounts: db.prepare('SELECT COUNT(*) AS n FROM user_mfa').get().n,
      auditRecords: db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n,
    };
  } finally { db.close(); }
  console.log(JSON.stringify({ ok: true, restoreDrill: 'passed', integrityCheck: result.integrityCheck,
    tableCount: result.tableCount, sourceBackup: path.basename(backupFile), counts: report }));
} catch (error) {
  console.error(JSON.stringify({ ok: false, restoreDrill: 'failed', error: error.message }));
  process.exitCode = 1;
} finally {
  fs.rmSync(rehearsalDir, { recursive: true, force: true });
}
