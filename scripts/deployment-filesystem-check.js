'use strict';

const fs = require('node:fs');
const path = require('node:path');

const BACKUP_NAME_RE = /^fabrika-full-\d{8}T\d{6}Z-[a-f0-9]{12}\.flb$/;
const DEFAULT_PATHS = Object.freeze({
  appEnvFile: '/etc/fabrika-lite/app.env',
  backupEnvFile: '/etc/fabrika-lite/backup.env',
  appCurrent: '/opt/fabrika-lite/current',
  appReleases: '/opt/fabrika-lite/releases',
  stateDir: '/var/lib/fabrika-lite',
});
const DEFAULT_IDENTITIES = Object.freeze({
  appUser: 'fabrika-lite',
  dataGroup: 'fabrika-lite-data',
  backupUser: 'fabrika-lite-backup',
  backupGroup: 'fabrika-lite-backup',
});

function isWithin(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function lstatPath(filePath, fsImpl = fs, { allowMissingLeaf = false } = {}) {
  const absolute = path.resolve(filePath);
  if (!path.isAbsolute(absolute)) throw new Error('path must be absolute');
  const root = path.parse(absolute).root;
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  let stats = fsImpl.lstatSync(root);
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    try { stats = fsImpl.lstatSync(current); }
    catch (error) {
      if (allowMissingLeaf && index === parts.length - 1 && error.code === 'ENOENT') return null;
      throw new Error('path is missing or cannot be inspected');
    }
    if (stats.isSymbolicLink()) throw new Error('symbolic link in protected path');
    if (index < parts.length - 1 && !stats.isDirectory()) throw new Error('non-directory path component');
  }
  return stats;
}

function namedRecord(fileContent, name, label) {
  const matches = String(fileContent || '').split(/\r?\n/)
    .filter(line => line && !line.startsWith('#'))
    .map(line => line.split(':'))
    .filter(fields => fields[0] === name);
  if (matches.length !== 1) throw new Error(`${label} is missing or ambiguous.`);
  return matches[0];
}

function parseNamedId(fileContent, name, fieldIndex, label) {
  const fields = namedRecord(fileContent, name, label);
  const value = Number(fields[fieldIndex]);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} has an invalid numeric id.`);
  return value;
}

function resolveSystemIdentities({ fsImpl = fs, names = DEFAULT_IDENTITIES } = {}) {
  let passwd;
  let groups;
  try {
    passwd = fsImpl.readFileSync('/etc/passwd', 'utf8');
    groups = fsImpl.readFileSync('/etc/group', 'utf8');
  } catch (_) {
    throw new Error('local service-account records could not be read');
  }
  const appAccount = namedRecord(passwd, names.appUser, 'application account');
  const backupAccount = namedRecord(passwd, names.backupUser, 'backup account');
  const dataGroup = namedRecord(groups, names.dataGroup, 'application data group');
  const backupGroup = namedRecord(groups, names.backupGroup, 'backup group');
  const groupRecords = String(groups).split(/\r?\n/).filter(Boolean).map(line => line.split(':'));
  const dataMembers = dataGroup[3] ? dataGroup[3].split(',').filter(Boolean) : [];
  const appSupplementaryGroups = groupRecords
    .filter(fields => (fields[3] || '').split(',').filter(Boolean).includes(names.appUser))
    .map(fields => fields[0]);
  const backupSupplementaryGroups = groupRecords
    .filter(fields => (fields[3] || '').split(',').filter(Boolean).includes(names.backupUser))
    .map(fields => fields[0]);
  return {
    appUid: parseNamedId(passwd, names.appUser, 2, 'application account'),
    dataGid: parseNamedId(groups, names.dataGroup, 2, 'application data group'),
    backupUid: parseNamedId(passwd, names.backupUser, 2, 'backup account'),
    backupGid: parseNamedId(groups, names.backupGroup, 2, 'backup group'),
    appHome: appAccount[5],
    appShell: appAccount[6],
    backupHome: backupAccount[5],
    backupShell: backupAccount[6],
    dataMembers,
    appSupplementaryGroups,
    backupSupplementaryGroups,
  };
}

function assertIdentitySeparation(accounts, rootUid = 0, rootGid = 0, names = DEFAULT_IDENTITIES) {
  if (accounts.appUid === rootUid || accounts.backupUid === rootUid
      || accounts.appUid === accounts.backupUid) {
    throw new Error('application and backup service accounts must be distinct non-root users');
  }
  if (accounts.dataGid === rootGid || accounts.backupGid === rootGid
      || accounts.dataGid === accounts.backupGid) {
    throw new Error('application data and backup groups must be distinct non-root groups');
  }
  const noLoginShells = new Set(['/usr/sbin/nologin', '/sbin/nologin']);
  if (accounts.appHome !== '/nonexistent' || accounts.backupHome !== '/nonexistent'
      || !noLoginShells.has(accounts.appShell) || !noLoginShells.has(accounts.backupShell)) {
    throw new Error('service accounts must have no home directory and a non-interactive shell');
  }
  const dataMembers = Array.isArray(accounts.dataMembers) ? accounts.dataMembers : [];
  if (!dataMembers.includes(names.backupUser)
      || dataMembers.some(name => ![names.appUser, names.backupUser].includes(name))) {
    throw new Error('application data group must contain only the application and backup service accounts');
  }
  const appGroups = Array.isArray(accounts.appSupplementaryGroups) ? accounts.appSupplementaryGroups : [];
  if (appGroups.some(name => name !== names.dataGroup)) {
    throw new Error('application account must not belong to unrelated supplementary groups');
  }
  const backupGroups = Array.isArray(accounts.backupSupplementaryGroups) ? accounts.backupSupplementaryGroups : [];
  if (!backupGroups.includes(names.dataGroup)
      || backupGroups.some(name => ![names.dataGroup, names.backupGroup].includes(name))) {
    throw new Error('backup account must have only its private group and read-only application-data group');
  }
}

function assertOwnedMode(stats, { kind, uid, gid, mode, immutable = false }) {
  if (!stats) throw new Error('required path is missing');
  if (kind === 'file' && !stats.isFile()) throw new Error('expected a regular file');
  if (kind === 'directory' && !stats.isDirectory()) throw new Error('expected a directory');
  if (stats.uid !== uid || (gid !== undefined && stats.gid !== gid)) throw new Error('unexpected owner or group');
  const actualMode = stats.mode & 0o7777;
  if (mode !== undefined && actualMode !== mode) throw new Error('unexpected permission mode');
  if (immutable && (stats.mode & 0o7022) !== 0) throw new Error('path is writable by a non-root identity or has special privilege bits');
}

function assertReleaseTree(releaseRoot, { fsImpl = fs, rootUid = 0, rootGid = 0, maxEntries = 200_000 } = {}) {
  const root = path.resolve(releaseRoot);
  const pending = [root];
  let visited = 0;
  while (pending.length) {
    const directory = pending.pop();
    let entries;
    try { entries = fsImpl.readdirSync(directory, { withFileTypes: true }); }
    catch (_) { throw new Error('application release contents could not be inspected'); }
    for (const entry of entries) {
      visited += 1;
      if (visited > maxEntries) throw new Error('application release contains too many entries to validate safely');
      const target = path.join(directory, entry.name);
      let stats;
      try { stats = fsImpl.lstatSync(target); }
      catch (_) { throw new Error('application release changed while it was being inspected'); }
      const isSymlink = stats.isSymbolicLink();
      if (stats.uid !== rootUid || stats.gid !== rootGid || (!isSymlink && (stats.mode & 0o7022) !== 0)) {
        throw new Error('application release contains a non-root-owned or writable entry');
      }
      if (isSymlink) {
        let resolved;
        let targetStats;
        try {
          resolved = fsImpl.realpathSync(target);
          targetStats = fsImpl.statSync(resolved);
        } catch (_) { throw new Error('application release contains a broken symbolic link'); }
        if (!isWithin(root, resolved) || resolved === root
            || (!targetStats.isFile() && !targetStats.isDirectory())
            || targetStats.uid !== rootUid || targetStats.gid !== rootGid || (targetStats.mode & 0o7022) !== 0) {
          throw new Error('application release contains an external or writable symbolic-link target');
        }
        continue;
      }
      if (stats.isDirectory()) pending.push(target);
      else if (!stats.isFile()) throw new Error('application release contains an unsupported filesystem entry');
    }
  }
}

function inspectEnvironmentFile(filePath, { fsImpl, rootUid, rootGid }) {
  const parentStats = lstatPath(path.dirname(path.resolve(filePath)), fsImpl);
  assertOwnedMode(parentStats, { kind: 'directory', uid: rootUid, gid: rootGid, immutable: true });
  const stats = lstatPath(filePath, fsImpl);
  assertOwnedMode(stats, { kind: 'file', uid: rootUid, gid: rootGid, mode: 0o600 });
}

function inspectRelease({ currentPath, releasesPath, fsImpl, rootUid, rootGid }) {
  const parent = path.dirname(path.resolve(currentPath));
  const parentStats = lstatPath(parent, fsImpl);
  assertOwnedMode(parentStats, { kind: 'directory', uid: rootUid, gid: rootGid, immutable: true });

  const releasesStats = lstatPath(releasesPath, fsImpl);
  assertOwnedMode(releasesStats, { kind: 'directory', uid: rootUid, gid: rootGid, immutable: true });

  let linkStats;
  try { linkStats = fsImpl.lstatSync(currentPath); }
  catch (_) { throw new Error('active release link is missing'); }
  if (!linkStats.isSymbolicLink() || linkStats.uid !== rootUid || linkStats.gid !== rootGid) {
    throw new Error('active release must be a root-owned symlink to an immutable release directory');
  }

  let releaseReal;
  let releasesReal;
  let releaseStats;
  try {
    releaseReal = fsImpl.realpathSync(currentPath);
    releasesReal = fsImpl.realpathSync(releasesPath);
    releaseStats = fsImpl.statSync(releaseReal);
  } catch (_) { throw new Error('active release target could not be resolved'); }
  if (releaseReal === releasesReal || !isWithin(releasesReal, releaseReal)) {
    throw new Error('active release target must be inside the configured releases directory');
  }
  assertOwnedMode(releaseStats, { kind: 'directory', uid: rootUid, gid: rootGid, immutable: true });
  assertReleaseTree(releaseReal, { fsImpl, rootUid, rootGid });
}

function inspectDatabase({ databasePath, stateDir, fsImpl, accounts, rootUid, rootGid }) {
  const absoluteDatabase = path.resolve(databasePath);
  const absoluteState = path.resolve(stateDir);
  if (path.dirname(absoluteDatabase) !== absoluteState) {
    throw new Error('DB_FILE must be directly inside the configured persistent state directory');
  }
  const stateParentStats = lstatPath(path.dirname(absoluteState), fsImpl);
  assertOwnedMode(stateParentStats, { kind: 'directory', uid: rootUid, gid: rootGid, immutable: true });
  const directoryStats = lstatPath(absoluteState, fsImpl);
  assertOwnedMode(directoryStats, { kind: 'directory', uid: accounts.appUid, gid: accounts.dataGid, mode: 0o750 });

  const fileStats = lstatPath(absoluteDatabase, fsImpl, { allowMissingLeaf: true });
  if (fileStats) assertOwnedMode(fileStats, { kind: 'file', uid: accounts.appUid, gid: accounts.dataGid, mode: 0o640 });
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = lstatPath(`${absoluteDatabase}${suffix}`, fsImpl, { allowMissingLeaf: true });
    if (sidecar && !fileStats) throw new Error('SQLite WAL/SHM sidecar exists without its main database file');
    if (sidecar) assertOwnedMode(sidecar, { kind: 'file', uid: accounts.appUid, gid: accounts.dataGid, mode: 0o640 });
  }
}

function inspectBackups({ backupDir, fsImpl, accounts, rootUid, rootGid }) {
  const parentStats = lstatPath(path.dirname(path.resolve(backupDir)), fsImpl);
  assertOwnedMode(parentStats, { kind: 'directory', uid: rootUid, gid: rootGid, immutable: true });
  const directoryStats = lstatPath(backupDir, fsImpl);
  assertOwnedMode(directoryStats, { kind: 'directory', uid: accounts.backupUid, gid: accounts.backupGid, mode: 0o700 });
  let entries;
  try { entries = fsImpl.readdirSync(backupDir, { withFileTypes: true }); }
  catch (_) { throw new Error('encrypted backup directory could not be listed'); }
  for (const entry of entries) {
    if (!BACKUP_NAME_RE.test(entry.name) || !entry.isFile()) {
      throw new Error('backup directory contains an unexpected, non-regular or temporary entry');
    }
    const stats = lstatPath(path.join(backupDir, entry.name), fsImpl);
    assertOwnedMode(stats, { kind: 'file', uid: accounts.backupUid, gid: accounts.backupGid, mode: 0o600 });
  }
}

function runDeploymentFilesystemCheck({
  env = process.env,
  fsImpl = fs,
  platform = process.platform,
  isRoot = typeof process.geteuid === 'function' && process.geteuid() === 0,
  rootUid = 0,
  rootGid = 0,
  accounts: suppliedAccounts,
} = {}) {
  const errors = [];
  const checks = [];
  if (platform !== 'linux') errors.push('host filesystem checks are supported only on Linux');
  if (!isRoot) errors.push('run this check as root so file ownership and secret-file protection can be verified');
  if (errors.length) return { ok: false, checks, errors };

  let accounts;
  try {
    accounts = suppliedAccounts || resolveSystemIdentities({ fsImpl });
    assertIdentitySeparation(accounts, rootUid, rootGid);
  } catch (error) {
    errors.push(error.message || 'service-account identity validation failed');
    return { ok: false, checks, errors };
  }

  const paths = {
    appEnvFile: String(env.APP_ENV_FILE || DEFAULT_PATHS.appEnvFile),
    backupEnvFile: String(env.BACKUP_ENV_FILE || DEFAULT_PATHS.backupEnvFile),
    current: String(env.APP_RELEASE_ROOT || DEFAULT_PATHS.appCurrent),
    releases: String(env.APP_RELEASES_ROOT || DEFAULT_PATHS.appReleases),
    database: String(env.DB_FILE || ''),
    state: String(env.STATE_DIR || (env.DB_FILE ? path.dirname(env.DB_FILE) : '')),
    backups: String(env.BACKUP_DIR || ''),
  };

  const runCheck = (label, check) => {
    try { check(); checks.push(label); }
    catch (error) { errors.push(`${label}: ${error.message}`); }
  };

  runCheck('protected app and backup environment files', () => {
    if (!path.isAbsolute(paths.appEnvFile) || !path.isAbsolute(paths.backupEnvFile)) {
      throw new Error('environment-file paths must be absolute');
    }
    inspectEnvironmentFile(paths.appEnvFile, { fsImpl, rootUid, rootGid });
    inspectEnvironmentFile(paths.backupEnvFile, { fsImpl, rootUid, rootGid });
  });
  runCheck('root-owned immutable application release', () => {
    if (!path.isAbsolute(paths.current) || !path.isAbsolute(paths.releases)) throw new Error('release paths must be absolute');
    inspectRelease({ currentPath: paths.current, releasesPath: paths.releases, fsImpl, rootUid, rootGid });
  });
  runCheck('SQLite state ownership and app/backup access modes', () => {
    if (!paths.database || !path.isAbsolute(paths.database) || !paths.state || !path.isAbsolute(paths.state)) {
      throw new Error('DB_FILE and state directory must be configured as absolute paths');
    }
    if (!path.isAbsolute(paths.releases) || isWithin(paths.releases, paths.database)) {
      throw new Error('DB_FILE must remain outside the immutable release tree');
    }
    inspectDatabase({ databasePath: paths.database, stateDir: paths.state, fsImpl, accounts, rootUid, rootGid });
  });
  runCheck('encrypted backup directory and artifacts are private and backup-owned', () => {
    if (!paths.backups || !path.isAbsolute(paths.backups)) throw new Error('BACKUP_DIR must be configured as an absolute path');
    if (isWithin(paths.releases, paths.backups) || isWithin(paths.state, paths.backups) || isWithin(paths.backups, paths.state)) {
      throw new Error('BACKUP_DIR must be outside the release and separate from the live database directory');
    }
    inspectBackups({ backupDir: paths.backups, fsImpl, accounts, rootUid, rootGid });
  });

  return { ok: errors.length === 0, checks, errors };
}

if (require.main === module) {
  const result = runDeploymentFilesystemCheck();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

module.exports = {
  DEFAULT_PATHS,
  DEFAULT_IDENTITIES,
  isWithin,
  lstatPath,
  parseNamedId,
  resolveSystemIdentities,
  assertIdentitySeparation,
  assertOwnedMode,
  assertReleaseTree,
  runDeploymentFilesystemCheck,
};
