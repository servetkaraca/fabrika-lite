'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const DEFAULT_MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations', 'postgresql');
const MIGRATION_LOCK_ID = '74192855031';

function readMigrations(directory = DEFAULT_MIGRATIONS_DIR) {
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && /^\d{3}_[a-z0-9_-]+\.sql$/i.test(entry.name))
    .map(entry => {
      const sql = fs.readFileSync(path.join(directory, entry.name), 'utf8');
      return { version: entry.name.slice(0, 3), name: entry.name, sql,
        checksum: crypto.createHash('sha256').update(sql).digest('hex') };
    })
    .sort((left, right) => left.version.localeCompare(right.version));
}

async function acquireMigrationLock(client) {
  await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [MIGRATION_LOCK_ID]);
}

async function ensureMigrationLedger(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await acquireMigrationLock(client);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL
    )`);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally { client.release(); }
}

async function runMigrations(pool, directory = DEFAULT_MIGRATIONS_DIR) {
  const migrations = readMigrations(directory);
  if (!migrations.length) throw new Error(`No PostgreSQL migrations found in ${directory}.`);
  await ensureMigrationLedger(pool);
  const applied = [];
  const skipped = [];
  for (const migration of migrations) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await acquireMigrationLock(client);
      const existing = await client.query('SELECT checksum FROM schema_migrations WHERE version=$1', [migration.version]);
      if (existing.rowCount) {
        if (existing.rows[0].checksum !== migration.checksum) {
          throw new Error(`Applied migration ${migration.name} has changed; add a new migration instead of editing it.`);
        }
        skipped.push(migration.version);
        await client.query('COMMIT');
        continue;
      }
      await client.query(migration.sql);
      await client.query('INSERT INTO schema_migrations(version,name,checksum,applied_at) VALUES($1,$2,$3,$4)',
        [migration.version, migration.name, migration.checksum, new Date()]);
      await client.query('COMMIT');
      applied.push(migration.version);
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally { client.release(); }
  }
  return { applied, skipped };
}

async function main() {
  const connectionString = String(process.env.DATABASE_URL || '').trim();
  if (!connectionString) throw new Error('DATABASE_URL is required. No migration was run.');
  const pool = new Pool({ connectionString, max: 2, application_name: 'fabrika-lite-migrator' });
  try {
    const result = await runMigrations(pool);
    console.log(JSON.stringify({ ok: true, database: 'postgresql', ...result }));
  } finally { await pool.end(); }
}

if (require.main === module) {
  main().catch(error => {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 1;
  });
}

module.exports = { readMigrations, runMigrations };
