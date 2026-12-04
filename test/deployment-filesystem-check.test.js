'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveSystemIdentities, assertIdentitySeparation, runDeploymentFilesystemCheck } = require('../scripts/deployment-filesystem-check');

function cloneWithIdentity(stats, uid, gid) {
  const clone = Object.create(Object.getPrototypeOf(stats));
  Object.assign(clone, stats);
  Object.defineProperties(clone, {
    uid: { value: uid, enumerable: true, writable: true },
    gid: { value: gid, enumerable: true, writable: true },
  });
  return clone;
}

function makeFixture({ includeDatabase = true } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fabrika-deployment-check-'));
  const rootUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const rootGid = typeof process.getgid === 'function' ? process.getgid() : 1000;
  const accounts = {
    appUid: rootUid + 101,
    dataGid: rootGid + 101,
    backupUid: rootUid + 202,
    backupGid: rootGid + 202,
    appHome: '/nonexistent',
    appShell: '/usr/sbin/nologin',
    backupHome: '/nonexistent',
    backupShell: '/usr/sbin/nologin',
    dataMembers: ['fabrika-lite-backup'],
    appSupplementaryGroups: [],
    backupSupplementaryGroups: ['fabrika-lite-data'],
  };
  const paths = {
    appEnvFile: path.join(root, 'etc', 'fabrika-lite', 'app.env'),
    backupEnvFile: path.join(root, 'etc', 'fabrika-lite', 'backup.env'),
    releases: path.join(root, 'opt', 'fabrika-lite', 'releases'),
    release: path.join(root, 'opt', 'fabrika-lite', 'releases', '20261125T120000Z'),
    current: path.join(root, 'opt', 'fabrika-lite', 'current'),
    state: path.join(root, 'var', 'lib', 'fabrika-lite'),
    database: path.join(root, 'var', 'lib', 'fabrika-lite', 'fabrika-lite.sqlite'),
    backups: path.join(root, 'var', 'backups', 'fabrika-lite'),
  };
  const backupFile = path.join(paths.backups, 'fabrika-full-20261125T120000Z-abcdef123456.flb');
  const mkdir = (directory, mode) => {
    fs.mkdirSync(directory, { recursive: true, mode });
    fs.chmodSync(directory, mode);
  };
  const write = (file, mode, content = 'fixture') => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode });
    fs.chmodSync(file, mode);
  };

  mkdir(path.dirname(paths.appEnvFile), 0o700);
  write(paths.appEnvFile, 0o600, 'SESSION_SECRET=DO_NOT_PRINT_TEST_SECRET');
  write(paths.backupEnvFile, 0o600, 'BACKUP_ENCRYPTION_KEY=DO_NOT_PRINT_BACKUP_KEY');

  mkdir(path.dirname(paths.current), 0o755);
  mkdir(paths.releases, 0o755);
  mkdir(paths.release, 0o755);
  mkdir(path.join(paths.release, 'public'), 0o755);
  write(path.join(paths.release, 'server.js'), 0o644);
  write(path.join(paths.release, 'public', 'app.js'), 0o644);
  fs.symlinkSync(path.join(paths.release, 'public', 'app.js'), path.join(paths.release, 'public', 'entry.js'));
  fs.symlinkSync(paths.release, paths.current);

  mkdir(paths.state, 0o750);
  if (includeDatabase) {
    write(paths.database, 0o640);
    write(`${paths.database}-wal`, 0o640);
    write(`${paths.database}-shm`, 0o640);
  }
  mkdir(paths.backups, 0o700);
  write(backupFile, 0o600, 'encrypted test artifact');

  const identityByPath = new Map([
    [path.resolve(paths.state), [accounts.appUid, accounts.dataGid]],
    [path.resolve(paths.database), [accounts.appUid, accounts.dataGid]],
    [path.resolve(`${paths.database}-wal`), [accounts.appUid, accounts.dataGid]],
    [path.resolve(`${paths.database}-shm`), [accounts.appUid, accounts.dataGid]],
    [path.resolve(paths.backups), [accounts.backupUid, accounts.backupGid]],
    [path.resolve(backupFile), [accounts.backupUid, accounts.backupGid]],
  ]);
  const adjust = (filePath, stats) => {
    const identity = identityByPath.get(path.resolve(String(filePath)));
    return identity ? cloneWithIdentity(stats, identity[0], identity[1]) : stats;
  };
  const fsImpl = {
    lstatSync: (filePath, ...args) => adjust(filePath, fs.lstatSync(filePath, ...args)),
    statSync: (filePath, ...args) => adjust(filePath, fs.statSync(filePath, ...args)),
    readdirSync: fs.readdirSync.bind(fs),
    realpathSync: fs.realpathSync.bind(fs),
  };
  const env = {
    APP_ENV_FILE: paths.appEnvFile,
    BACKUP_ENV_FILE: paths.backupEnvFile,
    APP_RELEASE_ROOT: paths.current,
    APP_RELEASES_ROOT: paths.releases,
    STATE_DIR: paths.state,
    DB_FILE: paths.database,
    BACKUP_DIR: paths.backups,
  };
  const check = (overrides = {}) => runDeploymentFilesystemCheck({
    env, fsImpl, platform: 'linux', isRoot: true, rootUid, rootGid, accounts, ...overrides,
  });
  return { root, paths, backupFile, accounts, env, fsImpl, check, rootUid, rootGid };
}

function cleanup(fixture) { fs.rmSync(fixture.root, { recursive: true, force: true }); }

test('deployment filesystem check resolves non-login service accounts and rejects unrelated data-group members', () => {
  const files = {
    '/etc/passwd': [
      'fabrika-lite:x:990:990:Fabrika application:/nonexistent:/usr/sbin/nologin',
      'fabrika-lite-backup:x:991:991:Fabrika backup:/nonexistent:/usr/sbin/nologin',
    ].join('\n'),
    '/etc/group': [
      'fabrika-lite-data:x:990:fabrika-lite-backup',
      'fabrika-lite-backup:x:991:',
    ].join('\n'),
  };
  const identities = resolveSystemIdentities({ fsImpl: { readFileSync: file => files[file] } });
  assert.deepEqual(identities, {
    appUid: 990, dataGid: 990, backupUid: 991, backupGid: 991,
    appHome: '/nonexistent', appShell: '/usr/sbin/nologin',
    backupHome: '/nonexistent', backupShell: '/usr/sbin/nologin',
    dataMembers: ['fabrika-lite-backup'], appSupplementaryGroups: [], backupSupplementaryGroups: ['fabrika-lite-data'],
  });
  assert.doesNotThrow(() => assertIdentitySeparation(identities));
  assert.throws(() => assertIdentitySeparation({ ...identities, dataMembers: ['fabrika-lite-backup', 'operator'] }),
    /must contain only/);
  assert.throws(() => assertIdentitySeparation({ ...identities, backupSupplementaryGroups: ['fabrika-lite-data', 'sudo'] }),
    /only its private group/);
  assert.throws(() => assertIdentitySeparation({ ...identities, backupShell: '/bin/bash' }), /non-interactive shell/);
});

test('deployment filesystem check accepts protected env files, immutable release, SQLite modes and backup ownership without exposing values', () => {
  const fixture = makeFixture();
  try {
    const result = fixture.check();
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.errors.length, 0);
    assert.equal(result.checks.length, 4);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('DO_NOT_PRINT_TEST_SECRET'), false);
    assert.equal(serialized.includes('DO_NOT_PRINT_BACKUP_KEY'), false);
    assert.equal(serialized.includes(fixture.root), false);
  } finally { cleanup(fixture); }
});

test('deployment filesystem check accepts an uncreated initial database but rejects unsafe modes, symlinks and mutable release files', () => {
  const fresh = makeFixture({ includeDatabase: false });
  try {
    const result = fresh.check();
    assert.equal(result.ok, true, JSON.stringify(result.errors));
  } finally { cleanup(fresh); }

  const straySidecar = makeFixture({ includeDatabase: false });
  try {
    fs.writeFileSync(`${straySidecar.paths.database}-wal`, 'orphaned WAL');
    fs.chmodSync(`${straySidecar.paths.database}-wal`, 0o640);
    const result = straySidecar.check();
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /SQLite WAL\/SHM sidecar exists without its main database file/);
  } finally { cleanup(straySidecar); }

  const weakDatabase = makeFixture();
  try {
    fs.chmodSync(weakDatabase.paths.database, 0o666);
    const result = weakDatabase.check();
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /SQLite state ownership.*unexpected permission mode/);
  } finally { cleanup(weakDatabase); }

  const symlinkDatabase = makeFixture({ includeDatabase: false });
  try {
    const target = path.join(symlinkDatabase.root, 'outside.sqlite');
    fs.writeFileSync(target, 'not a database');
    fs.symlinkSync(target, symlinkDatabase.paths.database);
    const result = symlinkDatabase.check();
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /SQLite state ownership.*symbolic link/);
  } finally { cleanup(symlinkDatabase); }

  const mutableRelease = makeFixture();
  try {
    fs.chmodSync(path.join(mutableRelease.paths.release, 'public', 'app.js'), 0o666);
    const result = mutableRelease.check();
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /application release contains a non-root-owned or writable entry/);
  } finally { cleanup(mutableRelease); }
});

test('deployment filesystem check rejects mutable secret-file parents, public backup permissions, external release targets and non-root execution', () => {
  const mutableEnvParent = makeFixture();
  try {
    fs.chmodSync(path.dirname(mutableEnvParent.paths.appEnvFile), 0o777);
    const result = mutableEnvParent.check();
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /protected app and backup environment files: path is writable/);
  } finally { cleanup(mutableEnvParent); }

  const exposedBackup = makeFixture();
  try {
    fs.chmodSync(exposedBackup.paths.backups, 0o755);
    const result = exposedBackup.check();
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /backup directory and artifacts.*unexpected permission mode/);
  } finally { cleanup(exposedBackup); }

  const externalRelease = makeFixture();
  try {
    fs.unlinkSync(externalRelease.paths.current);
    const outside = path.join(externalRelease.root, 'outside-release');
    fs.mkdirSync(outside);
    fs.chmodSync(outside, 0o755);
    fs.symlinkSync(outside, externalRelease.paths.current);
    const result = externalRelease.check();
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /active release target must be inside/);
  } finally { cleanup(externalRelease); }

  const nonRoot = makeFixture();
  try {
    const result = nonRoot.check({ isRoot: false });
    assert.equal(result.ok, false);
    assert.deepEqual(result.errors, ['run this check as root so file ownership and secret-file protection can be verified']);
    assert.equal(result.checks.length, 0);
  } finally { cleanup(nonRoot); }
});
