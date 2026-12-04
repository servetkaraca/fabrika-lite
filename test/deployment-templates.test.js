'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

test('deployment templates keep app, database, backup key and encrypted backup within separate trust boundaries', () => {
  const app = read('deploy/systemd/fabrika-lite.service');
  const backup = read('deploy/systemd/fabrika-lite-backup.service');
  const appEnv = read('deploy/app.env.example');
  const backupEnv = read('deploy/backup.env.example');
  const proxy = read('deploy/nginx/fabrika-lite.conf.example');

  assert.match(app, /^User=fabrika-lite$/m);
  assert.match(app, /^Group=fabrika-lite-data$/m);
  assert.match(app, /^StateDirectory=fabrika-lite$/m);
  assert.match(app, /^StateDirectoryMode=0750$/m);
  assert.match(app, /^UMask=0027$/m);
  assert.match(app, /^ProtectSystem=strict$/m);
  assert.match(app, /^ReadWritePaths=\/var\/lib\/fabrika-lite$/m);
  assert.match(app, /^NoNewPrivileges=true$/m);

  assert.match(backup, /^User=fabrika-lite-backup$/m);
  assert.match(backup, /^Group=fabrika-lite-backup$/m);
  assert.match(backup, /^SupplementaryGroups=fabrika-lite-data$/m);
  assert.match(backup, /^UMask=0077$/m);
  assert.match(backup, /^ProtectSystem=strict$/m);
  assert.match(backup, /^ReadWritePaths=\/var\/backups\/fabrika-lite$/m);
  assert.doesNotMatch(backup, /^ReadWritePaths=\/var\/lib\/fabrika-lite/m,
    'the backup job reads SQLite but cannot write to its live data directory');

  assert.match(appEnv, /^HOST=127\.0\.0\.1$/m);
  assert.match(appEnv, /^DB_FILE=\/var\/lib\/fabrika-lite\/fabrika-lite\.sqlite$/m);
  assert.doesNotMatch(appEnv, /^BACKUP_ENCRYPTION_KEY=/m);
  assert.match(backupEnv, /^DB_FILE=\/var\/lib\/fabrika-lite\/fabrika-lite\.sqlite$/m);
  assert.match(backupEnv, /^BACKUP_DIR=\/var\/backups\/fabrika-lite$/m);
  assert.match(backupEnv, /^BACKUP_ENCRYPTION_KEY=/m);
  assert.match(appEnv, /root:root mode 0600/);
  assert.match(backupEnv, /root:root mode 0600/);

  assert.match(proxy, /proxy_pass http:\/\/127\.0\.0\.1:3000/);
  assert.match(proxy, /proxy_set_header X-Forwarded-For \$remote_addr/);
  assert.match(proxy, /location = \/internal\/metrics\s*\{\s*return 404;/);
  assert.match(read('server.js'), /app\.set\('trust proxy', 1\)/);
});

test('the app umask gives the dedicated backup group read-only access to a live SQLite snapshot', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabrika-umask-check-'));
  const databasePath = path.join(tempDir, 'permissions.sqlite');
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const Database = require('better-sqlite3');
    process.umask(0o027);
    const file = process.env.DB_FILE;
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE check_permissions(value INTEGER); INSERT INTO check_permissions VALUES(1)');
    const modes = [file, file + '-wal', file + '-shm'].map(target => fs.statSync(target).mode & 0o777);
    console.log(JSON.stringify(modes));
    db.close();
  `;
  try {
    const result = spawnSync(process.execPath, ['-e', script], {
      cwd: root, env: { ...process.env, DB_FILE: databasePath }, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim()), [0o640, 0o640, 0o640]);
  } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
});
