'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { readMigrations, runMigrations } = require('../scripts/migrate-postgres');
const { PostgresSessionStore, PostgresRateLimitStore } = require('../lib/postgres-shared-auth-store');

const URL_ENV = 'FABRIKA_TEST_POSTGRES_URL';
const ACK_ENV = 'FABRIKA_TEST_POSTGRES_DISPOSABLE';
const ACK_VALUE = 'YES_I_AM_USING_A_DISPOSABLE_DATABASE';

function assertDisposableDatabaseConfig(env) {
  const connectionString = String(env[URL_ENV] || '').trim();
  if (!connectionString) throw new Error(`${URL_ENV} must point to a dedicated disposable test database.`);
  let parsed;
  try { parsed = new URL(connectionString); }
  catch (_) { throw new Error(`${URL_ENV} must be a valid PostgreSQL connection URI.`); }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname || !parsed.pathname || parsed.pathname === '/') {
    throw new Error(`${URL_ENV} must be a PostgreSQL URI with an explicit database name.`);
  }
  let databaseName;
  try { databaseName = decodeURIComponent(parsed.pathname.slice(1)); }
  catch (_) { throw new Error(`${URL_ENV} database name is malformed.`); }
  if (!/(?:^|[-_])(test|testing|scratch|sandbox|ci)(?:$|[-_])/i.test(databaseName)) {
    throw new Error(`${URL_ENV} database name must clearly identify a disposable test or scratch database.`);
  }
  if (env[ACK_ENV] !== ACK_VALUE) {
    throw new Error(`${ACK_ENV} must equal ${ACK_VALUE} before the harness creates and drops a temporary schema.`);
  }
  return connectionString;
}

function createScopedPool(rawPool, schema) {
  if (!/^fabrika_it_[a-f0-9]{16}$/.test(schema)) throw new Error('Unsafe internal test schema name.');
  const quotedSchema = `"${schema}"`;
  return {
    async connect() {
      const client = await rawPool.connect();
      try { await client.query(`SET search_path TO ${quotedSchema}`); }
      catch (error) { client.release(); throw error; }
      return client;
    },
    async query(sql, params = []) {
      const client = await this.connect();
      try { return await client.query(sql, params); }
      finally { client.release(); }
    },
    end() { return rawPool.end(); },
  };
}

function callbackCall(invoke) {
  return new Promise((resolve, reject) => invoke((error, result) => error ? reject(error) : resolve(result)));
}

test('live PostgreSQL harness requires explicit disposable-database acknowledgement', () => {
  assert.throws(() => assertDisposableDatabaseConfig({}), /dedicated disposable test database/);
  assert.throws(() => assertDisposableDatabaseConfig({
    [URL_ENV]: 'postgresql://test.invalid/fabrika_test',
  }), new RegExp(ACK_ENV));
  assert.throws(() => assertDisposableDatabaseConfig({
    [URL_ENV]: 'https://test.invalid/fabrika_test', [ACK_ENV]: ACK_VALUE,
  }), /PostgreSQL URI/);
  assert.throws(() => assertDisposableDatabaseConfig({
    [URL_ENV]: 'postgresql://test.invalid/', [ACK_ENV]: ACK_VALUE,
  }), /explicit database name/);
  assert.throws(() => assertDisposableDatabaseConfig({
    [URL_ENV]: 'postgresql://test.invalid/fabrika_prod', [ACK_ENV]: ACK_VALUE,
  }), /database name must clearly identify a disposable/);
  assert.equal(assertDisposableDatabaseConfig({
    [URL_ENV]: 'postgresql://test.invalid/fabrika_scratch', [ACK_ENV]: ACK_VALUE,
  }), 'postgresql://test.invalid/fabrika_scratch');
});

test('real PostgreSQL migrations, shared sessions and concurrent rate limits work in an isolated scratch schema', {
  skip: !String(process.env[URL_ENV] || '').trim(),
}, async t => {
  const connectionString = assertDisposableDatabaseConfig(process.env);
  const adminPool = new Pool({ connectionString, max: 2, application_name: 'fabrika-lite-test-admin', connectionTimeoutMillis: 10_000 });
  const schema = `fabrika_it_${crypto.randomBytes(8).toString('hex')}`;
  let schemaCreated = false;
  let rawPool;
  let scopedPool;
  t.after(async () => {
    let cleanupFailed = false;
    try { await scopedPool?.end(); }
    catch (_) { cleanupFailed = true; }
    if (schemaCreated) {
      try { await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      catch (_) { cleanupFailed = true; }
    }
    try { await adminPool.end(); }
    catch (_) { cleanupFailed = true; }
    if (cleanupFailed) throw new Error('Live PostgreSQL integration could not clean up its disposable test schema or pool.');
  });

  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  schemaCreated = true;
  rawPool = new Pool({ connectionString, max: 8, application_name: 'fabrika-lite-test-schema', connectionTimeoutMillis: 10_000 });
  scopedPool = createScopedPool(rawPool, schema);

  const expectedVersions = readMigrations().map(migration => migration.version);
  const firstRun = await runMigrations(scopedPool);
  assert.deepEqual(firstRun.applied, expectedVersions);
  assert.deepEqual(firstRun.skipped, []);
  const secondRun = await runMigrations(scopedPool);
  assert.deepEqual(secondRun.applied, []);
  assert.deepEqual(secondRun.skipped, expectedVersions);

  const schemaTables = await scopedPool.query(`SELECT COUNT(*)::integer AS count
    FROM information_schema.tables WHERE table_schema=current_schema() AND table_type='BASE TABLE'`);
  assert.equal(Number(schemaTables.rows[0].count), 25, '24 application tables plus the migration ledger exist in the isolated schema');

  const sessions = new PostgresSessionStore(scopedPool);
  const session = { userId: 'live-test-user', siteId: 'live-test-site', cookie: { maxAge: 60_000 } };
  await callbackCall(callback => sessions.set('live-test-session', session, callback));
  assert.deepEqual(await callbackCall(callback => sessions.get('live-test-session', callback)), session);
  assert.equal(await callbackCall(callback => sessions.length(callback)), 1);
  await callbackCall(callback => sessions.destroy('live-test-session', callback));
  assert.equal(await callbackCall(callback => sessions.get('live-test-session', callback)), null);

  const limits = new PostgresRateLimitStore(scopedPool);
  const now = 2_000_000_000_000;
  const attempts = await Promise.all(Array.from({ length: 24 }, () => limits.consume('parallel-test-key', 5, 60_000, now)));
  assert.equal(attempts.filter(item => item.allowed).length, 5,
    'atomic UPSERT rate limiting must admit exactly the configured maximum under concurrent writes');
  assert.equal(attempts.filter(item => !item.allowed).length, 19);
  assert.ok(attempts.filter(item => !item.allowed).every(item => item.retryAfter > 0));
  await limits.reset('parallel-test-key');
});

module.exports = { assertDisposableDatabaseConfig, createScopedPool };
