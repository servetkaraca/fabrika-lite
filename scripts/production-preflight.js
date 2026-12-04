'use strict';

const path = require('node:path');
const { parseBackupKey } = require('../lib/encrypted-backup');

const PLACEHOLDER_RE = /^(?:REPLACE_|CHANGE_ME(?:_|$)|CHANGEME\b|YOUR_|PLACEHOLDER(?:_|$))/i;
const RESERVED_HOSTS = new Set(['example.com','example.net','example.org','example.test','localhost','127.0.0.1','0.0.0.0','::1']);

function isPlaceholder(value) { return PLACEHOLDER_RE.test(String(value || '').trim()); }
function isWithin(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
function validMfaKey(value) {
  const configured = String(value || '').trim();
  if (!configured || isPlaceholder(configured)) throw new Error('MFA_ENCRYPTION_KEY is missing or a template placeholder.');
  const key = /^[a-f0-9]{64}$/i.test(configured) ? Buffer.from(configured, 'hex') : Buffer.from(configured, 'base64');
  if (key.length !== 32) throw new Error('MFA_ENCRYPTION_KEY must decode to exactly 32 bytes.');
  return key;
}
function sessionSecretKeyBytes(value) {
  const secret = String(value || '').trim();
  if (/^[a-f0-9]{64}$/i.test(secret)) return Buffer.from(secret, 'hex');
  const decoded = Buffer.from(secret, 'base64');
  if (decoded.length === 32 && decoded.toString('base64').replace(/=+$/,'') === secret.replace(/=+$/,'')) return decoded;
  return null;
}
function isReservedHost(hostname) {
  const name = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return RESERVED_HOSTS.has(name)
    || ['.example.com','.example.net','.example.org','.example.test','.test','.invalid','.localhost','.local']
      .some(suffix => name.endsWith(suffix));
}
function validateSenderAddress(value) {
  const raw = String(value || '').trim();
  const match = /^(?:[^<>]*<([^<>]+)>|([^<>\s]+))$/.exec(raw);
  const address = (match?.[1] || match?.[2] || '').trim();
  if (!/^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$/i.test(address)) {
    throw new Error('RESEND_FROM_EMAIL must contain one valid sender address.');
  }
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  if (isReservedHost(domain)) throw new Error('RESEND_FROM_EMAIL cannot use an example, test or local domain.');
}
function validatePublicUrl(value) {
  let url;
  try { url = new URL(String(value || '').trim()); }
  catch (_) { throw new Error('PUBLIC_APP_URL must be a valid HTTPS origin.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || url.pathname !== '/' || isReservedHost(url.hostname)) {
    throw new Error('PUBLIC_APP_URL must be a public HTTPS origin without credentials, path, query or fragment.');
  }
}
function validateProductionEnvironment(env = process.env, appRoot = path.resolve(__dirname, '..')) {
  const errors = [];
  const checks = [];
  const production = String(env.NODE_ENV || '').trim() === 'production';
  if (!production) errors.push('NODE_ENV must be production.');

  const sessionSecret = String(env.SESSION_SECRET || '').trim();
  if (sessionSecret.length < 32 || isPlaceholder(sessionSecret)) {
    errors.push('SESSION_SECRET must be generated, non-placeholder and at least 32 characters.');
  }
  if (String(env.DATABASE_URL || '').trim()) errors.push('DATABASE_URL is unsupported by this SQLite runtime.');

  const host = String(env.HOST || '127.0.0.1').trim();
  if (!['127.0.0.1','::1'].includes(host)) errors.push('HOST must remain loopback-only behind the configured TLS proxy.');
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('PORT must be an integer between 1 and 65535.');

  let mfaKey = null, backupKey = null;
  try { mfaKey = validMfaKey(env.MFA_ENCRYPTION_KEY); }
  catch (error) { errors.push(error.message); }
  try { backupKey = parseBackupKey(String(env.BACKUP_ENCRYPTION_KEY || '').trim()); }
  catch (error) { errors.push(error.message); }
  if (mfaKey && backupKey && mfaKey.equals(backupKey)) errors.push('MFA_ENCRYPTION_KEY and BACKUP_ENCRYPTION_KEY must be different keys.');
  const sessionKey = sessionSecretKeyBytes(sessionSecret);
  if (sessionSecret && (sessionSecret === String(env.MFA_ENCRYPTION_KEY || '').trim()
      || sessionSecret === String(env.BACKUP_ENCRYPTION_KEY || '').trim()
      || (sessionKey && ((mfaKey && sessionKey.equals(mfaKey)) || (backupKey && sessionKey.equals(backupKey)))))) {
    errors.push('SESSION_SECRET must differ from both encryption keys.');
  }

  const metricsToken = String(env.METRICS_BEARER_TOKEN || '').trim();
  if (metricsToken && (metricsToken.length < 32 || isPlaceholder(metricsToken))) {
    errors.push('METRICS_BEARER_TOKEN must be generated, non-placeholder and at least 32 characters when enabled.');
  }
  const metricsKey = sessionSecretKeyBytes(metricsToken);
  if (metricsToken && (metricsToken === sessionSecret
      || (metricsKey && ((sessionKey && metricsKey.equals(sessionKey))
        || (mfaKey && metricsKey.equals(mfaKey)) || (backupKey && metricsKey.equals(backupKey)))))) {
    errors.push('METRICS_BEARER_TOKEN must differ from the session and encryption keys.');
  }

  if (sessionKey) sessionKey.fill(0);
  if (metricsKey) metricsKey.fill(0);
  if (mfaKey) mfaKey.fill(0);
  if (backupKey) backupKey.fill(0);

  const resendKey = String(env.RESEND_API_KEY || '').trim();
  if (!resendKey || isPlaceholder(resendKey)) errors.push('RESEND_API_KEY must be a configured provider credential, not a template value.');
  try { validateSenderAddress(env.RESEND_FROM_EMAIL); }
  catch (error) { errors.push(error.message); }
  try { validatePublicUrl(env.PUBLIC_APP_URL); }
  catch (error) { errors.push(error.message); }

  const retentionDays = Number(env.BACKUP_RETENTION_DAYS || 14);
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    errors.push('BACKUP_RETENTION_DAYS must be an integer from 1 to 3650.');
  }

  const dbFile = String(env.DB_FILE || '').trim();
  const backupDir = String(env.BACKUP_DIR || '').trim();
  const root = path.resolve(appRoot);
  if (!dbFile || !path.isAbsolute(dbFile)) errors.push('DB_FILE must be an absolute path on persistent local storage.');
  else if (isWithin(root, dbFile)) errors.push('DB_FILE must be outside the immutable application release directory.');
  if (!backupDir || !path.isAbsolute(backupDir)) errors.push('BACKUP_DIR must be an absolute path.');
  else if (isWithin(root, backupDir)) errors.push('BACKUP_DIR must be outside the application release directory.');
  if (dbFile && path.isAbsolute(dbFile) && backupDir && path.isAbsolute(backupDir)) {
    const dbParent = path.dirname(path.resolve(dbFile));
    const backup = path.resolve(backupDir);
    if (isWithin(dbParent, backup) || isWithin(backup, dbParent)) {
      errors.push('BACKUP_DIR must be separate from the live SQLite data directory.');
    }
  }

  if (!errors.length) {
    checks.push('production mode and non-placeholder secrets');
    checks.push('separate session, MFA, backup and optional metrics secrets');
    checks.push('loopback bind and HTTPS mail origin');
    checks.push('persistent database and separate backup paths');
  }
  return { ok: errors.length === 0, errors, checks };
}

if (require.main === module) {
  const result = validateProductionEnvironment();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

module.exports = { validateProductionEnvironment, isPlaceholder, isReservedHost };
