'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { PGlite } = require('@electric-sql/pglite');
const { readMigrations, runMigrations } = require('../scripts/migrate-postgres');
const { PostgresSessionStore, PostgresRateLimitStore } = require('../lib/postgres-shared-auth-store');

async function makePostgresPool() {
  const database = new PGlite();
  await database.waitReady;
  const migrationSql = new Set(readMigrations().map(migration => migration.sql));
  const client = {
    async query(sql, params = []) {
      // node-postgres sends a parameter-free multi-statement migration as a simple
      // query. PGlite exposes that operation as exec(); its parameterized query API
      // intentionally accepts only one statement at a time.
      if (migrationSql.has(sql)) {
        await database.exec(sql);
        return { rows: [], rowCount: 0 };
      }
      const result = await database.query(sql, params);
      return { rows: result.rows,
        rowCount: result.command === 'SELECT' ? result.rows.length : result.affectedRows };
    },
    release() {},
  };
  return {
    connect: async () => client,
    query: (sql, params) => client.query(sql, params),
    end: () => database.close(),
  };
}

function callbackCall(invoke) {
  return new Promise((resolve, reject) => invoke((error, result) => error ? reject(error) : resolve(result)));
}

function currentSqliteColumns() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const match = source.match(/db\.exec\(`([\s\S]*?)`\);/);
  assert.ok(match, 'find the current application SQLite schema literal');
  const db = new Database(':memory:');
  try {
    db.exec(match[1]);
    for (const [table, column, declaration] of [
      ['production_sections', 'review_status', "TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending','approved'))"],
      ['production_sections', 'reviewed_by', 'TEXT REFERENCES users(id)'],
      ['production_sections', 'reviewed_at', 'TEXT'],
      ['shifts', 'active', 'INTEGER NOT NULL DEFAULT 1'],
    ]) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all();
      if (!columns.some(item => item.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
    }
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    return Object.fromEntries(tables.map(({ name }) => [name,
      db.prepare(`PRAGMA table_info(${name})`).all().map(column => column.name)]));
  } finally { db.close(); }
}

test('PostgreSQL schema matches current SQLite table/column inventory and enforces scope uniqueness', async () => {
  const pool = await makePostgresPool();
  try {
    const first = await runMigrations(pool);
    assert.deepEqual(first.applied, ['001', '002', '003', '004']);
    assert.deepEqual(first.skipped, []);
    const second = await runMigrations(pool);
    assert.deepEqual(second.applied, []);
    assert.deepEqual(second.skipped, ['001', '002', '003', '004']);

    const tableCount = await pool.query("SELECT COUNT(*)::integer AS n FROM information_schema.tables WHERE table_schema='public'");
    assert.equal(Number(tableCount.rows[0].n), 25, 'the baseline, cleanup tickets, reversible section archives, and migration ledger create all 24 app tables');
    const columns = await pool.query("SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND table_name <> 'schema_migrations' ORDER BY table_name,ordinal_position");
    const postgresColumns = {};
    for (const row of columns.rows) (postgresColumns[row.table_name] ||= []).push(row.column_name);
    const sqliteColumns = currentSqliteColumns();
    for (const tableColumns of Object.values(postgresColumns)) tableColumns.sort();
    for (const tableColumns of Object.values(sqliteColumns)) tableColumns.sort();
    assert.deepEqual(postgresColumns, sqliteColumns, 'PostgreSQL and SQLite have the same columns; physical order may differ after forward migrations');

    await pool.query("INSERT INTO organizations(id,name) VALUES('org','Org')");
    await pool.query("INSERT INTO sites(id,organization_id,name) VALUES('site','org','Main')");
    await assert.rejects(() => pool.query("INSERT INTO sites(id,organization_id,name) VALUES('site-2','org','main')"),
      /unique|duplicate/i, 'site names are case-insensitive within their organization');
    await pool.query("INSERT INTO users(id,email,name,password_hash) VALUES('user','Owner@Example.test','Owner','hash')");
    await assert.rejects(() => pool.query("INSERT INTO users(id,email,name,password_hash) VALUES('user2','owner@example.test','Duplicate','hash')"),
      /unique|duplicate/i, 'email uniqueness is case-insensitive');
    await pool.query("INSERT INTO role_assignments(id,organization_id,site_id,user_id,role,machine_id) VALUES('role','org','site','user','operator',NULL)");
    await assert.rejects(() => pool.query("INSERT INTO role_assignments(id,organization_id,site_id,user_id,role,machine_id) VALUES('role2','org','site','user','operator',NULL)"),
      /unique|duplicate/i, 'active role assignments treat NULL machine scope as one scope');
  } finally { await pool.end(); }
});

test('PostgreSQL migration checksums, shared session SQL and atomic rate-limit SQL work on a PostgreSQL engine', async () => {
  const pool = await makePostgresPool();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabrika-pg-migration-test-'));
  try {
    await runMigrations(pool);
    const original = readMigrations()[0];
    fs.writeFileSync(path.join(tempDir, original.name), `${original.sql}\n-- tampered after application\n`);
    await assert.rejects(() => runMigrations(pool, tempDir), /has changed/i,
      'an applied migration cannot be edited in place');

    const sessions = new PostgresSessionStore(pool);
    const session = { userId: 'u-pg', siteId: 's-pg', cookie: { maxAge: 60_000 } };
    await callbackCall(callback => sessions.set('sid-pg', session, callback));
    assert.deepEqual(await callbackCall(callback => sessions.get('sid-pg', callback)), session);
    await callbackCall(callback => sessions.touch('sid-pg', { ...session, cookie: { maxAge: 120_000 } }, callback));
    assert.equal(await callbackCall(callback => sessions.length(callback)), 1);
    await callbackCall(callback => sessions.destroy('sid-pg', callback));
    assert.equal(await callbackCall(callback => sessions.get('sid-pg', callback)), null);

    await callbackCall(callback => sessions.set('expired', {
      cookie: { expires: new Date(Date.now() - 1_000).toISOString() }, userId: 'expired',
    }, callback));
    assert.equal(await callbackCall(callback => sessions.get('expired', callback)), null);

    const limits = new PostgresRateLimitStore(pool);
    assert.deepEqual(await limits.consume('ip-hash', 2, 60_000, 1_000_000), { allowed: true, attempts: 1, retryAfter: 0 });
    assert.deepEqual(await limits.consume('ip-hash', 2, 60_000, 1_000_100), { allowed: true, attempts: 2, retryAfter: 0 });
    const blocked = await limits.consume('ip-hash', 2, 60_000, 1_000_200);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfter > 0);
    assert.deepEqual(await limits.consume('ip-hash', 2, 60_000, 1_060_000), { allowed: true, attempts: 1, retryAfter: 0 },
      'expired windows reset atomically at the boundary');
    await limits.reset('ip-hash');
    assert.equal(await limits.cleanup(2_000_000), 0);
  } finally {
    await pool.end();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
