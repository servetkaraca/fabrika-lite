'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { validateProductionEnvironment } = require('../scripts/production-preflight');

function configuredEnvironment() {
  const mfaKey = crypto.randomBytes(32);
  const backupKey = crypto.randomBytes(32);
  return {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: '3000',
    SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
    MFA_ENCRYPTION_KEY: mfaKey.toString('base64'),
    BACKUP_ENCRYPTION_KEY: backupKey.toString('base64'),
    RESEND_API_KEY: 're_preflight_test_key_123456',
    RESEND_FROM_EMAIL: 'Fabrika Lite <noreply@fabrikalite.com>',
    PUBLIC_APP_URL: 'https://app.fabrikalite.com',
    METRICS_BEARER_TOKEN: crypto.randomBytes(32).toString('hex'),
    DB_FILE: '/var/lib/fabrika-lite/fabrika-lite.sqlite',
    BACKUP_DIR: '/var/backups/fabrika-lite',
    BACKUP_RETENTION_DAYS: '14',
  };
}

test('production preflight accepts distinct generated secrets and secure single-host paths without revealing values', () => {
  const env = configuredEnvironment();
  const result = validateProductionEnvironment(env, '/opt/fabrika-lite/current');
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.errors.length, 0);
  assert.equal(result.checks.length, 4);
  const serialized = JSON.stringify(result);
  for (const secret of [env.SESSION_SECRET, env.MFA_ENCRYPTION_KEY, env.BACKUP_ENCRYPTION_KEY, env.METRICS_BEARER_TOKEN]) {
    assert.equal(serialized.includes(secret), false, 'preflight output never prints secret values');
  }
});

test('production preflight catches weak/template keys, shared keys, public binding and unsafe paths', () => {
  const base = configuredEnvironment();
  const cases = [
    [{ SESSION_SECRET: 'REPLACE_WITH_RANDOM_SECRET' }, /SESSION_SECRET/],
    [{ MFA_ENCRYPTION_KEY: 'REPLACE_WITH_DISTINCT_32_BYTE_BASE64_SECRET' }, /MFA_ENCRYPTION_KEY/],
    [{ BACKUP_ENCRYPTION_KEY: 'REPLACE_WITH_DISTINCT_32_BYTE_BASE64_SECRET' }, /BACKUP_ENCRYPTION_KEY/],
    [{ HOST: '0.0.0.0' }, /HOST must remain loopback/],
    [{ PORT: '70000' }, /PORT must be an integer/],
    [{ DATABASE_URL: 'postgresql://db.example.test/fabrika' }, /DATABASE_URL is unsupported/],
    [{ PUBLIC_APP_URL: 'http://app.fabrikalite.com' }, /PUBLIC_APP_URL/],
    [{ PUBLIC_APP_URL: 'https://example.com./' }, /PUBLIC_APP_URL/],
    [{ RESEND_FROM_EMAIL: 'Fabrika Lite <noreply@example.test>' }, /RESEND_FROM_EMAIL/],
    [{ DB_FILE: '/opt/fabrika-lite/current/data.sqlite' }, /DB_FILE must be outside/],
    [{ BACKUP_DIR: '/var/lib/fabrika-lite/backups' }, /BACKUP_DIR must be separate/],
    [{ METRICS_BEARER_TOKEN: 'short' }, /METRICS_BEARER_TOKEN/],
  ];
  for (const [overrides, expected] of cases) {
    const result = validateProductionEnvironment({ ...base, ...overrides }, '/opt/fabrika-lite/current');
    assert.equal(result.ok, false, JSON.stringify(overrides));
    assert.match(result.errors.join('\n'), expected, JSON.stringify(overrides));
  }

  const shared = configuredEnvironment();
  shared.BACKUP_ENCRYPTION_KEY = shared.MFA_ENCRYPTION_KEY;
  assert.match(validateProductionEnvironment(shared, '/opt/fabrika-lite/current').errors.join('\n'), /must be different keys/);

  const sameBytes = crypto.randomBytes(32);
  const reusedSessionKey = configuredEnvironment();
  reusedSessionKey.SESSION_SECRET = sameBytes.toString('hex');
  reusedSessionKey.MFA_ENCRYPTION_KEY = sameBytes.toString('base64');
  const sessionResult = validateProductionEnvironment(reusedSessionKey, '/opt/fabrika-lite/current');
  assert.match(sessionResult.errors.join('\n'), /SESSION_SECRET must differ/);
  assert.equal(JSON.stringify(sessionResult).includes(reusedSessionKey.SESSION_SECRET), false);
  assert.equal(JSON.stringify(sessionResult).includes(reusedSessionKey.MFA_ENCRYPTION_KEY), false);

  const reusedMetricsKey = configuredEnvironment();
  reusedMetricsKey.METRICS_BEARER_TOKEN = reusedMetricsKey.BACKUP_ENCRYPTION_KEY;
  assert.match(validateProductionEnvironment(reusedMetricsKey, '/opt/fabrika-lite/current').errors.join('\n'),
    /METRICS_BEARER_TOKEN must differ/);
});
