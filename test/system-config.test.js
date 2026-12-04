'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const net = require('node:net');

const root = path.resolve(__dirname, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabrika-prod-config-'));
const sessionSecret = 'production-test-session-secret-0123456789';

function loadServer(mfaKey, databaseUrl = '', overrides = {}) {
  const dbFile = path.join(tempDir, `${crypto.randomUUID()}.sqlite`);
  const env = { ...process.env, NODE_ENV: 'production', SESSION_SECRET: sessionSecret, DB_FILE: dbFile, DATABASE_URL: databaseUrl };
  if (mfaKey === undefined) env.MFA_ENCRYPTION_KEY = '';
  else env.MFA_ENCRYPTION_KEY = mfaKey;
  Object.assign(env, overrides);
  return spawnSync(process.execPath, ['-e', `const {db}=require(${JSON.stringify(root + '/server.js')}); console.log('users='+db.prepare('SELECT COUNT(*) AS n FROM users').get().n); db.close();`], {
    cwd: root, env, encoding: 'utf8', timeout: 15_000,
  });
}

test('production startup rejects missing or malformed MFA encryption key and accepts a valid key without demo seed', () => {
  try {
    const missingDbFile = path.join(tempDir, 'missing-mfa-key.sqlite');
    const missing = loadServer(undefined, '', { DB_FILE: missingDbFile });
    assert.notEqual(missing.status, 0);
    assert.match(`${missing.stdout}\n${missing.stderr}`, /MFA_ENCRYPTION_KEY/);
    assert.equal(fs.existsSync(missingDbFile), false, 'missing production MFA configuration fails before creating a database');

    const malformedDbFile = path.join(tempDir, 'malformed-mfa-key.sqlite');
    const malformed = loadServer('not-a-valid-32-byte-key', '', { DB_FILE: malformedDbFile });
    assert.notEqual(malformed.status, 0);
    assert.match(`${malformed.stdout}\n${malformed.stderr}`, /MFA_ENCRYPTION_KEY/);
    assert.equal(fs.existsSync(malformedDbFile), false, 'malformed production MFA configuration fails before creating a database');

    const validKey = crypto.randomBytes(32).toString('base64');
    const placeholderSession = loadServer(validKey, '', { SESSION_SECRET: 'REPLACE_WITH_AT_LEAST_32_RANDOM_CHARACTERS' });
    assert.notEqual(placeholderSession.status, 0);
    assert.match(`${placeholderSession.stdout}\n${placeholderSession.stderr}`, /SESSION_SECRET/,
      'a long but public template session key cannot start production');
    const placeholderMfa = loadServer('REPLACE_WITH_DISTINCT_32_BYTE_BASE64_SECRET');
    assert.notEqual(placeholderMfa.status, 0);
    assert.match(`${placeholderMfa.stdout}\n${placeholderMfa.stderr}`, /MFA_ENCRYPTION_KEY/,
      'a template value that happens to base64-decode to 32 bytes is still rejected');
    const placeholderMetrics = loadServer(validKey, '', { METRICS_BEARER_TOKEN: 'REPLACE_WITH_DISTINCT_32_PLUS_CHARACTER_SECRET' });
    assert.notEqual(placeholderMetrics.status, 0);
    assert.match(`${placeholderMetrics.stdout}\n${placeholderMetrics.stderr}`, /METRICS_BEARER_TOKEN/);

    const publicBindDbFile = path.join(tempDir, 'public-bind.sqlite');
    const publicBind = loadServer(validKey, '', { HOST: '0.0.0.0', DB_FILE: publicBindDbFile });
    assert.notEqual(publicBind.status, 0);
    assert.match(`${publicBind.stdout}\n${publicBind.stderr}`, /HOST must remain loopback/);
    assert.equal(fs.existsSync(publicBindDbFile), false, 'production rejects a public bind before creating mutable state');

    const reusedBytes = crypto.randomBytes(32);
    const reusedKeyDbFile = path.join(tempDir, 'reused-keys.sqlite');
    const reusedKey = loadServer(reusedBytes.toString('base64'), '', {
      SESSION_SECRET: reusedBytes.toString('hex'), DB_FILE: reusedKeyDbFile,
    });
    assert.notEqual(reusedKey.status, 0);
    assert.match(`${reusedKey.stdout}\n${reusedKey.stderr}`, /SESSION_SECRET and MFA_ENCRYPTION_KEY must be different/);
    assert.equal(fs.existsSync(reusedKeyDbFile), false, 'production rejects reused session/MFA key material before database creation');

    const reusedMetrics = loadServer(validKey, '', { METRICS_BEARER_TOKEN: validKey });
    assert.notEqual(reusedMetrics.status, 0);
    assert.match(`${reusedMetrics.stdout}\n${reusedMetrics.stderr}`, /METRICS_BEARER_TOKEN must differ/);

    const missingDbPath = loadServer(validKey, '', { DB_FILE: '' });
    assert.notEqual(missingDbPath.status, 0);
    assert.match(`${missingDbPath.stdout}\n${missingDbPath.stderr}`, /Production requires DB_FILE/);

    const releaseDbFile = path.join(root, 'data', 'must-not-be-created.sqlite');
    const releaseDbPath = loadServer(validKey, '', { DB_FILE: releaseDbFile });
    assert.notEqual(releaseDbPath.status, 0);
    assert.match(`${releaseDbPath.stdout}\n${releaseDbPath.stderr}`, /DB_FILE must be outside/);
    assert.equal(fs.existsSync(releaseDbFile), false, 'production refuses to create mutable state inside the release');

    const unsupportedPostgres = loadServer(validKey, 'postgresql://db.example.test/fabrika');
    assert.notEqual(unsupportedPostgres.status, 0);
    assert.match(`${unsupportedPostgres.stdout}\n${unsupportedPostgres.stderr}`, /DATABASE_URL is not supported/,
      'the SQLite runtime refuses a PostgreSQL URL instead of silently ignoring it');

    const valid = loadServer(validKey);
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /users=0/, 'production startup still avoids demo accounts');
  } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
});

test('production server defaults to a loopback bind and serves readiness', async () => {
  const startupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabrika-prod-listen-'));
  const portProbe = net.createServer();
  const port = await new Promise((resolve, reject) => {
    portProbe.once('error', reject);
    portProbe.listen(0, '127.0.0.1', () => {
      const selectedPort = portProbe.address().port;
      portProbe.close(error => error ? reject(error) : resolve(selectedPort));
    });
  });
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    SESSION_SECRET: sessionSecret,
    MFA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    DB_FILE: path.join(startupDir, 'production.sqlite'),
    PORT: String(port),
  };
  delete env.HOST;
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let stderr = '';
  try {
    await new Promise((resolve, reject) => {
      const expected = `listening on 127.0.0.1:${port}`;
      const timer = setTimeout(() => reject(new Error(`server startup timed out; stdout=${output}; stderr=${stderr}`)), 10_000);
      child.stdout.on('data', chunk => {
        output += chunk.toString();
        if (output.includes(expected)) { clearTimeout(timer); resolve(); }
      });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => {
        if (!output.includes(expected)) {
          clearTimeout(timer);
          reject(new Error(`production server exited before listening (code ${code}); stdout=${output}; stderr=${stderr}`));
        }
      });
    });
    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.deepEqual({ ready: health.ready, mode: health.mode, database: health.database },
      { ready: true, mode: 'production', database: 'sqlite' });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5_000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    fs.rmSync(startupDir, { recursive: true, force: true });
  }
});
