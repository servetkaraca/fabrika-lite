const express = require('express');
const session = require('express-session');
const Database = require('better-sqlite3');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const cookieSignature = require('cookie-signature');
const { importLegacyCsv } = require('./lib/csv-import');
const { isWithinIdealRuntimeTolerance } = require('./lib/production-rules');
const { createOrganizationBackup, parseAndValidateBackup, restoreOrganizationBackup, MAX_BACKUP_BYTES } = require('./lib/tenant-backup');
const { countProductionHistory, snapshotProductionHistory, fingerprintOrganizationBackup } = require('./lib/production-cleanup');

function isTemplatePlaceholder(value) {
  return /^(?:REPLACE_|CHANGE_ME(?:_|$)|CHANGEME\b|YOUR_|PLACEHOLDER(?:_|$))/i.test(String(value || '').trim());
}
function parseMfaEncryptionKey(value) {
  const configured = String(value || '').trim();
  if (!configured || isTemplatePlaceholder(configured)) {
    throw new Error('Production requires a generated, non-placeholder MFA_ENCRYPTION_KEY.');
  }
  const key = /^[a-f0-9]{64}$/i.test(configured) ? Buffer.from(configured, 'hex') : Buffer.from(configured, 'base64');
  if (key.length !== 32) throw new Error('MFA_ENCRYPTION_KEY must decode to exactly 32 bytes.');
  return key;
}
function secretKeyMaterial(value) {
  const secret = String(value || '').trim();
  if (/^[a-f0-9]{64}$/i.test(secret)) return Buffer.from(secret, 'hex');
  const decoded = Buffer.from(secret, 'base64');
  if (decoded.length === 32 && decoded.toString('base64').replace(/=+$/,'') === secret.replace(/=+$/,'')) return decoded;
  return null;
}
function isWithinPath(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

const PORT = Number(process.env.PORT || 3000);
const HOST = String(process.env.HOST || (process.env.NODE_ENV === 'production' ? '127.0.0.1' : '0.0.0.0')).trim();
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error('PORT must be an integer between 1 and 65535.');
if (!HOST || HOST.length > 253 || /[\s\u0000-\u001f]/u.test(HOST)) throw new Error('HOST must be a valid bind address.');
if (process.env.NODE_ENV === 'production' && !['127.0.0.1','::1'].includes(HOST)) {
  throw new Error('Production HOST must remain loopback-only behind the TLS proxy.');
}
if (String(process.env.DATABASE_URL || '').trim()) {
  throw new Error('DATABASE_URL is not supported by this SQLite runtime. Do not run the PostgreSQL migration against the live app until the async repository conversion is complete.');
}
const configuredSessionSecret = String(process.env.SESSION_SECRET || '').trim();
if (process.env.NODE_ENV === 'production'
    && (configuredSessionSecret.length < 32 || isTemplatePlaceholder(configuredSessionSecret))) {
  throw new Error('Production requires a generated, non-placeholder SESSION_SECRET with at least 32 characters.');
}
if (process.env.NODE_ENV === 'production') {
  for (const name of ['RESEND_API_KEY','RESEND_FROM_EMAIL','METRICS_BEARER_TOKEN']) {
    if (isTemplatePlaceholder(process.env[name])) {
      throw new Error(`${name} still contains a deployment-template placeholder; set a real value or unset optional configuration.`);
    }
  }
}
if (process.env.NODE_ENV === 'production' || String(process.env.MFA_ENCRYPTION_KEY || '').trim()) {
  // Validate configured encryption before opening/creating the database file.
  const mfaSetting = String(process.env.MFA_ENCRYPTION_KEY || '').trim();
  const startupMfaKey = parseMfaEncryptionKey(mfaSetting);
  let sessionMaterial = null, metricsMaterial = null;
  try {
    if (process.env.NODE_ENV === 'production') {
      sessionMaterial = secretKeyMaterial(configuredSessionSecret);
      if (configuredSessionSecret === mfaSetting || (sessionMaterial && sessionMaterial.equals(startupMfaKey))) {
        throw new Error('Production SESSION_SECRET and MFA_ENCRYPTION_KEY must be different keys.');
      }
      const metricsToken = String(process.env.METRICS_BEARER_TOKEN || '').trim();
      if (metricsToken && (metricsToken.length < 32 || isTemplatePlaceholder(metricsToken))) {
        throw new Error('Production METRICS_BEARER_TOKEN must be non-placeholder and at least 32 characters.');
      }
      if (metricsToken) {
        metricsMaterial = secretKeyMaterial(metricsToken);
        if (metricsToken === configuredSessionSecret || metricsToken === mfaSetting
            || (metricsMaterial && ((sessionMaterial && metricsMaterial.equals(sessionMaterial))
              || metricsMaterial.equals(startupMfaKey)))) {
          throw new Error('Production METRICS_BEARER_TOKEN must differ from session and MFA keys.');
        }
      }
    }
  } finally {
    if (sessionMaterial) sessionMaterial.fill(0);
    if (metricsMaterial) metricsMaterial.fill(0);
    startupMfaKey.fill(0);
  }
}
const configuredDbFile = String(process.env.DB_FILE || '').trim();
const DB_FILE = configuredDbFile || (process.env.NODE_ENV === 'production' ? '' : path.join(__dirname, 'data', 'fabrika-lite.sqlite'));
if (!DB_FILE) throw new Error('Production requires DB_FILE to point to persistent storage outside the application release.');
if (process.env.NODE_ENV === 'production') {
  if (!path.isAbsolute(DB_FILE)) throw new Error('Production DB_FILE must be an absolute path.');
  if (isWithinPath(__dirname, DB_FILE)) throw new Error('Production DB_FILE must be outside the application release directory.');
}
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });

const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), name TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Europe/Istanbul', industry_template TEXT NOT NULL DEFAULT 'general',
  oee_target REAL NOT NULL DEFAULT 0.75 CHECK(oee_target > 0 AND oee_target <= 1), active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL,
  password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS role_assignments (
  id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), site_id TEXT NOT NULL REFERENCES sites(id),
  user_id TEXT NOT NULL REFERENCES users(id), role TEXT NOT NULL CHECK(role IN ('admin','supervisor','operator','viewer')),
  machine_id TEXT, active INTEGER NOT NULL DEFAULT 1, UNIQUE(site_id,user_id,role,machine_id)
);
CREATE TABLE IF NOT EXISTS machines (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id), code TEXT NOT NULL, name TEXT NOT NULL,
  line_name TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, UNIQUE(site_id,code)
);
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), code TEXT NOT NULL,
  name TEXT NOT NULL, unit TEXT NOT NULL DEFAULT 'adet', default_ideal_cycle_sec REAL NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, UNIQUE(organization_id,code), CHECK(default_ideal_cycle_sec >= 0)
);
CREATE TABLE IF NOT EXISTS shifts (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id), name TEXT NOT NULL,
  planned_minutes REAL NOT NULL CHECK(planned_minutes > 0), start_time TEXT, end_time TEXT, crosses_midnight INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS downtime_reasons (
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id), name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS machine_product_rates (
  id TEXT PRIMARY KEY, machine_id TEXT NOT NULL REFERENCES machines(id), product_id TEXT NOT NULL REFERENCES products(id),
  ideal_cycle_sec REAL NOT NULL CHECK(ideal_cycle_sec > 0), effective_from TEXT NOT NULL,
  effective_to TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_current_machine_product_rate
  ON machine_product_rates(machine_id,product_id) WHERE effective_to IS NULL;
CREATE TABLE IF NOT EXISTS shift_runs (
  id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), site_id TEXT NOT NULL REFERENCES sites(id),
  machine_id TEXT NOT NULL REFERENCES machines(id), shift_id TEXT NOT NULL REFERENCES shifts(id), work_date TEXT NOT NULL,
  capacity_minutes_snapshot REAL NOT NULL CHECK(capacity_minutes_snapshot > 0), allocated_minutes REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open', created_by TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(site_id,machine_id,shift_id,work_date), CHECK(allocated_minutes >= 0 AND allocated_minutes <= capacity_minutes_snapshot + 0.01)
);
CREATE TABLE IF NOT EXISTS production_sections (
  id TEXT PRIMARY KEY, shift_run_id TEXT NOT NULL REFERENCES shift_runs(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id), planned_minutes REAL NOT NULL CHECK(planned_minutes > 0),
  total_units INTEGER NOT NULL CHECK(total_units >= 0), scrap_units INTEGER NOT NULL CHECK(scrap_units >= 0 AND scrap_units <= total_units),
  ideal_cycle_sec_snapshot REAL NOT NULL CHECK(ideal_cycle_sec_snapshot > 0), note TEXT NOT NULL DEFAULT '',
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending','approved')),
  reviewed_by TEXT REFERENCES users(id), reviewed_at TEXT,
  created_by TEXT NOT NULL REFERENCES users(id), updated_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(shift_run_id,product_id)
);
CREATE TABLE IF NOT EXISTS production_section_archives (
  section_id TEXT PRIMARY KEY REFERENCES production_sections(id) ON DELETE CASCADE,
  archived_by TEXT NOT NULL REFERENCES users(id), archived_at TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(length(trim(reason)) >= 5 AND length(reason) <= 500)
);
CREATE INDEX IF NOT EXISTS ix_production_section_archives_archived_at
  ON production_section_archives(archived_at);
CREATE TABLE IF NOT EXISTS downtime_events (
  id TEXT PRIMARY KEY, production_section_id TEXT NOT NULL REFERENCES production_sections(id) ON DELETE CASCADE,
  reason_id TEXT NOT NULL REFERENCES downtime_reasons(id), minutes REAL NOT NULL CHECK(minutes >= 0), note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), site_id TEXT NOT NULL REFERENCES sites(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id), entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
  action TEXT NOT NULL, before_json TEXT, after_json TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS production_history_cleanup_tickets (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id), site_id TEXT NOT NULL REFERENCES sites(id),
  user_id TEXT NOT NULL REFERENCES users(id), backup_ticket_hash TEXT NOT NULL UNIQUE,
  backup_id TEXT NOT NULL, backup_checksum TEXT NOT NULL, organization_fingerprint TEXT NOT NULL,
  history_fingerprint TEXT NOT NULL, shift_run_count INTEGER NOT NULL,
  production_section_count INTEGER NOT NULL, downtime_event_count INTEGER NOT NULL,
  issued_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  backup_verified_at TEXT, verification_token_hash TEXT UNIQUE, verification_expires_at TEXT,
  authorized_at TEXT, authorization_token_hash TEXT UNIQUE, authorization_expires_at TEXT,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_cleanup_tickets_scope
  ON production_history_cleanup_tickets(organization_id,site_id,user_id,expires_at);
CREATE TABLE IF NOT EXISTS web_sessions (
  sid TEXT PRIMARY KEY, session_json TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_web_sessions_expiry ON web_sessions(expires_at);
CREATE TABLE IF NOT EXISTS user_invitations (
  id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), site_id TEXT NOT NULL REFERENCES sites(id),
  email TEXT NOT NULL COLLATE NOCASE, role TEXT NOT NULL CHECK(role IN ('supervisor','operator','viewer')),
  machine_id TEXT, token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, used_at TEXT,
  created_by TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS auth_rate_limits (
  rate_key TEXT PRIMARY KEY, window_started_at INTEGER NOT NULL, attempts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS registration_verifications (
  id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), site_id TEXT NOT NULL REFERENCES sites(id),
  user_id TEXT NOT NULL REFERENCES users(id), token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL,
  used_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_registration_verification_user
  ON registration_verifications(user_id) WHERE used_at IS NULL;
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS ix_password_reset_user_created ON password_reset_tokens(user_id,created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_password_reset_user
  ON password_reset_tokens(user_id) WHERE used_at IS NULL;
CREATE TABLE IF NOT EXISTS user_mfa (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_ciphertext TEXT NOT NULL, secret_iv TEXT NOT NULL, secret_tag TEXT NOT NULL,
  enabled_at TEXT NOT NULL, last_used_step INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS user_mfa_setup (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_ciphertext TEXT NOT NULL, secret_iv TEXT NOT NULL, secret_tag TEXT NOT NULL,
  expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS user_mfa_recovery_codes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, code_hash TEXT NOT NULL,
  used_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id,code_hash)
);
CREATE TABLE IF NOT EXISTS mfa_login_challenges (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  used_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS ix_mfa_challenge_user ON mfa_login_challenges(user_id,created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_invite_email_site
  ON user_invitations(site_id,email) WHERE used_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_role_assignment
  ON role_assignments(site_id,user_id,role,COALESCE(machine_id,'')) WHERE active=1;
CREATE UNIQUE INDEX IF NOT EXISTS uq_site_name_org ON sites(organization_id,name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS ix_shift_runs_site_date ON shift_runs(site_id,work_date);
CREATE INDEX IF NOT EXISTS ix_sections_shift_run ON production_sections(shift_run_id);
CREATE INDEX IF NOT EXISTS ix_audit_site_created ON audit_logs(site_id,created_at);
`);
function ensureColumn(table, column, declaration) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(item => item.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
}
ensureColumn('production_sections', 'review_status', "TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending','approved'))");
ensureColumn('production_sections', 'reviewed_by', 'TEXT REFERENCES users(id)');
ensureColumn('production_sections', 'reviewed_at', 'TEXT');
ensureColumn('shifts', 'active', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('sites', 'oee_target', 'REAL NOT NULL DEFAULT 0.75 CHECK(oee_target > 0 AND oee_target <= 1)');

const id = () => crypto.randomUUID();
const roleLevel = { viewer: 0, operator: 1, supervisor: 2, admin: 3 };
const nowIso = () => new Date().toISOString();

function passwordHash(password, salt = crypto.randomBytes(16).toString('hex')) {
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}
function passwordMatches(password, stored) {
  const [salt, expectedHex] = String(stored || '').split(':');
  if (!salt || !expectedHex) return false;
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
}
function dateInZone(timeZone = 'Europe/Istanbul') {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
function cleanText(value, max = 250) { return String(value ?? '').trim().slice(0, max); }
function audit(ctx, entityType, entityId, action, before, after) {
  db.prepare(`INSERT INTO audit_logs(id,organization_id,site_id,actor_user_id,entity_type,entity_id,action,before_json,after_json)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(id(), ctx.organizationId, ctx.siteId, ctx.userId, entityType, entityId, action,
      before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after));
}

function seed() {
  // Demo credentials are for local development only. Production starts empty and is bootstrapped via verified signup.
  if (process.env.NODE_ENV === 'production') return;
  const found = db.prepare('SELECT COUNT(*) AS n FROM organizations').get().n;
  if (found) return;
  const orgId = 'org-demo', siteId = 'site-demo';
  db.prepare('INSERT INTO organizations(id,name) VALUES(?,?)').run(orgId, 'Örnek Üretim A.Ş.');
  db.prepare('INSERT INTO sites(id,organization_id,name,industry_template) VALUES(?,?,?,?)').run(siteId, orgId, 'İstanbul Tesisi', 'mixed_discrete');
  const users = [
    ['user-admin', 'admin@demo.local', 'Firma yöneticisi', 'demo123', 'admin'],
    ['user-supervisor', 'vardiya@demo.local', 'Vardiya sorumlusu', 'demo123', 'supervisor'],
    ['user-operator', 'operator@demo.local', 'Operatör', 'demo123', 'operator'],
    ['user-viewer', 'rapor@demo.local', 'Görüntüleyici', 'demo123', 'viewer'],
  ];
  const addUser = db.prepare('INSERT INTO users(id,email,name,password_hash) VALUES(?,?,?,?)');
  const addRole = db.prepare('INSERT INTO role_assignments(id,organization_id,site_id,user_id,role) VALUES(?,?,?,?,?)');
  for (const [userId, email, name, pass, role] of users) {
    addUser.run(userId, email, name, passwordHash(pass));
    addRole.run(id(), orgId, siteId, userId, role);
  }
  const machineRows = [
    ['machine-press-1', 'PRES-01', 'Pres 01', 'Şekillendirme'],
    ['machine-pack-1', 'AMB-01', 'Ambalaj 01', 'Paketleme'],
    ['machine-cnc-1', 'CNC-01', 'CNC 01', 'Metal İşleme'],
  ];
  const addMachine = db.prepare('INSERT INTO machines(id,site_id,code,name,line_name) VALUES(?,?,?,?,?)');
  for (const row of machineRows) addMachine.run(row[0], siteId, row[1], row[2], row[3]);
  const productRows = [
    ['product-lid', 'PL-101', 'Kapak 40 mm', 'adet', 4.2],
    ['product-box', 'PK-220', '12’li koli', 'kutu', 5.8],
    ['product-bracket', 'CN-310', 'Montaj braketi', 'adet', 18],
  ];
  const addProduct = db.prepare('INSERT INTO products(id,organization_id,code,name,unit,default_ideal_cycle_sec) VALUES(?,?,?,?,?,?)');
  for (const row of productRows) addProduct.run(row[0], orgId, ...row.slice(1));
  const shiftRows = [['shift-day', 'Gündüz', 450], ['shift-evening', 'Akşam', 450], ['shift-night', 'Gece', 420]];
  const addShift = db.prepare('INSERT INTO shifts(id,site_id,name,planned_minutes) VALUES(?,?,?,?)');
  for (const row of shiftRows) addShift.run(row[0], siteId, row[1], row[2]);
  const reasons = ['Arıza', 'Ayar değişimi', 'Malzeme bekleme', 'Kalite kontrol', 'Operatör bekleme', 'Planlı bakım'];
  const addReason = db.prepare('INSERT INTO downtime_reasons(id,site_id,name) VALUES(?,?,?)');
  reasons.forEach((name, i) => addReason.run(`reason-${i + 1}`, siteId, name));
  db.prepare(`INSERT INTO machine_product_rates(id,machine_id,product_id,ideal_cycle_sec,effective_from,created_by)
    VALUES(?,?,?,?,?,?)`).run(id(), 'machine-press-1', 'product-lid', 3.9, nowIso(), 'user-admin');

  // Clearly fictional sample rows keep the first demo dashboard useful without customer data.
  const sampleDateObj = new Date(`${dateInZone('Europe/Istanbul')}T12:00:00Z`);
  sampleDateObj.setUTCDate(sampleDateObj.getUTCDate() - 14);
  const sampleDate = sampleDateObj.toISOString().slice(0, 10);
  const addRun = db.prepare(`INSERT INTO shift_runs(id,organization_id,site_id,machine_id,shift_id,work_date,capacity_minutes_snapshot,allocated_minutes,created_by)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  const addSection = db.prepare(`INSERT INTO production_sections(id,shift_run_id,product_id,planned_minutes,total_units,scrap_units,ideal_cycle_sec_snapshot,note,created_by,updated_by)
    VALUES(?,?,?,?,?,?,?,?,?,?)`);
  const addDown = db.prepare('INSERT INTO downtime_events(id,production_section_id,reason_id,minutes,note) VALUES(?,?,?,?,?)');
  const demoBatchId = id();
  const demoRunIds = [], demoSectionIds = [];
  addRun.run('demo-run-press', orgId, siteId, 'machine-press-1', 'shift-day', sampleDate, 450, 450, 'user-admin');
  demoRunIds.push('demo-run-press');
  addSection.run('demo-section-lid', 'demo-run-press', 'product-lid', 200, 2700, 30, 3.9, 'Örnek çok ürünlü vardiya', 'user-admin', 'user-admin');
  demoSectionIds.push('demo-section-lid');
  addDown.run(id(), 'demo-section-lid', 'reason-1', 15, '');
  addDown.run(id(), 'demo-section-lid', 'reason-3', 5, '');
  addSection.run('demo-section-box', 'demo-run-press', 'product-box', 250, 2200, 20, 5.8, 'Örnek çok ürünlü vardiya', 'user-admin', 'user-admin');
  demoSectionIds.push('demo-section-box');
  addRun.run('demo-run-cnc', orgId, siteId, 'machine-cnc-1', 'shift-evening', sampleDate, 450, 300, 'user-admin');
  demoRunIds.push('demo-run-cnc');
  addSection.run('demo-section-bracket', 'demo-run-cnc', 'product-bracket', 300, 850, 20, 18, 'Kurulum ve kesim örneği', 'user-admin', 'user-admin');
  demoSectionIds.push('demo-section-bracket');
  addDown.run(id(), 'demo-section-bracket', 'reason-2', 30, '');

  // A useful development dashboard should have a multi-week trend, loss mix and shift comparison.
  // Existing databases are never backfilled; this generator runs only during a fresh non-production seed.
  const requestedDemoDays = Number(process.env.FABRIKA_DEMO_DAYS ?? 30);
  const demoDays = Number.isFinite(requestedDemoDays) ? Math.max(0, Math.min(60, Math.floor(requestedDemoDays))) : 30;
  for (let daysBack = 0; daysBack < demoDays; daysBack++) {
    const sampleDate = new Date(`${dateInZone('Europe/Istanbul')}T12:00:00Z`);
    sampleDate.setUTCDate(sampleDate.getUTCDate() - daysBack);
    const workDate = sampleDate.toISOString().slice(0, 10);
    if (new Date(`${workDate}T12:00:00Z`).getUTCDay() === 0) continue;
    for (let machineIndex = 0; machineIndex < machineRows.length; machineIndex++) {
      const machineId = machineRows[machineIndex][0];
      for (let shiftIndex = 0; shiftIndex < shiftRows.length; shiftIndex++) {
        const shiftId = shiftRows[shiftIndex][0];
        if (db.prepare('SELECT 1 FROM shift_runs WHERE site_id=? AND machine_id=? AND shift_id=? AND work_date=?')
          .get(siteId, machineId, shiftId, workDate)) continue;
        const runId = `demo-run-${workDate.replace(/-/g,'')}-${machineIndex+1}-${shiftIndex+1}`;
        const planned = shiftRows[shiftIndex][2];
        const downTotal = Math.min(planned - 15, 12 + ((daysBack * 19 + machineIndex * 27 + shiftIndex * 13) % 61));
        const multiProduct = (daysBack + machineIndex + shiftIndex) % 5 === 0;
        const firstProductIndex = (daysBack + machineIndex + shiftIndex) % productRows.length;
        const productIndexes = multiProduct ? [firstProductIndex, (firstProductIndex + 1) % productRows.length] : [firstProductIndex];
        const firstSectionMinutes = multiProduct ? Math.round(planned * 0.56) : planned;
        const sectionMinutes = multiProduct ? [firstSectionMinutes, planned - firstSectionMinutes] : [planned];
        addRun.run(runId, orgId, siteId, machineId, shiftId, workDate, planned, planned, 'user-admin');
        demoRunIds.push(runId);
        productIndexes.forEach((productIndex, sectionIndex) => {
          const productId = productRows[productIndex][0];
          const defaultIdeal = productRows[productIndex][4];
          const ideal = machineId === 'machine-press-1' && productId === 'product-lid' ? 3.9 : defaultIdeal;
          const sectionDown = sectionIndex === 0 ? downTotal : 0;
          const runMinutes = sectionMinutes[sectionIndex] - sectionDown;
          const performance = 0.78 + ((daysBack * 11 + machineIndex * 7 + shiftIndex * 5 + sectionIndex * 3) % 17) / 100;
          const totalUnits = Math.max(0, Math.floor(runMinutes * 60 / ideal * performance));
          const scrapRate = 0.005 + ((daysBack * 7 + machineIndex * 3 + shiftIndex * 5 + sectionIndex * 2) % 6) / 1000;
          const scrapUnits = Math.floor(totalUnits * scrapRate);
          const sectionId = `demo-section-${workDate.replace(/-/g,'')}-${machineIndex+1}-${shiftIndex+1}-${sectionIndex+1}`;
          addSection.run(sectionId, runId, productId, sectionMinutes[sectionIndex], totalUnits, scrapUnits, ideal,
            'Eğilim ve rapor görünümü için oluşturulmuş örnek kayıt', 'user-admin', 'user-admin');
          demoSectionIds.push(sectionId);
          if (sectionIndex === 0 && downTotal > 0) {
            const firstDown = Math.floor(downTotal * 0.68);
            const firstReason = ((daysBack + machineIndex + shiftIndex) % reasons.length) + 1;
            const secondReason = ((daysBack + machineIndex + shiftIndex + 2) % reasons.length) + 1;
            addDown.run(id(), sectionId, `reason-${firstReason}`, firstDown, '');
            if (downTotal > firstDown) addDown.run(id(), sectionId, `reason-${secondReason}`, downTotal - firstDown, '');
          }
        });
      }
    }
  }
  audit({ organizationId: orgId, siteId, userId: 'user-admin' }, 'demo_data_batch', demoBatchId, 'seed', null,
    { source: 'fresh-development-seed', days: demoDays, runIds: demoRunIds, sectionIds: demoSectionIds });
}
seed();

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const MFA_BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function mfaEncryptionKey() {
  const configured = String(process.env.MFA_ENCRYPTION_KEY || '').trim();
  if (!configured) {
    if (process.env.NODE_ENV === 'production') throw new HttpError(503, 'MFA için MFA_ENCRYPTION_KEY sunucu yapılandırması eksik.');
    return crypto.createHash('sha256').update(`${sessionSecret}:fabrika-lite-local-mfa-key`).digest();
  }
  try { return parseMfaEncryptionKey(configured); }
  catch (error) { throw new HttpError(503, error.message); }
}
function encryptMfaSecret(secret, userId) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', mfaEncryptionKey(), iv);
  cipher.setAAD(Buffer.from(`fabrika-lite:mfa:v1:${userId}`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return { secret_ciphertext: ciphertext.toString('base64'), secret_iv: iv.toString('base64'), secret_tag: cipher.getAuthTag().toString('base64') };
}
function decryptMfaSecret(row, userId) {
  const key = mfaEncryptionKey();
  const decrypt = bindToUser => {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(row.secret_iv, 'base64'));
    if (bindToUser) decipher.setAAD(Buffer.from(`fabrika-lite:mfa:v1:${userId}`, 'utf8'));
    decipher.setAuthTag(Buffer.from(row.secret_tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(row.secret_ciphertext, 'base64')), decipher.final()]).toString('utf8');
  };
  try {
    return { secret: decrypt(true), legacy: false };
  } catch (_) {
    // Older databases encrypted MFA seeds without AES-GCM additional authenticated
    // data. Accept that format only as a migration path; callers re-seal it with the
    // user-bound AAD after successful verification. New ciphertext cannot pass this
    // fallback because its authentication tag includes the AAD.
    try { return { secret: decrypt(false), legacy: true }; }
    catch (_) { throw new HttpError(500, 'MFA anahtarı açılamadı. MFA_ENCRYPTION_KEY değerinin değiştirilmediğini kontrol edin.'); }
  }
}
function base32Encode(buffer) {
  let bits = 0, value = 0, output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { output += MFA_BASE32_ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
    value &= (1 << bits) - 1;
  }
  if (bits) output += MFA_BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}
function base32Decode(text) {
  const normalized = String(text || '').toUpperCase().replace(/[=\s-]/g, '');
  let bits = 0, value = 0;
  const output = [];
  for (const char of normalized) {
    const digit = MFA_BASE32_ALPHABET.indexOf(char);
    if (digit < 0) throw new HttpError(400, 'Authenticator anahtarı geçersiz.');
    value = (value << 5) | digit; bits += 5;
    if (bits >= 8) { output.push((value >>> (bits - 8)) & 255); bits -= 8; }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(output);
}
function totpForStep(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary = (((digest[offset] & 127) << 24) | ((digest[offset + 1] & 255) << 16)
    | ((digest[offset + 2] & 255) << 8) | (digest[offset + 3] & 255)) >>> 0;
  return String(binary % 1_000_000).padStart(6, '0');
}
function matchingTotpStep(secret, code, nowMs = Date.now(), lastUsedStep = -1) {
  const candidate = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(candidate)) return null;
  const currentStep = Math.floor(nowMs / 30_000);
  for (const step of [currentStep, currentStep - 1, currentStep + 1]) {
    if (step > lastUsedStep && totpForStep(secret, step) === candidate) return step;
  }
  return null;
}
function normalizeRecoveryCode(value) { return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function hashRecoveryCode(value) { return crypto.createHash('sha256').update(normalizeRecoveryCode(value)).digest('hex'); }
function createRecoveryCodes(count = 10) {
  return Array.from({ length: count }, () => crypto.randomBytes(8).toString('hex').toUpperCase().match(/.{1,4}/g).join('-'));
}
function getTotpUri(secret, email) {
  const label = encodeURIComponent(`Fabrika Lite:${email}`);
  const issuer = encodeURIComponent('Fabrika Lite');
  return `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
}
function getContext(req) {
  const user = db.prepare('SELECT id,email,name FROM users WHERE id=? AND active=1').get(req.session.userId);
  if (!user) return null;
  const assignments = db.prepare(`SELECT ra.organization_id,ra.site_id,ra.role,ra.machine_id,s.name AS site_name,s.timezone,s.industry_template,
      s.oee_target,o.name AS organization_name
    FROM role_assignments ra JOIN sites s ON s.id=ra.site_id JOIN organizations o ON o.id=ra.organization_id
    WHERE ra.user_id=? AND ra.active=1 AND s.active=1 AND o.status='active'`).all(user.id);
  if (!assignments.length) return null;
  const adminOrganizations = [...new Set(assignments.filter(x => x.role === 'admin').map(x => x.organization_id))];
  if (adminOrganizations.length) {
    const adminSites = db.prepare(`SELECT s.organization_id,s.id AS site_id,'admin' AS role,NULL AS machine_id,
        s.name AS site_name,s.timezone,s.industry_template,s.oee_target,o.name AS organization_name
      FROM sites s JOIN organizations o ON o.id=s.organization_id
      WHERE s.active=1 AND o.status='active' AND s.organization_id IN (${adminOrganizations.map(() => '?').join(',')})`)
      .all(...adminOrganizations);
    const explicitAdminSites = new Set(assignments.filter(x => x.role === 'admin').map(x => x.site_id));
    adminSites.forEach(site => { if (!explicitAdminSites.has(site.site_id)) assignments.push(site); });
  }
  let selected = assignments.find(x => x.site_id === req.session.siteId);
  if (!selected) {
    selected = assignments[0];
    req.session.siteId = selected.site_id;
  }
  const selectedAssignments = assignments.filter(x => x.site_id === selected.site_id);
  const roles = [...new Set(selectedAssignments.map(x => x.role))];
  const role = roles.sort((a, b) => roleLevel[b] - roleLevel[a])[0] || 'viewer';
  const machineScopes = selectedAssignments.some(x => !x.machine_id) ? [] : [...new Set(selectedAssignments.map(x => x.machine_id).filter(Boolean))];
  return {
    userId: user.id, email: user.email, userName: user.name,
    organizationId: selected.organization_id, organizationName: selected.organization_name,
    siteId: selected.site_id, siteName: selected.site_name, timezone: selected.timezone,
    industryTemplate: selected.industry_template, oeeTarget: Number(selected.oee_target) || 0.75, role, roles,
    accessibleSites: [...new Map(assignments.map(x => [x.site_id, { id: x.site_id, name: x.site_name, organizationId: x.organization_id, organizationName: x.organization_name }])).values()],
    machineScopes,
  };
}

class SqliteSessionStore extends session.Store {
  constructor(database) {
    super();
    this.db = database;
    this.read = database.prepare('SELECT session_json AS sessionJson,expires_at AS expiresAt FROM web_sessions WHERE sid=?');
    this.upsert = database.prepare(`INSERT INTO web_sessions(sid,session_json,expires_at) VALUES(?,?,?)
      ON CONFLICT(sid) DO UPDATE SET session_json=excluded.session_json,expires_at=excluded.expires_at`);
    this.remove = database.prepare('DELETE FROM web_sessions WHERE sid=?');
  }
  get(sid, callback) {
    try {
      const row = this.read.get(sid);
      if (!row || row.expiresAt <= Date.now()) { if (row) this.remove.run(sid); return callback(null, null); }
      callback(null, JSON.parse(row.sessionJson));
    } catch (err) { callback(err); }
  }
  set(sid, sessionValue, callback) {
    try {
      const cookieExpiry = sessionValue.cookie?.expires ? new Date(sessionValue.cookie.expires).getTime() : NaN;
      const expiresAt = Number.isFinite(cookieExpiry) ? cookieExpiry : Date.now() + (Number(sessionValue.cookie?.maxAge) || 8 * 60 * 60 * 1000);
      this.upsert.run(sid, JSON.stringify(sessionValue), expiresAt);
      callback?.(null);
    } catch (err) { callback?.(err); }
  }
  touch(sid, sessionValue, callback) {
    try {
      const cookieExpiry = sessionValue.cookie?.expires ? new Date(sessionValue.cookie.expires).getTime() : NaN;
      const expiresAt = Number.isFinite(cookieExpiry) ? cookieExpiry : Date.now() + (Number(sessionValue.cookie?.maxAge) || 8 * 60 * 60 * 1000);
      this.db.prepare('UPDATE web_sessions SET expires_at=? WHERE sid=?').run(expiresAt, sid);
      callback?.(null);
    } catch (err) { callback?.(err); }
  }
  destroy(sid, callback) {
    try { this.remove.run(sid); callback?.(null); } catch (err) { callback?.(err); }
  }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const observabilityCounters = { httpRequests: 0, http5xx: 0, http429: 0, authFailures: 0 };
app.use((req, res, next) => {
  const requestId = crypto.randomUUID();
  const startedAt = process.hrtime.bigint();
  req.requestId = requestId;
  res.setHeader('X-Request-ID', requestId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'");
  if (process.env.NODE_ENV === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  res.on('finish', () => {
    if (req.path.startsWith('/api/')) {
      observabilityCounters.httpRequests += 1;
      if (res.statusCode >= 500) observabilityCounters.http5xx += 1;
      if (res.statusCode === 429) observabilityCounters.http429 += 1;
      if (res.statusCode === 401 && ['/api/login','/api/mfa/login'].includes(req.path)) observabilityCounters.authFailures += 1;
    }
    if (req.path.startsWith('/api/') && (process.env.NODE_ENV === 'production' || process.env.HTTP_LOGS === 'true')) {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      console.log(JSON.stringify({ timestamp: nowIso(), level: res.statusCode >= 500 ? 'error' : 'info',
        event: 'http_request', requestId, method: req.method, path: req.path, status: res.statusCode,
        durationMs: Math.round(durationMs * 100) / 100 }));
    }
  });
  next();
});
const sessionSecret = configuredSessionSecret || 'local-demo-secret-change-before-deploying-please';
const previewSessionHeaderEnabled = process.env.NODE_ENV !== 'production' && process.env.PREVIEW_SESSION_HEADER === 'true';
const sessionCookieSecure = process.env.COOKIE_SECURE === 'true' || process.env.NODE_ENV === 'production';
const configuredSameSite = String(process.env.COOKIE_SAMESITE || 'lax').toLowerCase();
const sessionCookieSameSite = ['lax','strict','none'].includes(configuredSameSite)
  && (configuredSameSite !== 'none' || sessionCookieSecure) ? configuredSameSite : 'lax';
app.use(express.json({ limit: '2mb' }));
// Arena's isolated preview can block third-party cookies. Enable this JS-readable
// session bridge only for the demo preview; leave it disabled in normal deployments.
app.use((req, res, next) => {
  if (!previewSessionHeaderEnabled) return next();
  const bearer = /^Bearer ([A-Za-z0-9_-]{16,128})$/.exec(req.get('authorization') || '');
  const headerSid = req.get('x-fabrika-preview-session') || '';
  const sid = /^[A-Za-z0-9_-]{16,128}$/.test(headerSid) ? headerSid : bearer?.[1];
  if (!sid) return next();
  const cookies = String(req.headers.cookie || '').split(';').map(value => value.trim())
    .filter(value => value && !value.startsWith('fabrika.sid='));
  const signed = `s:${cookieSignature.sign(sid, sessionSecret)}`;
  cookies.push(`fabrika.sid=${encodeURIComponent(signed)}`);
  req.headers.cookie = cookies.join('; ');
  next();
});
app.use(session({
  name: 'fabrika.sid',
  store: new SqliteSessionStore(db),
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: sessionCookieSameSite, secure: sessionCookieSecure, maxAge: 8 * 60 * 60 * 1000 },
}));
const sessionCleanupTimer = setInterval(() => {
  try {
    const now = Date.now();
    db.prepare('DELETE FROM web_sessions WHERE expires_at<=?').run(now);
    db.prepare('DELETE FROM auth_rate_limits WHERE window_started_at<=?').run(now - 15 * 60 * 1000);
    db.prepare('DELETE FROM password_reset_tokens WHERE expires_at<=? OR used_at<=?')
      .run(new Date(now).toISOString(), new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString());
    db.prepare('DELETE FROM user_mfa_setup WHERE expires_at<=?').run(new Date(now).toISOString());
    db.prepare('DELETE FROM mfa_login_challenges WHERE expires_at<=? OR used_at<=?')
      .run(new Date(now).toISOString(), new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString());
    db.prepare('DELETE FROM production_history_cleanup_tickets WHERE expires_at<=? OR consumed_at IS NOT NULL')
      .run(new Date(now).toISOString());
  } catch (err) { console.error('Session cleanup failed:', err.message); }
}, 60 * 60 * 1000);
sessionCleanupTimer.unref();
app.use('/api', (req, res, next) => {
  if (!['POST','PUT','PATCH','DELETE'].includes(req.method)) return next();
  const origin = req.get('origin');
  const fetchSite = req.get('sec-fetch-site');
  if (fetchSite === 'cross-site') return res.status(403).json({ error: 'İstek kaynağı doğrulanamadı.' });
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const forwardedHost = req.get('x-forwarded-host')?.split(',')[0].trim();
      const requestHost = (forwardedHost || req.get('host') || '').toLowerCase();
      if (originHost !== requestHost) return res.status(403).json({ error: 'İstek kaynağı doğrulanamadı.' });
    } catch (_) { return res.status(403).json({ error: 'İstek kaynağı doğrulanamadı.' }); }
  }
  next();
});
function rateLimitAuth(maxAttempts, bucket) {
  const windowMs = 15 * 60 * 1000;
  return (req, res, next) => {
    const loginEmail = ['login','password-reset-request'].includes(bucket) ? cleanText(req.body?.email, 200).toLowerCase() : '';
    const key = crypto.createHash('sha256').update(`${bucket}|${req.ip || 'unknown'}|${loginEmail}`).digest('hex');
    const now = Date.now();
    const tx = db.transaction(() => {
      const row = db.prepare('SELECT window_started_at AS startedAt,attempts FROM auth_rate_limits WHERE rate_key=?').get(key);
      if (!row || now - row.startedAt >= windowMs) {
        db.prepare(`INSERT INTO auth_rate_limits(rate_key,window_started_at,attempts) VALUES(?,?,1)
          ON CONFLICT(rate_key) DO UPDATE SET window_started_at=excluded.window_started_at,attempts=1`).run(key, now);
        return { allowed: true, retryAfter: 0 };
      }
      if (row.attempts >= maxAttempts) return { allowed: false, retryAfter: Math.max(1, Math.ceil((row.startedAt + windowMs - now) / 1000)) };
      db.prepare('UPDATE auth_rate_limits SET attempts=attempts+1 WHERE rate_key=?').run(key);
      return { allowed: true, retryAfter: 0 };
    });
    const result = tx.immediate();
    if (!result.allowed) {
      res.set('Retry-After', String(result.retryAfter));
      return res.status(429).json({ error: 'Çok fazla deneme yapıldı. Lütfen bir süre sonra tekrar deneyin.' });
    }
    req.authRateKey = key;
    next();
  };
}
function htmlEscape(value) { return String(value ?? '').replace(/[&<>\"']/g, char => ({ '&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',"'":'&#39;' }[char])); }
function assertEmailDeliveryConfigured() {
  if (process.env.NODE_ENV !== 'production') return;
  if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL || !process.env.PUBLIC_APP_URL) {
    throw new HttpError(503, 'E-posta gönderimi henüz yapılandırılmamış.');
  }
  try {
    if (new URL(process.env.PUBLIC_APP_URL).protocol !== 'https:') throw new Error('HTTPS required');
  } catch (_) { throw new HttpError(503, 'PUBLIC_APP_URL geçerli bir HTTPS adresi olmalı.'); }
}
function buildTokenUrl(req, parameter, token) {
  let baseUrl;
  if (process.env.NODE_ENV === 'production') {
    assertEmailDeliveryConfigured();
    baseUrl = process.env.PUBLIC_APP_URL;
  } else {
    const forwardedHost = req.get('x-forwarded-host')?.split(',')[0].trim();
    baseUrl = `${req.protocol}://${forwardedHost || req.get('host')}`;
  }
  const url = new URL('/', baseUrl);
  url.searchParams.set(parameter, token);
  return url.toString();
}
function buildVerificationUrl(req, token) { return buildTokenUrl(req, 'verify', token); }
function buildPasswordResetUrl(req, token) { return buildTokenUrl(req, 'reset', token); }
async function sendVerificationEmail(email, name, link) {
  assertEmailDeliveryConfigured();
  let response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        from: process.env.RESEND_FROM_EMAIL, to: [email], subject: 'Fabrika Lite e-posta doğrulaması',
        html: `<p>Merhaba ${htmlEscape(name)},</p><p>Firma hesabınızı etkinleştirmek için e-posta adresinizi doğrulayın.</p><p><a href="${htmlEscape(link)}">E-posta adresini doğrula</a></p><p>Bağlantı 24 saat geçerlidir. Bu isteği siz başlatmadıysanız iletiyi yok sayabilirsiniz.</p>`,
      }),
    });
  } catch (err) {
    console.error('Verification email transport failed:', err.message);
    throw new HttpError(502, 'Doğrulama e-postası gönderilemedi. Lütfen tekrar deneyin.');
  }
  if (!response.ok) {
    console.error('Verification email provider returned status', response.status);
    throw new HttpError(502, 'Doğrulama e-postası gönderilemedi. Lütfen tekrar deneyin.');
  }
}
async function sendInvitationEmail(email, organizationName, siteName, role, link) {
  assertEmailDeliveryConfigured();
  const roleLabel = { supervisor: 'Vardiya sorumlusu', operator: 'Operatör', viewer: 'Görüntüleyici' }[role] || role;
  let response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        from: process.env.RESEND_FROM_EMAIL, to: [email], subject: 'Fabrika Lite — kullanıcı daveti',
        html: `<p>Fabrika Lite kullanıcısı olarak davet edildiniz.</p><p><b>${htmlEscape(organizationName)}</b> · ${htmlEscape(siteName)} · ${htmlEscape(roleLabel)}</p><p><a href="${htmlEscape(link)}">Daveti görüntüle ve kabul et</a></p><p>Bağlantı 72 saat geçerlidir ve bir kez kullanılabilir. Siz istemediyseniz iletiyi yok sayın.</p>`,
      }),
    });
  } catch (err) {
    console.error('Invitation email transport failed:', err.message);
    throw new HttpError(502, 'Davet e-postası gönderilemedi. Davet beklemede kaldı; yönetim ekranından yeniden gönderin.');
  }
  if (!response.ok) {
    console.error('Invitation email provider returned status', response.status);
    throw new HttpError(502, 'Davet e-postası gönderilemedi. Davet beklemede kaldı; yönetim ekranından yeniden gönderin.');
  }
}
async function sendPasswordResetEmail(email, name, link) {
  assertEmailDeliveryConfigured();
  let response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        from: process.env.RESEND_FROM_EMAIL, to: [email], subject: 'Fabrika Lite parola sıfırlama',
        html: `<p>Merhaba ${htmlEscape(name)},</p><p>Fabrika Lite hesabınız için parola sıfırlama isteği alındı.</p><p><a href="${htmlEscape(link)}">Yeni parola belirle</a></p><p>Bağlantı 1 saat geçerlidir ve bir kez kullanılabilir. İsteği siz başlatmadıysanız bu iletiyi yok sayın.</p>`,
      }),
    });
  } catch (err) {
    console.error('Password reset email transport failed:', err.message);
    throw new HttpError(502, 'Parola sıfırlama e-postası gönderilemedi.');
  }
  if (!response.ok) {
    console.error('Password reset email provider returned status', response.status);
    throw new HttpError(502, 'Parola sıfırlama e-postası gönderilemedi.');
  }
}
function registrationByToken(token) {
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  return db.prepare(`SELECT rv.id,rv.organization_id AS organizationId,rv.site_id AS siteId,rv.user_id AS userId,
      rv.expires_at AS expiresAt,o.name AS organizationName,s.name AS siteName,u.email,u.name AS adminName
    FROM registration_verifications rv JOIN organizations o ON o.id=rv.organization_id
    JOIN sites s ON s.id=rv.site_id JOIN users u ON u.id=rv.user_id
    WHERE rv.token_hash=? AND rv.used_at IS NULL AND rv.expires_at>? AND o.status='pending' AND u.active=0`)
    .get(tokenHash, nowIso());
}
function passwordResetByToken(token) {
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  return db.prepare(`SELECT pr.id,pr.user_id AS userId,u.email,u.name
    FROM password_reset_tokens pr JOIN users u ON u.id=pr.user_id
    WHERE pr.token_hash=? AND pr.used_at IS NULL AND pr.expires_at>? AND u.active=1`).get(tokenHash, nowIso());
}

app.get('/api/health', (_req, res) => {
  try {
    db.prepare('SELECT 1 AS ready').get();
    res.json({ ok: true, ready: true, app: 'fabrika-lite-web', mode: process.env.NODE_ENV === 'production' ? 'production' : 'prototype', database: 'sqlite' });
  } catch (_) {
    res.status(503).json({ ok: false, ready: false, app: 'fabrika-lite-web' });
  }
});
app.get('/internal/metrics', (req, res) => {
  const expectedToken = String(process.env.METRICS_BEARER_TOKEN || '');
  const providedToken = /^Bearer (.+)$/.exec(req.get('authorization') || '')?.[1] || '';
  const expectedBytes = Buffer.from(expectedToken);
  const providedBytes = Buffer.from(providedToken);
  if (expectedBytes.length < 32 || expectedBytes.length !== providedBytes.length
      || !crypto.timingSafeEqual(expectedBytes, providedBytes)) return res.status(404).end();
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send([
    '# HELP fabrika_http_requests_total API requests handled by this process.',
    '# TYPE fabrika_http_requests_total counter', `fabrika_http_requests_total ${observabilityCounters.httpRequests}`,
    '# HELP fabrika_http_5xx_total API requests that ended in a server error.',
    '# TYPE fabrika_http_5xx_total counter', `fabrika_http_5xx_total ${observabilityCounters.http5xx}`,
    '# HELP fabrika_http_429_total API requests rejected by a rate limit.',
    '# TYPE fabrika_http_429_total counter', `fabrika_http_429_total ${observabilityCounters.http429}`,
    '# HELP fabrika_auth_failures_total Invalid password or MFA challenge responses.',
    '# TYPE fabrika_auth_failures_total counter', `fabrika_auth_failures_total ${observabilityCounters.authFailures}`,
    '# HELP fabrika_process_uptime_seconds Process uptime in seconds.',
    '# TYPE fabrika_process_uptime_seconds gauge', `fabrika_process_uptime_seconds ${Math.floor(process.uptime())}`,
    '# HELP fabrika_process_resident_memory_bytes Resident memory of this process.',
    '# TYPE fabrika_process_resident_memory_bytes gauge', `fabrika_process_resident_memory_bytes ${process.memoryUsage().rss}`,
    '',
  ].join('\n'));
});
const registrationAcceptedMessage = 'Eğer e-posta adresi yeni kayıt için uygunsa doğrulama yönergeleri gönderildi.';
function registrationHourlyLimit() {
  const configured = Number(process.env.REGISTRATION_HOURLY_LIMIT);
  return Number.isInteger(configured) && configured > 0 ? configured : 30;
}
app.post('/api/register', rateLimitAuth(4, 'registration'), async (req, res, next) => {
  try {
    // Bot koruması 1: gerçek kullanıcıların görmediği tuzak alan. Doluysa hiçbir şey oluşturmadan
    // normal kayıt yanıtı döner; bot neyin ters gittiğini öğrenmez.
    if (cleanText(req.body?.website, 200)) return res.status(202).json({ ok: true, message: registrationAcceptedMessage });
    // Bot koruması 2: IP değiştiren toplu kayıtlara karşı, son bir saatteki doğrulanmamış firma sayısına genel üst sınır.
    const recentPending = db.prepare(`SELECT COUNT(*) AS count FROM organizations
      WHERE status='pending' AND created_at >= datetime('now','-1 hour')`).get().count;
    if (recentPending >= registrationHourlyLimit()) {
      res.set('Retry-After', '900');
      throw new HttpError(429, 'Şu anda çok fazla yeni kayıt isteği var. Lütfen biraz sonra tekrar deneyin.');
    }
    const organizationName = cleanText(req.body?.organizationName, 160);
    const siteName = cleanText(req.body?.siteName, 150);
    const adminName = cleanText(req.body?.adminName, 150);
    const email = cleanText(req.body?.email, 200).toLowerCase();
    const password = String(req.body?.password || '');
    const timezone = cleanText(req.body?.timezone || 'Europe/Istanbul', 80);
    const industryTemplate = cleanText(req.body?.industryTemplate, 40);
    const machineCode = cleanText(req.body?.machineCode, 30).toUpperCase();
    const machineName = cleanText(req.body?.machineName, 150);
    const lineName = cleanText(req.body?.lineName, 100);
    const productCode = cleanText(req.body?.productCode, 30).toUpperCase();
    const productName = cleanText(req.body?.productName, 150);
    const unit = cleanText(req.body?.unit, 20);
    const idealCycleSec = Number(req.body?.idealCycleSec);
    if (organizationName.length < 2 || siteName.length < 2 || adminName.length < 2) throw new HttpError(400, 'Firma, tesis ve yönetici adı en az 2 karakter olmalı.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Geçerli bir e-posta adresi girin.');
    if (password.length < 10 || password.length > 128) throw new HttpError(400, 'Parola 10–128 karakter arasında olmalı.');
    if (!['general','mixed_discrete','plastics','packaging','cnc_metal'].includes(industryTemplate)) throw new HttpError(400, 'Geçerli bir üretim profili seçin.');
    try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date()); }
    catch (_) { throw new HttpError(400, 'Geçerli bir saat dilimi seçin.'); }
    if (!/^[A-Z0-9_-]{2,30}$/.test(machineCode) || machineName.length < 2) throw new HttpError(400, 'İlk makine için geçerli kod ve ad girin.');
    if (!/^[A-Z0-9_-]{2,30}$/.test(productCode) || productName.length < 2 || !unit || !Number.isFinite(idealCycleSec) || idealCycleSec <= 0 || idealCycleSec > 86400) {
      throw new HttpError(400, 'İlk ürün için kod, ad, ölçü birimi ve 0–86400 saniye arasında ideal süre girin.');
    }
    assertEmailDeliveryConfigured();
    const production = process.env.NODE_ENV === 'production';
    const existingUser = db.prepare('SELECT active FROM users WHERE email=? COLLATE NOCASE').get(email);
    if (existingUser) {
      return res.status(202).json(production
        ? { ok: true, message: 'Eğer e-posta adresi yeni kayıt için kullanılabiliyorsa doğrulama yönergeleri gönderildi.' }
        : { ok: true, email, delivery: 'preview', message: 'Bu e-posta için kayıt olabilir; giriş yapın ya da doğrulama bağlantısını yeniden isteyin.' });
    }
    const organizationId = id(), siteId = id(), userId = id(), machineId = id(), productId = id();
    const verificationId = id(), token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const verificationUrl = buildVerificationUrl(req, token);
    const tx = db.transaction(() => {
      db.prepare(`INSERT INTO organizations(id,name,status) VALUES(?,?,'pending')`).run(organizationId, organizationName);
      db.prepare(`INSERT INTO sites(id,organization_id,name,timezone,industry_template,active) VALUES(?,?,?,?,?,0)`)
        .run(siteId, organizationId, siteName, timezone, industryTemplate);
      db.prepare(`INSERT INTO users(id,email,name,password_hash,active) VALUES(?,?,?,?,0)`)
        .run(userId, email, adminName, passwordHash(password));
      db.prepare(`INSERT INTO role_assignments(id,organization_id,site_id,user_id,role,active) VALUES(?,?,?,?, 'admin',0)`)
        .run(id(), organizationId, siteId, userId);
      db.prepare(`INSERT INTO machines(id,site_id,code,name,line_name,active) VALUES(?,?,?,?,?,0)`)
        .run(machineId, siteId, machineCode, machineName, lineName);
      db.prepare(`INSERT INTO products(id,organization_id,code,name,unit,default_ideal_cycle_sec,active) VALUES(?,?,?,?,?,?,0)`)
        .run(productId, organizationId, productCode, productName, unit, idealCycleSec);
      const addShift = db.prepare(`INSERT INTO shifts(id,site_id,name,planned_minutes,start_time,end_time,crosses_midnight) VALUES(?,?,?,?,?,?,?)`);
      [['Gündüz',450,'06:00','14:00',0],['Akşam',450,'14:00','22:00',0],['Gece',420,'22:00','06:00',1]]
        .forEach(([shiftName, minutes, start, end, crosses]) => addShift.run(id(), siteId, shiftName, minutes, start, end, crosses));
      const addReason = db.prepare('INSERT INTO downtime_reasons(id,site_id,name,active) VALUES(?,?,?,0)');
      ['Arıza','Ayar değişimi','Malzeme bekleme','Kalite kontrol','Operatör bekleme','Planlı bakım']
        .forEach(reason => addReason.run(id(), siteId, reason));
      db.prepare(`INSERT INTO registration_verifications(id,organization_id,site_id,user_id,token_hash,expires_at) VALUES(?,?,?,?,?,?)`)
        .run(verificationId, organizationId, siteId, userId, tokenHash, expiresAt);
    });
    tx.immediate();
    if (production) await sendVerificationEmail(email, adminName, verificationUrl);
    if (req.authRateKey) db.prepare('DELETE FROM auth_rate_limits WHERE rate_key=?').run(req.authRateKey);
    res.status(202).json(production
      ? { ok: true, message: registrationAcceptedMessage }
      : { ok: true, email, delivery: 'preview', verificationUrl, message: 'Yerel prototipte e-posta gönderilmedi; doğrulama bağlantısını açın.' });
  } catch (err) { next(err); }
});
app.post('/api/registration/resend', rateLimitAuth(6, 'registration-resend'), async (req, res, next) => {
  try {
    const email = cleanText(req.body?.email, 200).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Geçerli bir e-posta adresi girin.');
    assertEmailDeliveryConfigured();
    const production = process.env.NODE_ENV === 'production';
    const pending = db.prepare(`SELECT rv.id,rv.organization_id AS organizationId,rv.site_id AS siteId,rv.user_id AS userId,u.name
      FROM registration_verifications rv JOIN users u ON u.id=rv.user_id JOIN organizations o ON o.id=rv.organization_id
      WHERE u.email=? COLLATE NOCASE AND u.active=0 AND o.status='pending' AND rv.used_at IS NULL ORDER BY rv.created_at DESC`).get(email);
    if (!pending) return res.status(202).json({ ok: true, message: 'Eğer bu adres için bekleyen bir kayıt varsa yeni doğrulama yönergeleri gönderilecektir.' });
    const verificationId = id(), token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const verificationUrl = buildVerificationUrl(req, token);
    const tx = db.transaction(() => {
      const current = db.prepare(`SELECT id FROM registration_verifications WHERE id=? AND user_id=? AND used_at IS NULL`).get(pending.id, pending.userId);
      if (!current) throw new HttpError(409, 'Doğrulama bağlantısı aynı anda yenilendi; tekrar deneyin.');
      db.prepare('UPDATE registration_verifications SET used_at=? WHERE id=?').run(nowIso(), pending.id);
      db.prepare(`INSERT INTO registration_verifications(id,organization_id,site_id,user_id,token_hash,expires_at) VALUES(?,?,?,?,?,?)`)
        .run(verificationId, pending.organizationId, pending.siteId, pending.userId, tokenHash, expiresAt);
    });
    tx.immediate();
    if (production) await sendVerificationEmail(email, pending.name, verificationUrl);
    if (req.authRateKey) db.prepare('DELETE FROM auth_rate_limits WHERE rate_key=?').run(req.authRateKey);
    res.status(202).json(production
      ? { ok: true, message: 'Eğer bu adres için bekleyen bir kayıt varsa yeni doğrulama yönergeleri gönderilecektir.' }
      : { ok: true, delivery: 'preview', verificationUrl, message: 'Yerel prototipte e-posta gönderilmedi; yeni doğrulama bağlantısını açın.' });
  } catch (err) { next(err); }
});
app.get('/api/registration/validate', rateLimitAuth(18, 'registration-validate'), (req, res, next) => {
  try {
    const token = cleanText(req.query.token, 128);
    if (token.length < 40) throw new HttpError(400, 'Doğrulama bağlantısı geçersiz veya süresi dolmuş.');
    const registration = registrationByToken(token);
    if (!registration) throw new HttpError(400, 'Doğrulama bağlantısı geçersiz veya süresi dolmuş.');
    res.json({ registration: { email: registration.email, adminName: registration.adminName,
      organizationName: registration.organizationName, siteName: registration.siteName, expiresAt: registration.expiresAt } });
  } catch (err) { next(err); }
});
app.post('/api/registration/verify', rateLimitAuth(8, 'registration-verify'), (req, res, next) => {
  try {
    const token = cleanText(req.body?.token, 128);
    if (token.length < 40) throw new HttpError(400, 'Doğrulama bağlantısı geçersiz veya süresi dolmuş.');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const tx = db.transaction(() => {
      const current = db.prepare(`SELECT rv.id,rv.organization_id AS organizationId,rv.site_id AS siteId,rv.user_id AS userId
        FROM registration_verifications rv JOIN organizations o ON o.id=rv.organization_id JOIN users u ON u.id=rv.user_id
        WHERE rv.token_hash=? AND rv.used_at IS NULL AND rv.expires_at>? AND o.status='pending' AND u.active=0`)
        .get(tokenHash, nowIso());
      if (!current) throw new HttpError(400, 'Doğrulama bağlantısı geçersiz, kullanılmış veya süresi dolmuş.');
      const verifiedAt = nowIso();
      db.prepare(`UPDATE registration_verifications SET used_at=? WHERE id=?`).run(verifiedAt, current.id);
      db.prepare(`UPDATE organizations SET status='active' WHERE id=?`).run(current.organizationId);
      db.prepare('UPDATE sites SET active=1 WHERE id=?').run(current.siteId);
      db.prepare('UPDATE users SET active=1 WHERE id=?').run(current.userId);
      db.prepare('UPDATE role_assignments SET active=1 WHERE user_id=? AND site_id=?').run(current.userId, current.siteId);
      db.prepare('UPDATE machines SET active=1 WHERE site_id=?').run(current.siteId);
      db.prepare('UPDATE products SET active=1 WHERE organization_id=?').run(current.organizationId);
      db.prepare('UPDATE downtime_reasons SET active=1 WHERE site_id=?').run(current.siteId);
      audit({ organizationId: current.organizationId, siteId: current.siteId, userId: current.userId },
        'organization_registration', current.id, 'verify', { status: 'pending' },
        { organizationId: current.organizationId, siteId: current.siteId, userId: current.userId, verifiedAt });
      return current;
    });
    const verified = tx.immediate();
    establishSession(req, verified.userId, verified.siteId, next, res);
  } catch (err) { next(err); }
});
app.post('/api/login', rateLimitAuth(8, 'login'), (req, res, next) => {
  try {
    const email = cleanText(req.body?.email, 200).toLowerCase();
    const password = String(req.body?.password || '');
    const user = db.prepare('SELECT id,email,name,password_hash FROM users WHERE email=? COLLATE NOCASE AND active=1').get(email);
    if (!user || !passwordMatches(password, user.password_hash)) throw new HttpError(401, 'E-posta veya parola hatalı.');
    const first = db.prepare('SELECT site_id FROM role_assignments WHERE user_id=? AND active=1 ORDER BY role').get(user.id);
    if (!first) throw new HttpError(403, 'Bu kullanıcıya tesis erişimi tanımlanmamış.');
    if (db.prepare('SELECT 1 FROM user_mfa WHERE user_id=?').get(user.id)) {
      const challengeToken = crypto.randomBytes(32).toString('base64url');
      const tx = db.transaction(() => {
        db.prepare(`DELETE FROM mfa_login_challenges WHERE user_id=? AND used_at IS NULL`).run(user.id);
        db.prepare(`INSERT INTO mfa_login_challenges(id,user_id,token_hash,expires_at) VALUES(?,?,?,?)`)
          .run(id(), user.id, crypto.createHash('sha256').update(challengeToken).digest('hex'), new Date(Date.now() + 5 * 60 * 1000).toISOString());
        db.prepare('DELETE FROM auth_rate_limits WHERE rate_key=?').run(req.authRateKey);
      });
      tx.immediate();
      const sendChallenge = () => res.status(202).json({ mfaRequired: true, challengeToken, expiresIn: 300 });
      if (req.session?.userId) {
        return req.session.destroy(error => {
          if (error) return next(error);
          res.clearCookie('fabrika.sid', { httpOnly: true, sameSite: sessionCookieSameSite, secure: sessionCookieSecure });
          sendChallenge();
        });
      }
      return sendChallenge();
    }
    req.session.regenerate(err => {
      if (err) return next(err);
      req.session.userId = user.id;
      req.session.siteId = first.site_id;
      req.session.save(saveErr => {
        if (saveErr) return next(saveErr);
        db.prepare('DELETE FROM auth_rate_limits WHERE rate_key=?').run(req.authRateKey);
        const ctx = getContext(req);
        res.json({ user: ctx, ...(previewSessionHeaderEnabled ? { previewSessionToken: req.sessionID } : {}) });
      });
    });
  } catch (err) { next(err); }
});

const passwordResetGenericMessage = 'Eğer bu e-posta etkin bir hesaba aitse parola sıfırlama yönergeleri gönderilecektir.';
app.post('/api/password-reset/request', rateLimitAuth(5, 'password-reset-request'), (req, res, next) => {
  try {
  const email = cleanText(req.body?.email, 200).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Geçerli bir e-posta adresi girin.');
  const production = process.env.NODE_ENV === 'production';
  if (production) assertEmailDeliveryConfigured();
  const user = db.prepare('SELECT id,email,name FROM users WHERE email=? COLLATE NOCASE AND active=1').get(email);
  if (!user) return res.status(202).json({ ok: true, message: passwordResetGenericMessage });

  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const resetId = id();
  const resetAt = nowIso();
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const resetUrl = buildPasswordResetUrl(req, token);
  const tx = db.transaction(() => {
    db.prepare('UPDATE password_reset_tokens SET used_at=? WHERE user_id=? AND used_at IS NULL').run(resetAt, user.id);
    db.prepare(`INSERT INTO password_reset_tokens(id,user_id,token_hash,expires_at) VALUES(?,?,?,?)`)
      .run(resetId, user.id, tokenHash, expiresAt);
  });
  tx.immediate();
  if (production) {
    sendPasswordResetEmail(user.email, user.name, resetUrl)
      .catch(error => console.error('Password reset email delivery failed:', error.message));
    return res.status(202).json({ ok: true, message: passwordResetGenericMessage });
  }
  res.status(202).json({ ok: true, delivery: 'preview', resetUrl, message: passwordResetGenericMessage });
  } catch (error) { next(error); }
});
app.get('/api/password-reset/validate', rateLimitAuth(18, 'password-reset-validate'), (req, res, next) => {
  try {
    const token = cleanText(req.query.token, 128);
    if (token.length < 40 || !passwordResetByToken(token)) throw new HttpError(400, 'Parola sıfırlama bağlantısı geçersiz, kullanılmış veya süresi dolmuş.');
    res.json({ valid: true });
  } catch (error) { next(error); }
});
app.post('/api/password-reset/confirm', rateLimitAuth(8, 'password-reset-confirm'), (req, res, next) => {
  try {
    const token = cleanText(req.body?.token, 128);
    const password = String(req.body?.password || '');
    if (token.length < 40) throw new HttpError(400, 'Parola sıfırlama bağlantısı geçersiz, kullanılmış veya süresi dolmuş.');
    if (password.length < 10 || password.length > 128) throw new HttpError(400, 'Parola 10–128 karakter arasında olmalı.');
    const newHash = passwordHash(password);
    const tx = db.transaction(() => {
      const current = passwordResetByToken(token);
      if (!current) throw new HttpError(400, 'Parola sıfırlama bağlantısı geçersiz, kullanılmış veya süresi dolmuş.');
      const resetAt = nowIso();
      db.prepare('UPDATE users SET password_hash=? WHERE id=? AND active=1').run(newHash, current.userId);
      db.prepare('UPDATE password_reset_tokens SET used_at=? WHERE user_id=? AND used_at IS NULL').run(resetAt, current.userId);
      db.prepare('UPDATE mfa_login_challenges SET used_at=? WHERE user_id=? AND used_at IS NULL').run(resetAt, current.userId);
      const sessions = db.prepare('SELECT sid,session_json FROM web_sessions').all();
      const removeSession = db.prepare('DELETE FROM web_sessions WHERE sid=?');
      for (const session of sessions) {
        try { if (JSON.parse(session.session_json)?.userId === current.userId) removeSession.run(session.sid); }
        catch (_) {}
      }
      const membership = db.prepare(`SELECT organization_id AS organizationId,site_id AS siteId
        FROM role_assignments WHERE user_id=? ORDER BY active DESC,id LIMIT 1`).get(current.userId);
      if (membership) audit({ ...membership, userId: current.userId }, 'user_password', current.userId, 'reset', null, { changedAt: resetAt });
      return current.userId;
    });
    const userId = tx.immediate();
    if (req.session?.userId === userId) {
      return req.session.destroy(error => {
        if (error) return next(error);
        res.json({ ok: true });
      });
    }
    res.json({ ok: true });
  } catch (error) { next(error); }
});
app.get('/api/mfa/status', requireAuth, (req, res) => {
  const mfa = db.prepare('SELECT enabled_at AS enabledAt FROM user_mfa WHERE user_id=?').get(req.ctx.userId);
  const remainingRecoveryCodes = db.prepare('SELECT COUNT(*) AS n FROM user_mfa_recovery_codes WHERE user_id=? AND used_at IS NULL')
    .get(req.ctx.userId).n;
  res.json({ enabled: Boolean(mfa), enabledAt: mfa?.enabledAt || null, remainingRecoveryCodes });
});
app.post('/api/mfa/setup', requireAuth, rateLimitAuth(5, 'mfa-setup'), (req, res, next) => {
  try {
    const password = String(req.body?.password || '');
    const user = db.prepare('SELECT password_hash FROM users WHERE id=? AND active=1').get(req.ctx.userId);
    if (!user || !passwordMatches(password, user.password_hash)) throw new HttpError(401, 'Mevcut parolanız doğrulanamadı.');
    if (db.prepare('SELECT 1 FROM user_mfa WHERE user_id=?').get(req.ctx.userId)) throw new HttpError(409, 'İki aşamalı doğrulama zaten etkin.');
    const secret = base32Encode(crypto.randomBytes(20));
    const encrypted = encryptMfaSecret(secret, req.ctx.userId);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    db.prepare(`INSERT INTO user_mfa_setup(user_id,secret_ciphertext,secret_iv,secret_tag,expires_at)
      VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET secret_ciphertext=excluded.secret_ciphertext,
      secret_iv=excluded.secret_iv,secret_tag=excluded.secret_tag,expires_at=excluded.expires_at,created_at=CURRENT_TIMESTAMP`)
      .run(req.ctx.userId, encrypted.secret_ciphertext, encrypted.secret_iv, encrypted.secret_tag, expiresAt);
    db.prepare('DELETE FROM auth_rate_limits WHERE rate_key=?').run(req.authRateKey);
    res.json({ secret, otpauthUrl: getTotpUri(secret, req.ctx.email), expiresAt });
  } catch (error) { next(error); }
});
app.post('/api/mfa/enable', requireAuth, rateLimitAuth(5, 'mfa-enable'), (req, res, next) => {
  try {
    const code = cleanText(req.body?.code, 40);
    const recoveryCodes = createRecoveryCodes();
    const tx = db.transaction(() => {
      if (db.prepare('SELECT 1 FROM user_mfa WHERE user_id=?').get(req.ctx.userId)) throw new HttpError(409, 'İki aşamalı doğrulama zaten etkin.');
      const setup = db.prepare(`SELECT * FROM user_mfa_setup WHERE user_id=? AND expires_at>?`).get(req.ctx.userId, nowIso());
      if (!setup) throw new HttpError(400, 'MFA kurulumu süresi dolmuş; kurulumu yeniden başlatın.');
      const { secret } = decryptMfaSecret(setup, req.ctx.userId);
      const step = matchingTotpStep(secret, code);
      if (step == null) throw new HttpError(400, 'Doğrulama kodu geçersiz veya süresi dolmuş.');
      const encrypted = encryptMfaSecret(secret, req.ctx.userId);
      db.prepare(`INSERT INTO user_mfa(user_id,secret_ciphertext,secret_iv,secret_tag,enabled_at,last_used_step)
        VALUES(?,?,?,?,?,?)`).run(req.ctx.userId, encrypted.secret_ciphertext, encrypted.secret_iv, encrypted.secret_tag, nowIso(), step);
      const addRecovery = db.prepare('INSERT INTO user_mfa_recovery_codes(user_id,code_hash) VALUES(?,?)');
      recoveryCodes.forEach(recoveryCode => addRecovery.run(req.ctx.userId, hashRecoveryCode(recoveryCode)));
      db.prepare('DELETE FROM user_mfa_setup WHERE user_id=?').run(req.ctx.userId);
      audit(req.ctx, 'user_mfa', req.ctx.userId, 'enable', null, { recoveryCodeCount: recoveryCodes.length });
    });
    tx.immediate();
    db.prepare('DELETE FROM auth_rate_limits WHERE rate_key=?').run(req.authRateKey);
    res.json({ ok: true, recoveryCodes });
  } catch (error) { next(error); }
});
app.post('/api/mfa/disable', requireAuth, rateLimitAuth(5, 'mfa-disable'), (req, res, next) => {
  try {
    const password = String(req.body?.password || '');
    const code = cleanText(req.body?.code, 40);
    const user = db.prepare('SELECT password_hash FROM users WHERE id=? AND active=1').get(req.ctx.userId);
    if (!user || !passwordMatches(password, user.password_hash)) throw new HttpError(401, 'Mevcut parolanız doğrulanamadı.');
    const tx = db.transaction(() => {
      const mfa = db.prepare('SELECT * FROM user_mfa WHERE user_id=?').get(req.ctx.userId);
      if (!mfa) throw new HttpError(409, 'İki aşamalı doğrulama etkin değil.');
      const { secret } = decryptMfaSecret(mfa, req.ctx.userId);
      const step = matchingTotpStep(secret, code, Date.now(), mfa.last_used_step);
      let accepted = step != null;
      if (accepted) db.prepare('UPDATE user_mfa SET last_used_step=? WHERE user_id=?').run(step, req.ctx.userId);
      else {
        const normalized = normalizeRecoveryCode(code);
        if (normalized.length === 16) {
          const recovery = db.prepare(`SELECT code_hash FROM user_mfa_recovery_codes
            WHERE user_id=? AND code_hash=? AND used_at IS NULL`).get(req.ctx.userId, hashRecoveryCode(normalized));
          if (recovery) accepted = true;
        }
      }
      if (!accepted) throw new HttpError(401, 'Doğrulama kodu geçersiz.');
      const disabledAt = nowIso();
      db.prepare('DELETE FROM user_mfa_recovery_codes WHERE user_id=?').run(req.ctx.userId);
      db.prepare('DELETE FROM user_mfa_setup WHERE user_id=?').run(req.ctx.userId);
      db.prepare('DELETE FROM user_mfa WHERE user_id=?').run(req.ctx.userId);
      audit(req.ctx, 'user_mfa', req.ctx.userId, 'disable', { enabled: true }, { disabledAt });
    });
    tx.immediate();
    db.prepare('DELETE FROM auth_rate_limits WHERE rate_key=?').run(req.authRateKey);
    res.json({ ok: true });
  } catch (error) { next(error); }
});
app.post('/api/mfa/login', rateLimitAuth(8, 'mfa-login'), (req, res, next) => {
  try {
    const challengeToken = cleanText(req.body?.challengeToken, 128);
    const code = cleanText(req.body?.code, 40);
    if (challengeToken.length < 40) throw new HttpError(400, 'Oturum doğrulama isteği geçersiz veya süresi dolmuş.');
    let authenticatedUserId = null;
    const tx = db.transaction(() => {
      const challenge = db.prepare(`SELECT * FROM mfa_login_challenges WHERE token_hash=? AND used_at IS NULL
        AND expires_at>? AND attempts<5`).get(crypto.createHash('sha256').update(challengeToken).digest('hex'), nowIso());
      if (!challenge) throw new HttpError(400, 'Oturum doğrulama isteği geçersiz veya süresi dolmuş.');
      const mfa = db.prepare('SELECT * FROM user_mfa WHERE user_id=?').get(challenge.user_id);
      const user = db.prepare('SELECT 1 FROM users WHERE id=? AND active=1').get(challenge.user_id);
      if (!mfa || !user) {
        db.prepare('UPDATE mfa_login_challenges SET used_at=? WHERE id=?').run(nowIso(), challenge.id);
        return;
      }
      const { secret, legacy } = decryptMfaSecret(mfa, challenge.user_id);
      const step = matchingTotpStep(secret, code, Date.now(), mfa.last_used_step);
      let accepted = step != null;
      if (!accepted) {
        const normalized = normalizeRecoveryCode(code);
        if (normalized.length === 16) {
          const recovery = db.prepare(`SELECT code_hash FROM user_mfa_recovery_codes
            WHERE user_id=? AND code_hash=? AND used_at IS NULL`).get(challenge.user_id, hashRecoveryCode(normalized));
          if (recovery) {
            db.prepare('UPDATE user_mfa_recovery_codes SET used_at=? WHERE user_id=? AND code_hash=? AND used_at IS NULL')
              .run(nowIso(), challenge.user_id, recovery.code_hash);
            accepted = true;
          }
        }
      }
      if (!accepted) {
        const attempts = challenge.attempts + 1;
        db.prepare('UPDATE mfa_login_challenges SET attempts=?,used_at=CASE WHEN ?>=5 THEN ? ELSE used_at END WHERE id=?')
          .run(attempts, attempts, nowIso(), challenge.id);
        return;
      }
      if (legacy) {
        const encrypted = encryptMfaSecret(secret, challenge.user_id);
        if (step != null) {
          db.prepare(`UPDATE user_mfa SET secret_ciphertext=?,secret_iv=?,secret_tag=?,last_used_step=? WHERE user_id=?`)
            .run(encrypted.secret_ciphertext, encrypted.secret_iv, encrypted.secret_tag, step, challenge.user_id);
        } else {
          db.prepare('UPDATE user_mfa SET secret_ciphertext=?,secret_iv=?,secret_tag=? WHERE user_id=?')
            .run(encrypted.secret_ciphertext, encrypted.secret_iv, encrypted.secret_tag, challenge.user_id);
        }
      } else if (step != null) {
        db.prepare('UPDATE user_mfa SET last_used_step=? WHERE user_id=?').run(step, challenge.user_id);
      }
      db.prepare('UPDATE mfa_login_challenges SET used_at=? WHERE id=?').run(nowIso(), challenge.id);
      authenticatedUserId = challenge.user_id;
    });
    tx.immediate();
    if (!authenticatedUserId) throw new HttpError(401, 'Doğrulama kodu geçersiz.');
    const first = db.prepare('SELECT site_id FROM role_assignments WHERE user_id=? AND active=1 ORDER BY role').get(authenticatedUserId);
    if (!first) throw new HttpError(403, 'Bu kullanıcıya tesis erişimi tanımlanmamış.');
    establishSession(req, authenticatedUserId, first.site_id, next, res);
  } catch (error) { next(error); }
});

function invitationByToken(token) {
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  return db.prepare(`SELECT i.*,s.name AS site_name,o.name AS organization_name FROM user_invitations i
    JOIN sites s ON s.id=i.site_id JOIN organizations o ON o.id=i.organization_id
    WHERE i.token_hash=? AND i.used_at IS NULL AND i.expires_at>? AND s.active=1 AND o.status='active'`).get(tokenHash, nowIso());
}
function establishSession(req, userId, siteId, next, res) {
  req.session.regenerate(err => {
    if (err) return next(err);
    req.session.userId = userId;
    req.session.siteId = siteId;
    req.session.save(saveErr => {
      if (saveErr) return next(saveErr);
      if (req.authRateKey) db.prepare('DELETE FROM auth_rate_limits WHERE rate_key=?').run(req.authRateKey);
      res.json({ user: getContext(req), ...(previewSessionHeaderEnabled ? { previewSessionToken: req.sessionID } : {}) });
    });
  });
}
app.get('/api/invitations/validate', rateLimitAuth(24, 'invite-validate'), (req, res, next) => {
  try {
    const token = cleanText(req.query.token, 128);
    if (token.length < 40) throw new HttpError(400, 'Davet bağlantısı geçersiz veya süresi dolmuş.');
    const invitation = invitationByToken(token);
    if (!invitation) throw new HttpError(400, 'Davet bağlantısı geçersiz veya süresi dolmuş.');
    const account = db.prepare('SELECT active FROM users WHERE email=? COLLATE NOCASE').get(invitation.email);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ invitation: { email: invitation.email, role: invitation.role, siteName: invitation.site_name,
      organizationName: invitation.organization_name, expiresAt: invitation.expires_at,
      accountExists: Boolean(account), accountActive: Boolean(account?.active) } });
  } catch (err) { next(err); }
});
app.post('/api/invitations/accept-existing', rateLimitAuth(8, 'invite-accept-existing'), requireAuth, (req, res, next) => {
  try {
    const token = cleanText(req.body?.token, 128);
    if (token.length < 40) throw new HttpError(400, 'Davet bağlantısı geçersiz veya süresi dolmuş.');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const tx = db.transaction(() => {
      const current = db.prepare(`SELECT i.* FROM user_invitations i JOIN sites s ON s.id=i.site_id
        JOIN organizations o ON o.id=i.organization_id WHERE i.token_hash=? AND i.used_at IS NULL AND i.expires_at>?
        AND s.active=1 AND o.status='active'`).get(tokenHash, nowIso());
      if (!current) throw new HttpError(400, 'Davet bağlantısı geçersiz, kullanılmış veya süresi dolmuş.');
      if (String(current.email).toLowerCase() !== String(req.ctx.email).toLowerCase()) {
        throw new HttpError(403, 'Bu davet yalnızca oturum açmış hesapla eşleşen e-posta adresine kabul edilebilir.');
      }
      const member = db.prepare('SELECT id FROM users WHERE id=? AND email=? COLLATE NOCASE AND active=1')
        .get(req.ctx.userId, current.email);
      if (!member) throw new HttpError(403, 'Etkin hesap doğrulanamadı.');
      const duplicate = db.prepare(`SELECT id FROM role_assignments WHERE site_id=? AND user_id=? AND role=? AND active=1
        AND COALESCE(machine_id,'')=COALESCE(?,'')`).get(current.site_id, req.ctx.userId, current.role, current.machine_id);
      if (!duplicate) {
        const inactive = db.prepare(`SELECT id FROM role_assignments WHERE site_id=? AND user_id=? AND role=? AND active=0
          AND COALESCE(machine_id,'')=COALESCE(?,'') ORDER BY id LIMIT 1`).get(current.site_id, req.ctx.userId, current.role, current.machine_id);
        if (inactive) db.prepare('UPDATE role_assignments SET active=1 WHERE id=?').run(inactive.id);
        else db.prepare(`INSERT INTO role_assignments(id,organization_id,site_id,user_id,role,machine_id) VALUES(?,?,?,?,?,?)`)
          .run(id(), current.organization_id, current.site_id, req.ctx.userId, current.role, current.machine_id);
      }
      db.prepare('UPDATE user_invitations SET used_at=? WHERE id=? AND used_at IS NULL').run(nowIso(), current.id);
      audit({ organizationId: current.organization_id, siteId: current.site_id, userId: req.ctx.userId },
        'user_invitation', current.id, 'accept', { email: current.email, role: current.role },
        { userId: req.ctx.userId, existingAccount: true, alreadyMember: Boolean(duplicate) });
      return { siteId: current.site_id, alreadyMember: Boolean(duplicate), userId: req.ctx.userId };
    });
    const accepted = tx.immediate();
    establishSession(req, accepted.userId, accepted.siteId, next, res);
  } catch (err) { next(err); }
});
app.post('/api/invitations/accept', rateLimitAuth(8, 'invite-accept'), (req, res, next) => {
  try {
    const token = cleanText(req.body?.token, 128);
    const name = cleanText(req.body?.name, 150);
    const password = String(req.body?.password || '');
    if (token.length < 40) throw new HttpError(400, 'Davet bağlantısı geçersiz veya süresi dolmuş.');
    if (name.length < 2) throw new HttpError(400, 'Adınızı girin.');
    if (password.length < 10) throw new HttpError(400, 'Parola en az 10 karakter olmalı.');
    const invitation = invitationByToken(token);
    if (!invitation) throw new HttpError(400, 'Davet bağlantısı geçersiz veya süresi dolmuş.');
    if (db.prepare('SELECT 1 FROM users WHERE email=? COLLATE NOCASE').get(invitation.email)) throw new HttpError(409, 'Bu e-posta ile bir hesap zaten bulunuyor.');
    const userId = id();
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const tx = db.transaction(() => {
      const current = db.prepare(`SELECT i.* FROM user_invitations i JOIN sites s ON s.id=i.site_id
        JOIN organizations o ON o.id=i.organization_id WHERE i.id=? AND i.token_hash=? AND i.used_at IS NULL
        AND i.expires_at>? AND s.active=1 AND o.status='active'`).get(invitation.id, tokenHash, nowIso());
      if (!current) throw new HttpError(409, 'Davet bağlantısı kullanılmış veya süresi dolmuş.');
      db.prepare('INSERT INTO users(id,email,name,password_hash) VALUES(?,?,?,?)')
        .run(userId, current.email, name, passwordHash(password));
      db.prepare('INSERT INTO role_assignments(id,organization_id,site_id,user_id,role,machine_id) VALUES(?,?,?,?,?,?)')
        .run(id(), current.organization_id, current.site_id, userId, current.role, current.machine_id);
      db.prepare('UPDATE user_invitations SET used_at=? WHERE id=?').run(nowIso(), current.id);
      audit({ organizationId: current.organization_id, siteId: current.site_id, userId },
        'user_invitation', current.id, 'accept', { email: current.email, role: current.role }, { newUserId: userId });
      return current.site_id;
    });
    const siteId = tx.immediate();
    establishSession(req, userId, siteId, next, res);
  } catch (err) { next(err); }
});

function requireAuth(req, res, next) {
  const ctx = getContext(req);
  if (!ctx) return res.status(401).json({ error: 'Oturum açmanız gerekiyor.' });
  req.ctx = ctx;
  next();
}
function requireLevel(minRole) {
  return (req, res, next) => {
    if ((roleLevel[req.ctx.role] ?? -1) < roleLevel[minRole]) return res.status(403).json({ error: 'Bu işlem için yetkiniz yok.' });
    next();
  };
}
app.use('/api', (req, res, next) => {
  if (req.path === '/login' || req.path === '/health' || req.path === '/register'
    || req.path === '/registration/resend' || req.path === '/registration/validate' || req.path === '/registration/verify'
    || req.path === '/invitations/validate' || req.path === '/invitations/accept'
    || req.path === '/password-reset/request' || req.path === '/password-reset/validate' || req.path === '/password-reset/confirm'
    || req.path === '/mfa/login') return next();
  return requireAuth(req, res, next);
});

app.get('/api/me', (req, res) => res.json({ user: req.ctx }));
app.post('/api/logout', (req, res, next) => req.session.destroy(err => {
  if (err) return next(err);
  res.clearCookie('fabrika.sid', { httpOnly: true, sameSite: sessionCookieSameSite, secure: sessionCookieSecure });
  res.json({ ok: true });
}));
app.post('/api/select-site', (req, res, next) => {
  const siteId = cleanText(req.body?.siteId, 100);
  const target = db.prepare(`SELECT s.organization_id AS organizationId FROM sites s JOIN organizations o ON o.id=s.organization_id
    WHERE s.id=? AND s.active=1 AND o.status='active'`).get(siteId);
  const canAccess = target && db.prepare(`SELECT 1 FROM role_assignments WHERE user_id=? AND site_id=? AND active=1
    UNION ALL SELECT 1 FROM role_assignments WHERE user_id=? AND organization_id=? AND role='admin' AND active=1 LIMIT 1`)
    .get(req.ctx.userId, siteId, req.ctx.userId, target.organizationId);
  if (!canAccess) return next(new HttpError(403, 'Bu tesise erişim yetkiniz yok.'));
  req.session.siteId = siteId;
  res.json({ user: getContext(req) });
});
app.get('/api/sites', requireLevel('admin'), (req, res) => {
  const sites = db.prepare(`SELECT s.id,s.name,s.timezone,s.industry_template AS industryTemplate,s.oee_target AS oeeTarget,s.active,
      (SELECT COUNT(*) FROM machines m WHERE m.site_id=s.id AND m.active=1) AS machineCount,
      (SELECT COUNT(DISTINCT ra.user_id) FROM role_assignments ra WHERE ra.site_id=s.id AND ra.active=1) AS userCount
    FROM sites s WHERE s.organization_id=? ORDER BY s.name`).all(req.ctx.organizationId);
  res.json({ sites });
});
app.patch('/api/site-settings', requireLevel('admin'), (req, res, next) => {
  try {
    const oeeTarget = Number(req.body?.oeeTarget);
    if (!Number.isFinite(oeeTarget) || oeeTarget < 0.01 || oeeTarget > 1) {
      throw new HttpError(400, 'OEE hedefi yüzde 1 ile yüzde 100 arasında olmalı.');
    }
    const before = db.prepare('SELECT oee_target AS oeeTarget FROM sites WHERE id=? AND organization_id=?')
      .get(req.ctx.siteId, req.ctx.organizationId);
    if (!before) throw new HttpError(404, 'Tesis bulunamadı.');
    const tx = db.transaction(() => {
      if (Number(before.oeeTarget) !== oeeTarget) {
        db.prepare('UPDATE sites SET oee_target=? WHERE id=? AND organization_id=?')
          .run(oeeTarget, req.ctx.siteId, req.ctx.organizationId);
        audit(req.ctx, 'site', req.ctx.siteId, 'update_oee_target', before, { oeeTarget });
      }
    });
    tx.immediate();
    res.json({ site: { id: req.ctx.siteId, oeeTarget } });
  } catch (err) { next(err); }
});
app.patch('/api/organization-settings', requireLevel('admin'), (req, res, next) => {
  try {
    const rawName = String(req.body?.name ?? '').trim();
    const name = cleanText(rawName, 160);
    if (rawName.length > 160 || name.length < 2
      || [...rawName].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
      throw new HttpError(400, 'Firma adı 2–160 karakter olmalı ve satır kontrol karakteri içermemeli.');
    }
    const before = db.prepare("SELECT name FROM organizations WHERE id=? AND status='active'").get(req.ctx.organizationId);
    if (!before) throw new HttpError(404, 'Firma bulunamadı.');
    const tx = db.transaction(() => {
      if (before.name !== name) {
        db.prepare('UPDATE organizations SET name=? WHERE id=?').run(name, req.ctx.organizationId);
        audit(req.ctx, 'organization', req.ctx.organizationId, 'update_name', before, { name });
      }
    });
    tx.immediate();
    res.json({ organization: { id: req.ctx.organizationId, name } });
  } catch (err) { next(err); }
});
app.post('/api/sites', requireLevel('admin'), (req, res, next) => {
  try {
    const name = cleanText(req.body?.name, 150);
    const timezone = cleanText(req.body?.timezone || 'Europe/Istanbul', 80);
    const industryTemplate = cleanText(req.body?.industryTemplate, 40);
    const machineCode = cleanText(req.body?.machineCode, 30).toUpperCase();
    const machineName = cleanText(req.body?.machineName, 150);
    const lineName = cleanText(req.body?.lineName, 100);
    if (name.length < 2) throw new HttpError(400, 'Tesis adı en az 2 karakter olmalı.');
    if (!['general','mixed_discrete','plastics','packaging','cnc_metal'].includes(industryTemplate)) throw new HttpError(400, 'Geçerli bir üretim profili seçin.');
    try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date()); }
    catch (_) { throw new HttpError(400, 'Geçerli bir saat dilimi seçin.'); }
    if (!/^[A-Z0-9_-]{2,30}$/.test(machineCode)) throw new HttpError(400, 'Makine kodu 2–30 karakter; harf, sayı, tire ve alt çizgi içerebilir.');
    if (machineName.length < 2) throw new HttpError(400, 'İlk makine için en az 2 karakterli ad girin.');
    const siteId = id(), machineId = id(), createdAt = nowIso();
    const tx = db.transaction(() => {
      db.prepare('INSERT INTO sites(id,organization_id,name,timezone,industry_template) VALUES(?,?,?,?,?)')
        .run(siteId, req.ctx.organizationId, name, timezone, industryTemplate);
      db.prepare('INSERT INTO role_assignments(id,organization_id,site_id,user_id,role) VALUES(?,?,?,?,?)')
        .run(id(), req.ctx.organizationId, siteId, req.ctx.userId, 'admin');
      db.prepare('INSERT INTO machines(id,site_id,code,name,line_name) VALUES(?,?,?,?,?)')
        .run(machineId, siteId, machineCode, machineName, lineName);
      const addShift = db.prepare(`INSERT INTO shifts(id,site_id,name,planned_minutes,start_time,end_time,crosses_midnight) VALUES(?,?,?,?,?,?,?)`);
      [['Gündüz',450,'06:00','14:00',0],['Akşam',450,'14:00','22:00',0],['Gece',420,'22:00','06:00',1]]
        .forEach(([shiftName, minutes, start, end, crosses]) => addShift.run(id(), siteId, shiftName, minutes, start, end, crosses));
      const addReason = db.prepare('INSERT INTO downtime_reasons(id,site_id,name) VALUES(?,?,?)');
      ['Arıza','Ayar değişimi','Malzeme bekleme','Kalite kontrol','Operatör bekleme','Planlı bakım']
        .forEach(reason => addReason.run(id(), siteId, reason));
      const siteContext = { organizationId: req.ctx.organizationId, siteId, userId: req.ctx.userId };
      audit(siteContext, 'site', siteId, 'create', null, { name, timezone, industryTemplate });
      audit(siteContext, 'machine', machineId, 'create', null, { code: machineCode, name: machineName, lineName });
    });
    tx.immediate();
    res.status(201).json({ site: { id: siteId, name, timezone, industryTemplate, oeeTarget: 0.75, machineCount: 1, userCount: 1 }, user: getContext(req) });
  } catch (err) { next(err); }
});
app.get('/api/users', requireLevel('admin'), (req, res) => {
  const users = db.prepare(`SELECT ra.id AS assignmentId,u.id,u.email,u.name,u.active,ra.role,ra.machine_id AS machineId,m.name AS machineName
    FROM role_assignments ra JOIN users u ON u.id=ra.user_id LEFT JOIN machines m ON m.id=ra.machine_id
    WHERE ra.organization_id=? AND ra.site_id=? AND ra.active=1 ORDER BY u.name,ra.role`)
    .all(req.ctx.organizationId, req.ctx.siteId);
  const organizationUsers = db.prepare(`SELECT DISTINCT u.id,u.email,u.name,u.active FROM users u
    JOIN role_assignments ra ON ra.user_id=u.id WHERE ra.organization_id=? AND ra.active=1 AND u.active=1 ORDER BY u.name`)
    .all(req.ctx.organizationId);
  const invitations = db.prepare(`SELECT id,email,role,machine_id AS machineId,expires_at AS expiresAt,created_at AS createdAt
    FROM user_invitations WHERE organization_id=? AND site_id=? AND used_at IS NULL AND expires_at>? ORDER BY created_at DESC`)
    .all(req.ctx.organizationId, req.ctx.siteId, nowIso());
  res.json({ users, organizationUsers, invitations });
});
app.post('/api/site-members', requireLevel('admin'), (req, res, next) => {
  try {
    const userId = cleanText(req.body?.userId, 100);
    const role = cleanText(req.body?.role, 30);
    const machineId = cleanText(req.body?.machineId, 100) || null;
    if (!['admin','supervisor','operator','viewer'].includes(role)) throw new HttpError(400, 'Geçerli bir tesis rolü seçin.');
    if (role === 'admin' && machineId) throw new HttpError(400, 'Yönetici erişimi tesis genelindedir; makine kapsamı seçmeyin.');
    const user = db.prepare(`SELECT u.id,u.email,u.name FROM users u WHERE u.id=? AND u.active=1 AND EXISTS
      (SELECT 1 FROM role_assignments ra WHERE ra.user_id=u.id AND ra.organization_id=? AND ra.active=1)`)
      .get(userId, req.ctx.organizationId);
    if (!user) throw new HttpError(404, 'Etkin firma kullanıcısı bulunamadı; yeni kullanıcı için davet gönderin.');
    if (machineId && !db.prepare('SELECT 1 FROM machines WHERE id=? AND site_id=? AND active=1').get(machineId, req.ctx.siteId)) throw new HttpError(400, 'Makine bu tesiste bulunamadı.');
    const proposedAssignmentId = id(), createdAt = nowIso();
    let assignmentId;
    const tx = db.transaction(() => {
      if (db.prepare(`SELECT 1 FROM role_assignments WHERE user_id=? AND site_id=? AND role=? AND active=1
        AND COALESCE(machine_id,'')=COALESCE(?,'')`).get(user.id, req.ctx.siteId, role, machineId)) {
        throw new HttpError(409, 'Bu kullanıcıya aynı rol ve makine kapsamı zaten atanmış.');
      }
      const inactive = db.prepare(`SELECT id FROM role_assignments WHERE user_id=? AND site_id=? AND role=? AND active=0
        AND COALESCE(machine_id,'')=COALESCE(?,'') ORDER BY id LIMIT 1`).get(user.id, req.ctx.siteId, role, machineId);
      assignmentId = inactive?.id || proposedAssignmentId;
      if (inactive) db.prepare('UPDATE role_assignments SET active=1 WHERE id=?').run(assignmentId);
      else db.prepare(`INSERT INTO role_assignments(id,organization_id,site_id,user_id,role,machine_id) VALUES(?,?,?,?,?,?)`)
        .run(assignmentId, req.ctx.organizationId, req.ctx.siteId, user.id, role, machineId);
      audit(req.ctx, 'site_membership', assignmentId, 'assign', inactive || null, { userId: user.id, email: user.email, role, machineId, active: true });
    });
    tx.immediate();
    res.status(201).json({ assignment: { id: assignmentId, userId: user.id, email: user.email, name: user.name, role, machineId, createdAt } });
  } catch (err) { next(err); }
});
app.delete('/api/site-members/:id', requireLevel('admin'), (req, res, next) => {
  try {
    const assignmentId = cleanText(req.params.id, 100);
    const tx = db.transaction(() => {
      const assignment = db.prepare(`SELECT ra.id,ra.user_id AS userId,ra.role,ra.machine_id AS machineId,u.email,u.name
        FROM role_assignments ra JOIN users u ON u.id=ra.user_id
        WHERE ra.id=? AND ra.organization_id=? AND ra.site_id=? AND ra.active=1`)
        .get(assignmentId, req.ctx.organizationId, req.ctx.siteId);
      if (!assignment) throw new HttpError(404, 'Etkin tesis rolü bulunamadı.');
      if (assignment.role === 'admin') {
        const count = db.prepare(`SELECT COUNT(*) AS n FROM role_assignments WHERE organization_id=? AND site_id=? AND role='admin' AND active=1`)
          .get(req.ctx.organizationId, req.ctx.siteId).n;
        if (count <= 1) throw new HttpError(409, 'Tesisin en az bir etkin yöneticisi olmalı.');
      }
      db.prepare('UPDATE role_assignments SET active=0 WHERE id=?').run(assignmentId);
      audit(req.ctx, 'site_membership', assignmentId, 'revoke', assignment, null);
    });
    tx.immediate();
    res.json({ ok: true });
  } catch (err) { next(err); }
});
app.post('/api/invitations', requireLevel('admin'), async (req, res, next) => {
  try {
    const email = cleanText(req.body?.email, 200).toLowerCase();
    const role = cleanText(req.body?.role, 30);
    const machineId = cleanText(req.body?.machineId, 100) || null;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Geçerli bir e-posta adresi girin.');
    if (!['operator','supervisor','viewer'].includes(role)) throw new HttpError(400, 'Bu rolde davet gönderilemez.');
    assertEmailDeliveryConfigured();
    if (machineId && !db.prepare('SELECT 1 FROM machines WHERE id=? AND site_id=? AND active=1').get(machineId, req.ctx.siteId)) throw new HttpError(400, 'Makine bu tesiste bulunamadı.');
    const inviteId = id(), token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const createdAt = nowIso(), expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
    const inviteUrl = buildTokenUrl(req, 'invite', token);
    const production = process.env.NODE_ENV === 'production';
    const tx = db.transaction(() => {
      db.prepare(`UPDATE user_invitations SET used_at=? WHERE site_id=? AND email=? COLLATE NOCASE AND used_at IS NULL AND expires_at<=?`)
        .run(createdAt, req.ctx.siteId, email, createdAt);
      if (db.prepare(`SELECT 1 FROM user_invitations WHERE site_id=? AND email=? COLLATE NOCASE AND used_at IS NULL AND expires_at>?`)
        .get(req.ctx.siteId, email, createdAt)) throw new HttpError(409, 'Bu e-posta için bekleyen bir davet zaten var.');
      db.prepare(`INSERT INTO user_invitations(id,organization_id,site_id,email,role,machine_id,token_hash,expires_at,created_by)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(inviteId, req.ctx.organizationId, req.ctx.siteId, email, role, machineId, tokenHash, expiresAt, req.ctx.userId);
      audit(req.ctx, 'user_invitation', inviteId, 'create', null, { email, role, machineId, expiresAt });
    });
    tx.immediate();
    if (production) await sendInvitationEmail(email, req.ctx.organizationName, req.ctx.siteName, role, inviteUrl);
    res.status(201).json({ delivery: production ? 'email' : 'preview', invitation: {
      id: inviteId, email, role, machineId, expiresAt, ...(production ? {} : { inviteUrl }),
    } });
  } catch (err) { next(err); }
});
app.post('/api/invitations/:id/resend', rateLimitAuth(6, 'invite-resend'), requireAuth, requireLevel('admin'), async (req, res, next) => {
  try {
    assertEmailDeliveryConfigured();
    const invitationId = cleanText(req.params.id, 100);
    const current = db.prepare(`SELECT id,email,role,machine_id AS machineId FROM user_invitations
      WHERE id=? AND organization_id=? AND site_id=? AND used_at IS NULL`).get(invitationId, req.ctx.organizationId, req.ctx.siteId);
    if (!current) throw new HttpError(404, 'Bekleyen davet bulunamadı.');
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const inviteUrl = buildTokenUrl(req, 'invite', token);
    const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
    const production = process.env.NODE_ENV === 'production';
    const tx = db.transaction(() => {
      const fresh = db.prepare(`SELECT id,email,role,machine_id AS machineId,token_hash AS tokenHash,expires_at AS expiresAt
        FROM user_invitations WHERE id=? AND organization_id=? AND site_id=? AND used_at IS NULL`).get(invitationId, req.ctx.organizationId, req.ctx.siteId);
      if (!fresh) throw new HttpError(409, 'Davet aynı anda kabul edildi veya iptal edildi.');
      db.prepare('UPDATE user_invitations SET token_hash=?,expires_at=? WHERE id=?').run(tokenHash, expiresAt, invitationId);
      audit(req.ctx, 'user_invitation', invitationId, 'resend', fresh, { email: current.email, role: current.role, expiresAt });
    });
    tx.immediate();
    if (production) await sendInvitationEmail(current.email, req.ctx.organizationName, req.ctx.siteName, current.role, inviteUrl);
    db.prepare('DELETE FROM auth_rate_limits WHERE rate_key=?').run(req.authRateKey);
    res.json({ delivery: production ? 'email' : 'preview', invitation: {
      id: invitationId, email: current.email, role: current.role, machineId: current.machineId, expiresAt,
      ...(production ? {} : { inviteUrl }),
    } });
  } catch (err) { next(err); }
});
app.delete('/api/invitations/:id', requireLevel('admin'), (req, res, next) => {
  try {
    const invitationId = cleanText(req.params.id, 100);
    const tx = db.transaction(() => {
      const invitation = db.prepare(`SELECT id,email,role FROM user_invitations WHERE id=? AND site_id=? AND used_at IS NULL`)
        .get(invitationId, req.ctx.siteId);
      if (!invitation) throw new HttpError(404, 'Bekleyen davet bulunamadı.');
      db.prepare('UPDATE user_invitations SET used_at=? WHERE id=?').run(nowIso(), invitation.id);
      audit(req.ctx, 'user_invitation', invitation.id, 'revoke', invitation, null);
    });
    tx.immediate();
    res.json({ ok: true });
  } catch (err) { next(err); }
});

const definitionTypes = new Set(['machines', 'products', 'shifts', 'reasons']);
function requireDefinitionType(value) {
  if (!definitionTypes.has(value)) throw new HttpError(404, 'Tanım türü bulunamadı.');
  return value;
}
function parseDefinitionBoolean(value, fallback = 1) {
  if (value === undefined) return fallback;
  if (value === true || value === 1 || String(value).toLowerCase() === 'true' || String(value) === '1' || String(value).toLowerCase() === 'on') return 1;
  if (value === false || value === 0 || String(value).toLowerCase() === 'false' || String(value) === '0' || String(value).toLowerCase() === 'off') return 0;
  throw new HttpError(400, 'Etkinlik durumu geçersiz.');
}
function normalizeDefinition(type, input) {
  const active = parseDefinitionBoolean(input.active, 1);
  if (type === 'machines') {
    const code = cleanText(input.code, 30).toUpperCase();
    const name = cleanText(input.name, 150);
    const lineName = cleanText(input.lineName, 100);
    if (!/^[A-Z0-9_-]{2,30}$/.test(code) || name.length < 2) throw new HttpError(400, 'Makine kodu 2–30 karakter olmalı; ad en az 2 karakter olmalı.');
    return { code, name, lineName, active };
  }
  if (type === 'products') {
    const code = cleanText(input.code, 30).toUpperCase();
    const name = cleanText(input.name, 150);
    const unit = cleanText(input.unit, 20);
    const defaultIdealCycleSec = Number(input.defaultIdealCycleSec);
    if (!/^[A-Z0-9_-]{2,30}$/.test(code) || name.length < 2 || !unit
      || !Number.isFinite(defaultIdealCycleSec) || defaultIdealCycleSec <= 0 || defaultIdealCycleSec > 86400) {
      throw new HttpError(400, 'Ürün kodu, adı, ölçü birimi ve 0–86400 saniye arasında ideal çevrim girin.');
    }
    return { code, name, unit, defaultIdealCycleSec, active };
  }
  if (type === 'shifts') {
    const name = cleanText(input.name, 100);
    const plannedMinutes = Number(input.plannedMinutes);
    const startTime = cleanText(input.startTime, 5) || null;
    const endTime = cleanText(input.endTime, 5) || null;
    const crossesMidnight = parseDefinitionBoolean(input.crossesMidnight, 0);
    if (name.length < 2 || !Number.isFinite(plannedMinutes) || plannedMinutes <= 0 || plannedMinutes > 1440) {
      throw new HttpError(400, 'Vardiya adı en az 2 karakter, planlı süre ise 0–1440 dakika arasında olmalı.');
    }
    if (Boolean(startTime) !== Boolean(endTime)) throw new HttpError(400, 'Başlangıç ve bitiş saatlerinin ikisi de girilmeli veya boş bırakılmalı.');
    if (startTime && (!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime))) {
      throw new HttpError(400, 'Vardiya saatlerini SS:DD biçiminde girin.');
    }
    if (startTime && (startTime === endTime || (endTime < startTime) !== Boolean(crossesMidnight))) {
      throw new HttpError(400, 'Gece yarısını geçme seçimi başlangıç ve bitiş saatleriyle uyuşmuyor.');
    }
    return { name, plannedMinutes, startTime, endTime, crossesMidnight, active };
  }
  const name = cleanText(input.name, 100);
  if (name.length < 2) throw new HttpError(400, 'Duruş nedeni en az 2 karakter olmalı.');
  return { name, active };
}
function listDefinitions(ctx) {
  const machines = db.prepare(`SELECT m.id,m.code,m.name,m.line_name AS lineName,m.active,
      (SELECT COUNT(*) FROM shift_runs sr WHERE sr.machine_id=m.id) AS usageCount
    FROM machines m WHERE m.site_id=? ORDER BY m.code`).all(ctx.siteId);
  const products = db.prepare(`SELECT p.id,p.code,p.name,p.unit,p.default_ideal_cycle_sec AS defaultIdealCycleSec,p.active,
      (SELECT COUNT(*) FROM production_sections ps JOIN shift_runs sr ON sr.id=ps.shift_run_id
        WHERE ps.product_id=p.id AND sr.organization_id=p.organization_id) AS usageCount
    FROM products p WHERE p.organization_id=? ORDER BY p.code`).all(ctx.organizationId);
  const shifts = db.prepare(`SELECT sh.id,sh.name,sh.planned_minutes AS plannedMinutes,sh.start_time AS startTime,
      sh.end_time AS endTime,sh.crosses_midnight AS crossesMidnight,sh.active,
      (SELECT COUNT(*) FROM shift_runs sr WHERE sr.shift_id=sh.id) AS usageCount
    FROM shifts sh WHERE sh.site_id=? ORDER BY sh.name`).all(ctx.siteId);
  const reasons = db.prepare(`SELECT dr.id,dr.name,dr.active,(SELECT COUNT(*) FROM downtime_events de WHERE de.reason_id=dr.id) AS usageCount
    FROM downtime_reasons dr WHERE dr.site_id=? ORDER BY dr.name`).all(ctx.siteId);
  return { machines, products, shifts, reasons };
}
function assertDefinitionUnique(type, value, ctx, excludeId = null) {
  const exclusion = excludeId ? ' AND id<>?' : '';
  let row;
  if (type === 'machines') {
    row = db.prepare(`SELECT 1 FROM machines WHERE site_id=? AND code=? COLLATE NOCASE${exclusion}`)
      .get(ctx.siteId, value.code, ...(excludeId ? [excludeId] : []));
    if (row) throw new HttpError(409, 'Bu makine kodu bu tesiste zaten kullanılıyor.');
  } else if (type === 'products') {
    row = db.prepare(`SELECT 1 FROM products WHERE organization_id=? AND code=? COLLATE NOCASE${exclusion}`)
      .get(ctx.organizationId, value.code, ...(excludeId ? [excludeId] : []));
    if (row) throw new HttpError(409, 'Bu ürün kodu firma kataloğunda zaten kullanılıyor.');
  } else if (type === 'shifts') {
    row = db.prepare(`SELECT 1 FROM shifts WHERE site_id=? AND name=? COLLATE NOCASE${exclusion}`)
      .get(ctx.siteId, value.name, ...(excludeId ? [excludeId] : []));
    if (row) throw new HttpError(409, 'Bu vardiya adı bu tesiste zaten kullanılıyor.');
  } else {
    row = db.prepare(`SELECT 1 FROM downtime_reasons WHERE site_id=? AND name=? COLLATE NOCASE${exclusion}`)
      .get(ctx.siteId, value.name, ...(excludeId ? [excludeId] : []));
    if (row) throw new HttpError(409, 'Bu duruş nedeni bu tesiste zaten kullanılıyor.');
  }
}
function insertDefinition(type, definition, ctx, definitionId) {
  if (type === 'machines') return db.prepare('INSERT INTO machines(id,site_id,code,name,line_name,active) VALUES(?,?,?,?,?,?)')
    .run(definitionId, ctx.siteId, definition.code, definition.name, definition.lineName, definition.active);
  if (type === 'products') return db.prepare(`INSERT INTO products(id,organization_id,code,name,unit,default_ideal_cycle_sec,active)
    VALUES(?,?,?,?,?,?,?)`).run(definitionId, ctx.organizationId, definition.code, definition.name, definition.unit, definition.defaultIdealCycleSec, definition.active);
  if (type === 'shifts') return db.prepare(`INSERT INTO shifts(id,site_id,name,planned_minutes,start_time,end_time,crosses_midnight,active)
    VALUES(?,?,?,?,?,?,?,?)`).run(definitionId, ctx.siteId, definition.name, definition.plannedMinutes, definition.startTime,
      definition.endTime, definition.crossesMidnight, definition.active);
  return db.prepare('INSERT INTO downtime_reasons(id,site_id,name,active) VALUES(?,?,?,?)')
    .run(definitionId, ctx.siteId, definition.name, definition.active);
}
function updateDefinition(type, definitionId, definition, ctx) {
  if (type === 'machines') return db.prepare('UPDATE machines SET code=?,name=?,line_name=?,active=? WHERE id=? AND site_id=?')
    .run(definition.code, definition.name, definition.lineName, definition.active, definitionId, ctx.siteId);
  if (type === 'products') return db.prepare(`UPDATE products SET code=?,name=?,unit=?,default_ideal_cycle_sec=?,active=? WHERE id=? AND organization_id=?`)
    .run(definition.code, definition.name, definition.unit, definition.defaultIdealCycleSec, definition.active, definitionId, ctx.organizationId);
  if (type === 'shifts') return db.prepare(`UPDATE shifts SET name=?,planned_minutes=?,start_time=?,end_time=?,crosses_midnight=?,active=?
    WHERE id=? AND site_id=?`).run(definition.name, definition.plannedMinutes, definition.startTime, definition.endTime,
      definition.crossesMidnight, definition.active, definitionId, ctx.siteId);
  return db.prepare('UPDATE downtime_reasons SET name=?,active=? WHERE id=? AND site_id=?')
    .run(definition.name, definition.active, definitionId, ctx.siteId);
}
function definitionEntity(type) {
  return { machines: 'machine', products: 'product', shifts: 'shift', reasons: 'downtime_reason' }[type];
}
app.get('/api/definitions', requireLevel('admin'), (req, res) => res.json({ definitions: listDefinitions(req.ctx) }));
app.post('/api/definitions/:type', requireLevel('admin'), (req, res, next) => {
  try {
    const type = requireDefinitionType(req.params.type);
    const definition = normalizeDefinition(type, req.body || {});
    const definitionId = id();
    const tx = db.transaction(() => {
      assertDefinitionUnique(type, definition, req.ctx);
      insertDefinition(type, definition, req.ctx, definitionId);
      audit(req.ctx, definitionEntity(type), definitionId, 'create', null, definition);
    });
    tx.immediate();
    const item = listDefinitions(req.ctx)[type].find(row => row.id === definitionId);
    res.status(201).json({ item });
  } catch (err) { next(err); }
});
app.patch('/api/definitions/:type/:id', requireLevel('admin'), (req, res, next) => {
  try {
    const type = requireDefinitionType(req.params.type);
    const definitionId = cleanText(req.params.id, 100);
    const before = listDefinitions(req.ctx)[type].find(row => row.id === definitionId);
    if (!before) throw new HttpError(404, 'Tanım bu firma veya tesiste bulunamadı.');
    const definition = normalizeDefinition(type, { ...before, ...(req.body || {}) });
    const tx = db.transaction(() => {
      assertDefinitionUnique(type, definition, req.ctx, definitionId);
      if (Number(before.usageCount) > 0 && type === 'machines' && definition.code !== before.code) {
        throw new HttpError(409, 'Üretim kaydı bulunan makinenin kodu değiştirilemez.');
      }
      if (Number(before.usageCount) > 0 && type === 'products'
        && (definition.code !== before.code || definition.unit !== before.unit)) {
        throw new HttpError(409, 'Kullanılmış ürünün kodu ve ölçü birimi değiştirilemez; yeni ürün tanımlayın.');
      }
      updateDefinition(type, definitionId, definition, req.ctx);
      const action = before.active === definition.active ? 'update' : (definition.active ? 'reactivate' : 'deactivate');
      audit(req.ctx, definitionEntity(type), definitionId, action, before, definition);
    });
    tx.immediate();
    const item = listDefinitions(req.ctx)[type].find(row => row.id === definitionId);
    res.json({ item });
  } catch (err) { next(err); }
});

app.get('/api/backup/export', requireLevel('admin'), (req, res, next) => {
  try {
    const backup = createOrganizationBackup(db, req.ctx, { id, nowIso });
    const body = JSON.stringify(backup);
    if (Buffer.byteLength(body, 'utf8') > MAX_BACKUP_BYTES) throw new HttpError(413, 'Firma yedeği 20 MB sınırını aşıyor; sunucu düzeyinde yedekleme kullanın.');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="fabrika-lite-yedek-${dateInZone(req.ctx.timezone)}.json"`);
    res.type('application/json').send(body);
  } catch (err) { next(err); }
});
const backupRawBody = express.raw({ type: 'application/vnd.fabrika-lite.backup', limit: `${MAX_BACKUP_BYTES}b` });
const cleanupConfirmationPhrase = 'DELETE_SITE_PRODUCTION_HISTORY';
const cleanupBackupTtlMs = 30 * 60 * 1000;
const cleanupVerificationTtlMs = 10 * 60 * 1000;
const cleanupAuthorizationTtlMs = 5 * 60 * 1000;
function sha256Hex(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function cleanupTicketHash(value) { return sha256Hex(String(value || '')); }
function cleanupStatus(ctx) {
  const counts = countProductionHistory(db, ctx.organizationId, ctx.siteId);
  return {
    scope: { organizationId: ctx.organizationId, siteId: ctx.siteId, siteName: ctx.siteName },
    counts,
    eligible: counts.shiftRunCount > 0,
  };
}
app.get('/api/production-history-cleanup/status', requireLevel('admin'), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(cleanupStatus(req.ctx));
});
app.post('/api/production-history-cleanup/backup', requireLevel('admin'), rateLimitAuth(5, 'production-history-cleanup-backup'), (req, res, next) => {
  try {
    const historyBefore = snapshotProductionHistory(db, req.ctx.organizationId, req.ctx.siteId);
    if (!historyBefore.counts.shiftRunCount) throw new HttpError(409, 'Bu tesiste silinecek üretim geçmişi bulunmuyor.');
    const backup = createOrganizationBackup(db, req.ctx, { id, nowIso });
    if (Buffer.byteLength(JSON.stringify(backup), 'utf8') > MAX_BACKUP_BYTES) {
      throw new HttpError(413, 'Firma yedeği 20 MB sınırını aşıyor; temizleme güvenli yedek olmadan devam edemez.');
    }
    const historyAfter = snapshotProductionHistory(db, req.ctx.organizationId, req.ctx.siteId);
    if (historyBefore.fingerprint !== historyAfter.fingerprint) {
      throw new HttpError(409, 'Yedek alınırken üretim geçmişi değişti; temizleme için yeni bir yedek oluşturun.');
    }
    const issuedAt = nowIso();
    const expiresAt = new Date(Date.now() + cleanupBackupTtlMs).toISOString();
    const backupTicket = crypto.randomBytes(32).toString('base64url');
    const tx = db.transaction(() => {
      db.prepare(`DELETE FROM production_history_cleanup_tickets WHERE expires_at<=? OR consumed_at IS NOT NULL`)
        .run(issuedAt);
      db.prepare(`INSERT INTO production_history_cleanup_tickets(
        id,organization_id,site_id,user_id,backup_ticket_hash,backup_id,backup_checksum,
        organization_fingerprint,history_fingerprint,shift_run_count,production_section_count,downtime_event_count,
        issued_at,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id(), req.ctx.organizationId, req.ctx.siteId, req.ctx.userId, cleanupTicketHash(backupTicket),
        backup.backupId, backup.checksum, fingerprintOrganizationBackup(backup), historyBefore.fingerprint,
        historyBefore.counts.shiftRunCount, historyBefore.counts.productionSectionCount,
        historyBefore.counts.downtimeEventCount, issuedAt, expiresAt,
      );
    });
    tx.immediate();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true, backup, backupTicket, issuedAt, expiresAt,
      scope: { siteId: req.ctx.siteId, siteName: req.ctx.siteName },
      counts: historyBefore.counts,
    });
  } catch (err) { next(err); }
});
app.post('/api/production-history-cleanup/verify-backup', requireLevel('admin'), rateLimitAuth(5, 'production-history-cleanup-verify'), backupRawBody, (req, res, next) => {
  try {
    if (!Buffer.isBuffer(req.body)) throw new HttpError(400, 'İndirilen firma yedeği dosyasını yükleyin.');
    const backupTicket = cleanText(req.get('x-production-cleanup-backup-ticket'), 128);
    if (backupTicket.length < 40) throw new HttpError(400, 'Yedek doğrulama anahtarı eksik; Ayarlar’dan yeni bir temizleme yedeği oluşturun.');
    const rawText = req.body.toString('utf8');
    const ticketHash = cleanupTicketHash(backupTicket);
    const now = nowIso();
    const verificationToken = crypto.randomBytes(32).toString('base64url');
    const verificationExpiresAt = new Date(Date.now() + cleanupVerificationTtlMs).toISOString();
    let stale = false;
    let result;
    const tx = db.transaction(() => {
      const ticket = db.prepare(`SELECT * FROM production_history_cleanup_tickets
        WHERE backup_ticket_hash=? AND organization_id=? AND site_id=? AND user_id=?
          AND expires_at>? AND consumed_at IS NULL AND backup_verified_at IS NULL`)
        .get(ticketHash, req.ctx.organizationId, req.ctx.siteId, req.ctx.userId, now);
      if (!ticket) throw new HttpError(409, 'Yedek doğrulama isteği geçersiz, süresi dolmuş veya başka tesis/kullanıcı için oluşturulmuş. Yeni yedek alın.');
      const validated = parseAndValidateBackup(db, req.ctx, rawText);
      if (validated.document.backupId !== ticket.backup_id || validated.document.checksum !== ticket.backup_checksum) {
        throw new HttpError(409, 'Dosya bu sunucunun az önce oluşturduğu yedekle aynı değil. İndirilen dosyanın aynısını yükleyin.');
      }
      const restorePreview = restoreOrganizationBackup(db, req.ctx, rawText, { id, audit, nowIso }, true);
      const history = snapshotProductionHistory(db, req.ctx.organizationId, req.ctx.siteId);
      const currentBackup = createOrganizationBackup(db, req.ctx, { id, nowIso });
      const organizationFingerprint = fingerprintOrganizationBackup(currentBackup);
      if (history.fingerprint !== ticket.history_fingerprint
        || organizationFingerprint !== ticket.organization_fingerprint) {
        db.prepare('UPDATE production_history_cleanup_tickets SET consumed_at=? WHERE id=?').run(nowIso(), ticket.id);
        stale = true;
        return;
      }
      const verifiedAt = nowIso();
      db.prepare(`UPDATE production_history_cleanup_tickets SET backup_verified_at=?,verification_token_hash=?,
        verification_expires_at=? WHERE id=? AND backup_verified_at IS NULL AND consumed_at IS NULL`)
        .run(verifiedAt, cleanupTicketHash(verificationToken), verificationExpiresAt, ticket.id);
      result = {
        backup: { id: validated.document.backupId, createdAt: validated.document.createdAt,
          organizationName: validated.document.organization.name },
        siteCounts: history.counts,
        organizationCounts: validated.document.counts,
        restorePreview: { totalInserted: restorePreview.totalInserted, totalDuplicates: restorePreview.totalDuplicates },
        verificationToken, verifiedAt, verificationExpiresAt,
      };
    });
    tx.immediate();
    if (stale) throw new HttpError(409, 'Yedek alındıktan sonra firma veya bu tesis değişti. Yedeği yeniden oluşturup doğrulayın.');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, ...result });
  } catch (err) { next(err); }
});
app.post('/api/production-history-cleanup/authorize', requireLevel('admin'), rateLimitAuth(5, 'production-history-cleanup'), (req, res, next) => {
  try {
    const verificationToken = cleanText(req.body?.verificationToken, 128);
    const password = String(req.body?.password || '');
    const code = cleanText(req.body?.code, 40);
    if (verificationToken.length < 40) throw new HttpError(400, 'Önce aynı tesisin yedeğini doğrulayın.');
    if (!password || password.length > 128) throw new HttpError(400, 'Mevcut yönetici parolanızı girin.');
    const user = db.prepare('SELECT password_hash FROM users WHERE id=? AND active=1').get(req.ctx.userId);
    if (!user || !passwordMatches(password, user.password_hash)) throw new HttpError(401, 'Mevcut yönetici parolanız doğrulanamadı.');
    const authorizationToken = crypto.randomBytes(32).toString('base64url');
    const authorizedAt = nowIso();
    const authorizationExpiresAt = new Date(Date.now() + cleanupAuthorizationTtlMs).toISOString();
    let stale = false;
    const tx = db.transaction(() => {
      const ticket = db.prepare(`SELECT * FROM production_history_cleanup_tickets
        WHERE verification_token_hash=? AND organization_id=? AND site_id=? AND user_id=?
          AND backup_verified_at IS NOT NULL AND verification_expires_at>? AND consumed_at IS NULL
          AND authorization_token_hash IS NULL`)
        .get(cleanupTicketHash(verificationToken), req.ctx.organizationId, req.ctx.siteId, req.ctx.userId, nowIso());
      if (!ticket) throw new HttpError(409, 'Yedek doğrulaması geçersiz veya süresi dolmuş. Baştan başlayın.');
      const history = snapshotProductionHistory(db, req.ctx.organizationId, req.ctx.siteId);
      if (history.fingerprint !== ticket.history_fingerprint) {
        db.prepare('UPDATE production_history_cleanup_tickets SET consumed_at=? WHERE id=?').run(nowIso(), ticket.id);
        stale = true;
        return;
      }
      const mfa = db.prepare('SELECT * FROM user_mfa WHERE user_id=?').get(req.ctx.userId);
      if (mfa) {
        if (!code) throw new HttpError(401, 'MFA etkin: authenticator kodu veya kullanılmamış kurtarma kodu girin.');
        const { secret } = decryptMfaSecret(mfa, req.ctx.userId);
        const step = matchingTotpStep(secret, code, Date.now(), mfa.last_used_step);
        let accepted = step != null;
        if (accepted) {
          db.prepare('UPDATE user_mfa SET last_used_step=? WHERE user_id=?').run(step, req.ctx.userId);
        } else {
          const normalized = normalizeRecoveryCode(code);
          if (normalized.length === 16) {
            const codeHash = hashRecoveryCode(normalized);
            const recovery = db.prepare(`SELECT 1 FROM user_mfa_recovery_codes
              WHERE user_id=? AND code_hash=? AND used_at IS NULL`).get(req.ctx.userId, codeHash);
            if (recovery) {
              accepted = db.prepare(`UPDATE user_mfa_recovery_codes SET used_at=?
                WHERE user_id=? AND code_hash=? AND used_at IS NULL`).run(nowIso(), req.ctx.userId, codeHash).changes === 1;
            }
          }
        }
        if (!accepted) throw new HttpError(401, 'MFA doğrulaması başarısız; geçerli ve kullanılmamış kod girin.');
      }
      db.prepare(`UPDATE production_history_cleanup_tickets SET verification_token_hash=NULL,verification_expires_at=NULL,
        authorized_at=?,authorization_token_hash=?,authorization_expires_at=? WHERE id=?`)
        .run(authorizedAt, cleanupTicketHash(authorizationToken), authorizationExpiresAt, ticket.id);
    });
    tx.immediate();
    if (stale) throw new HttpError(409, 'Yedek doğrulandıktan sonra tesis üretim geçmişi değişti. Temizleme yetkisi verilmedi; yeni yedek alın.');
    if (req.authRateKey) db.prepare('DELETE FROM auth_rate_limits WHERE rate_key=?').run(req.authRateKey);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, authorizationToken, authorizedAt, authorizationExpiresAt });
  } catch (err) { next(err); }
});
app.delete('/api/production-history-cleanup', requireLevel('admin'), (req, res, next) => {
  try {
    if (req.body?.confirmation !== cleanupConfirmationPhrase) {
      throw new HttpError(400, `Kalıcı silme için onay alanına tam olarak ${cleanupConfirmationPhrase} yazın.`);
    }
    const authorizationToken = cleanText(req.body?.authorizationToken, 128);
    if (authorizationToken.length < 40) throw new HttpError(400, 'Taze temizleme yetkisi eksik.');
    const now = nowIso();
    const tx = db.transaction(() => {
      const ticket = db.prepare(`SELECT * FROM production_history_cleanup_tickets
        WHERE authorization_token_hash=? AND organization_id=? AND site_id=? AND user_id=?
          AND authorized_at IS NOT NULL AND authorization_expires_at>? AND consumed_at IS NULL`)
        .get(cleanupTicketHash(authorizationToken), req.ctx.organizationId, req.ctx.siteId, req.ctx.userId, now);
      if (!ticket) throw new HttpError(409, 'Temizleme yetkisi geçersiz, kullanılmış veya süresi dolmuş. Baştan doğrulayın.');
      const history = snapshotProductionHistory(db, req.ctx.organizationId, req.ctx.siteId);
      if (history.fingerprint !== ticket.history_fingerprint
        || history.counts.shiftRunCount !== ticket.shift_run_count
        || history.counts.productionSectionCount !== ticket.production_section_count
        || history.counts.downtimeEventCount !== ticket.downtime_event_count) {
        db.prepare('UPDATE production_history_cleanup_tickets SET consumed_at=? WHERE id=?').run(nowIso(), ticket.id);
        return { stale: true };
      }
      const removedRuns = db.prepare(`DELETE FROM shift_runs WHERE organization_id=? AND site_id=?`)
        .run(req.ctx.organizationId, req.ctx.siteId).changes;
      if (removedRuns !== history.counts.shiftRunCount) throw new HttpError(500, 'Silinen vardiya sayısı doğrulanan kapsamla eşleşmedi; işlem geri alındı.');
      const remaining = countProductionHistory(db, req.ctx.organizationId, req.ctx.siteId);
      if (remaining.shiftRunCount || remaining.productionSectionCount || remaining.downtimeEventCount) {
        throw new HttpError(500, 'Üretim kayıtlarının tamamı silinemedi; işlem geri alındı.');
      }
      const removed = {
        shiftRunCount: removedRuns,
        productionSectionCount: history.counts.productionSectionCount,
        downtimeEventCount: history.counts.downtimeEventCount,
      };
      audit(req.ctx, 'site_production_history', req.ctx.siteId, 'purge', history.counts, {
        removed, backupId: ticket.backup_id, backupChecksum: ticket.backup_checksum,
        backupTicketId: ticket.id, backupIssuedAt: ticket.issued_at,
        backupVerifiedAt: ticket.backup_verified_at, authorizedAt: ticket.authorized_at,
        historyFingerprint: ticket.history_fingerprint, completedAt: nowIso(),
      });
      db.prepare('UPDATE production_history_cleanup_tickets SET consumed_at=? WHERE id=?').run(nowIso(), ticket.id);
      return { stale: false, removed };
    });
    const result = tx.immediate();
    if (result.stale) throw new HttpError(409, 'Tesis geçmişi son doğrulamadan sonra değişti. Hiçbir kayıt silinmedi; yeni yedek ve doğrulama gerekir.');
    res.json({ ok: true, removed: result.removed, scope: { siteId: req.ctx.siteId, siteName: req.ctx.siteName } });
  } catch (err) { next(err); }
});
app.post('/api/backup/restore/preview', requireLevel('admin'), backupRawBody, (req, res, next) => {
  try {
    if (!Buffer.isBuffer(req.body)) throw new HttpError(400, 'Yedek dosyasını yükleyin.');
    const summary = restoreOrganizationBackup(db, req.ctx, req.body.toString('utf8'), { id, audit, nowIso }, true);
    res.json(summary);
  } catch (err) { next(err); }
});
app.post('/api/backup/restore', requireLevel('admin'), backupRawBody, (req, res, next) => {
  try {
    if (!Buffer.isBuffer(req.body)) throw new HttpError(400, 'Yedek dosyasını yükleyin.');
    const summary = restoreOrganizationBackup(db, req.ctx, req.body.toString('utf8'), { id, audit, nowIso }, false);
    res.json(summary);
  } catch (err) { next(err); }
});

app.post('/api/import/csv', requireLevel('admin'), (req, res, next) => {
  try {
    const result = importLegacyCsv(db, req.ctx, {
      csv: req.body?.csv, dryRun: req.body?.dryRun, id, audit, nowIso, dateInZone, currentIdealRate,
    });
    res.json(result);
  } catch (err) { next(err); }
});

app.get('/api/reference-data', (req, res) => {
  const { siteId, organizationId, machineScopes, role } = req.ctx;
  const scoped = role !== 'admin' && machineScopes.length > 0;
  const scopeSql = scoped ? ` AND id IN (${machineScopes.map(() => '?').join(',')})` : '';
  const machines = db.prepare(`SELECT id,code,name,line_name AS lineName FROM machines WHERE site_id=? AND active=1${scopeSql} ORDER BY name`)
    .all(siteId, ...(scoped ? machineScopes : []));
  const products = db.prepare('SELECT id,code,name,unit,default_ideal_cycle_sec AS defaultIdealCycleSec FROM products WHERE organization_id=? AND active=1 ORDER BY code').all(organizationId);
  const shifts = db.prepare('SELECT id,name,planned_minutes AS plannedMinutes,start_time AS startTime,end_time AS endTime,crosses_midnight AS crossesMidnight FROM shifts WHERE site_id=? AND active=1 ORDER BY name').all(siteId);
  const reasons = db.prepare('SELECT id,name FROM downtime_reasons WHERE site_id=? AND active=1 ORDER BY name').all(siteId);
  const rateScope = scoped ? ` AND machine_id IN (${machineScopes.map(() => '?').join(',')})` : '';
  const rates = db.prepare(`SELECT machine_id AS machineId,product_id AS productId,ideal_cycle_sec AS idealCycleSec
    FROM machine_product_rates WHERE effective_to IS NULL AND machine_id IN (SELECT id FROM machines WHERE site_id=?)${rateScope}`)
    .all(siteId, ...(scoped ? machineScopes : []));
  res.json({ site: { id: siteId, name: req.ctx.siteName, timezone: req.ctx.timezone, industryTemplate: req.ctx.industryTemplate, oeeTarget: req.ctx.oeeTarget }, machines, products, shifts, reasons, rates });
});

function demoBatchLedger(ctx, onlyBatchId = null) {
  const batchFilter = onlyBatchId ? 'AND entity_id=?' : '';
  const args = onlyBatchId
    ? [ctx.organizationId, ctx.siteId, onlyBatchId]
    : [ctx.organizationId, ctx.siteId];
  return db.prepare(`SELECT entity_id AS batchId,action,after_json AS afterJson,created_at AS createdAt
    FROM audit_logs WHERE organization_id=? AND site_id=? AND entity_type='demo_data_batch'
      AND action IN ('seed','load') ${batchFilter} ORDER BY created_at DESC`).all(...args).map(row => {
    let payload = {};
    try { payload = JSON.parse(row.afterJson || '{}'); } catch (_) {}
    const sectionIds = Array.isArray(payload.sectionIds)
      ? [...new Set(payload.sectionIds.filter(value => typeof value === 'string' && value.length > 0 && value.length <= 100))].slice(0, 5000)
      : [];
    const runIds = Array.isArray(payload.runIds)
      ? [...new Set(payload.runIds.filter(value => typeof value === 'string' && value.length > 0 && value.length <= 100))].slice(0, 5000)
      : [];
    return { ...row, payload, sectionIds, runIds };
  }).filter(row => row.sectionIds.length > 0);
}
function demoBatchSectionRows(ctx, sectionIds) {
  const rows = [];
  for (let offset = 0; offset < sectionIds.length; offset += 400) {
    const chunk = sectionIds.slice(offset, offset + 400);
    rows.push(...db.prepare(`SELECT ps.id,ps.shift_run_id AS shiftRunId,ps.product_id AS productId,
        ps.planned_minutes AS plannedMinutes,ps.total_units AS totalUnits,ps.scrap_units AS scrapUnits,
        ps.ideal_cycle_sec_snapshot AS idealCycleSecSnapshot,ps.note,ps.review_status AS reviewStatus,
        ps.reviewed_by AS reviewedBy,ps.reviewed_at AS reviewedAt,ps.created_by AS createdBy,
        sr.organization_id AS organizationId,sr.site_id AS siteId,sr.work_date AS workDate,
        sr.machine_id AS machineId,sr.shift_id AS shiftId,sr.capacity_minutes_snapshot AS capacityMinutesSnapshot
      FROM production_sections ps JOIN shift_runs sr ON sr.id=ps.shift_run_id
      WHERE sr.organization_id=? AND sr.site_id=? AND ps.id IN (${chunk.map(() => '?').join(',')})`)
      .all(ctx.organizationId, ctx.siteId, ...chunk));
  }
  return rows;
}
function demoSectionIdSet(ctx) {
  return new Set(demoBatchLedger(ctx).flatMap(batch => batch.sectionIds));
}
function listDemoDataBatches(ctx) {
  return demoBatchLedger(ctx).map(batch => {
    const rows = demoBatchSectionRows(ctx, batch.sectionIds);
    if (!rows.length) return null;
    const runIds = new Set(rows.map(row => row.shiftRunId));
    const dates = rows.map(row => row.workDate).sort();
    return {
      id: batch.batchId, source: batch.payload.source || (batch.action === 'seed' ? 'fresh-development-seed' : 'admin-request'),
      createdAt: batch.createdAt, days: Number(batch.payload.days) || Number(batch.payload.requestedDays) || null,
      sectionCount: rows.length, totalSectionCount: batch.sectionIds.length, runCount: runIds.size,
      fromDate: dates[0], toDate: dates.at(-1),
    };
  }).filter(Boolean);
}
function demoDataStatus(ctx) {
  const enabled = process.env.NODE_ENV !== 'production';
  const hasProductionData = Boolean(db.prepare('SELECT 1 FROM shift_runs WHERE organization_id=? AND site_id=? LIMIT 1')
    .get(ctx.organizationId, ctx.siteId));
  return { enabled, hasProductionData, batches: enabled ? listDemoDataBatches(ctx) : [] };
}

function listRecords(ctx, filters = {}, archivedOnly = false) {
  const clauses = ['sr.organization_id=?', 'sr.site_id=?', archivedOnly ? 'psa.section_id IS NOT NULL' : 'psa.section_id IS NULL'];
  const args = [ctx.organizationId, ctx.siteId];
  if (filters.from && validDate(filters.from)) { clauses.push('sr.work_date>=?'); args.push(filters.from); }
  if (filters.to && validDate(filters.to)) { clauses.push('sr.work_date<=?'); args.push(filters.to); }
  if (filters.machineId) { clauses.push('sr.machine_id=?'); args.push(filters.machineId); }
  if (ctx.role !== 'admin' && ctx.machineScopes.length) {
    clauses.push(`sr.machine_id IN (${ctx.machineScopes.map(() => '?').join(',')})`);
    args.push(...ctx.machineScopes);
  }
  const rows = db.prepare(`SELECT ps.id,ps.shift_run_id AS shiftRunId,ps.product_id AS productId,ps.planned_minutes AS plannedMinutes,
      ps.total_units AS totalUnits,ps.scrap_units AS scrapUnits,ps.ideal_cycle_sec_snapshot AS idealCycleSecSnapshot,ps.note,
      ps.review_status AS reviewStatus,ps.reviewed_by AS reviewedBy,ps.reviewed_at AS reviewedAt,
      (SELECT name FROM users WHERE id=ps.reviewed_by) AS reviewedByName,
      psa.archived_at AS archivedAt,psa.archived_by AS archivedBy,psa.reason AS archiveReason,
      (SELECT name FROM users WHERE id=psa.archived_by) AS archivedByName,
      ps.created_at AS createdAt,ps.created_by AS createdBy,sr.work_date AS workDate,sr.machine_id AS machineId,sr.shift_id AS shiftId,
      sr.capacity_minutes_snapshot AS capacityMinutesSnapshot,m.code AS machineCode,m.name AS machineName,m.line_name AS lineName,
      sh.name AS shiftName,p.code AS productCode,p.name AS productName,p.unit,
      u.name AS createdByName
    FROM production_sections ps JOIN shift_runs sr ON sr.id=ps.shift_run_id
    LEFT JOIN production_section_archives psa ON psa.section_id=ps.id
    JOIN machines m ON m.id=sr.machine_id JOIN shifts sh ON sh.id=sr.shift_id
    JOIN products p ON p.id=ps.product_id JOIN users u ON u.id=ps.created_by
    WHERE ${clauses.join(' AND ')} ORDER BY sr.work_date DESC,sh.name,m.name,p.code`).all(...args);
  const events = rows.length ? db.prepare(`SELECT de.production_section_id AS sectionId,de.reason_id AS reasonId,dr.name AS reasonName,de.minutes,de.note
    FROM downtime_events de JOIN downtime_reasons dr ON dr.id=de.reason_id
    WHERE de.production_section_id IN (${rows.map(() => '?').join(',')}) ORDER BY dr.name`).all(...rows.map(x => x.id)) : [];
  const demoSectionIds = demoSectionIdSet(ctx);
  const bySection = new Map();
  for (const e of events) {
    if (!bySection.has(e.sectionId)) bySection.set(e.sectionId, []);
    bySection.get(e.sectionId).push({ reasonId: e.reasonId, reasonName: e.reasonName, minutes: e.minutes, note: e.note });
  }
  return rows.map(row => ({ ...row, isArchived: Boolean(row.archivedAt), isDemoData: demoSectionIds.has(row.id), downtime: bySection.get(row.id) || [] }));
}
app.get('/api/records', (req, res) => res.json({ records: listRecords(req.ctx, req.query) }));
app.get('/api/records/archived', requireLevel('admin'), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ records: listRecords(req.ctx, req.query, true) });
});

function findSectionForReview(sectionId, ctx, archivedOnly = false) {
  const clauses = ['ps.id=?','sr.organization_id=?','sr.site_id=?', archivedOnly ? 'psa.section_id IS NOT NULL' : 'psa.section_id IS NULL'];
  const args = [sectionId, ctx.organizationId, ctx.siteId];
  if (ctx.role !== 'admin' && ctx.machineScopes.length) {
    clauses.push(`sr.machine_id IN (${ctx.machineScopes.map(() => '?').join(',')})`);
    args.push(...ctx.machineScopes);
  }
  return db.prepare(`SELECT ps.id,ps.shift_run_id AS shiftRunId,ps.product_id AS productId,
      ps.planned_minutes AS plannedMinutes,ps.total_units AS totalUnits,ps.scrap_units AS scrapUnits,
      ps.ideal_cycle_sec_snapshot AS idealCycleSecSnapshot,ps.note,ps.review_status AS reviewStatus,
      ps.reviewed_by AS reviewedBy,ps.reviewed_at AS reviewedAt,ps.created_by AS createdBy,
      ps.created_at AS createdAt,ps.updated_by AS updatedBy,ps.updated_at AS updatedAt,
      psa.archived_by AS archivedBy,psa.archived_at AS archivedAt,psa.reason AS archiveReason,
      sr.id AS runId,sr.organization_id AS organizationId,sr.site_id AS siteId,
      sr.allocated_minutes AS allocatedMinutes,sr.capacity_minutes_snapshot AS capacityMinutes,
      sr.work_date AS workDate,sr.machine_id AS machineId,sr.shift_id AS shiftId
    FROM production_sections ps JOIN shift_runs sr ON sr.id=ps.shift_run_id
    LEFT JOIN production_section_archives psa ON psa.section_id=ps.id
    WHERE ${clauses.join(' AND ')}`).get(...args);
}
function sectionDowntime(sectionId) {
  return db.prepare(`SELECT de.reason_id AS reasonId,dr.name AS reasonName,de.minutes,de.note
    FROM downtime_events de JOIN downtime_reasons dr ON dr.id=de.reason_id
    WHERE de.production_section_id=? ORDER BY dr.name`).all(sectionId);
}
function reviewSnapshot(row, downtime) {
  return {
    productId: row.productId, plannedMinutes: row.plannedMinutes,
    totalUnits: row.totalUnits, scrapUnits: row.scrapUnits, note: row.note,
    idealCycleSecSnapshot: row.idealCycleSecSnapshot, reviewStatus: row.reviewStatus,
    reviewedBy: row.reviewedBy, reviewedAt: row.reviewedAt, downtime,
  };
}
const sectionArchivePhrase = 'ARCHIVE_PRODUCTION_SECTION';
const sectionRestorePhrase = 'RESTORE_PRODUCTION_SECTION';
function validateSectionStateReason(body, expectedPhrase) {
  const reason = String(body?.reason ?? '').trim();
  if (reason.length < 5 || reason.length > 500
    || [...reason].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw new HttpError(400, 'Denetim kaydı için en az 5 karakterli, en fazla 500 karakterli bir neden girin.');
  }
  if (body?.confirmation !== expectedPhrase) {
    throw new HttpError(400, `İşlemi onaylamak için ${expectedPhrase} ifadesini aynen yazın.`);
  }
  return reason;
}
function refreshShiftRunAllocation(runId, organizationId, siteId) {
  const totals = db.prepare(`SELECT COUNT(*) AS sectionCount,COALESCE(SUM(ps.planned_minutes),0) AS allocatedMinutes
    FROM production_sections ps LEFT JOIN production_section_archives psa ON psa.section_id=ps.id
    WHERE ps.shift_run_id=? AND psa.section_id IS NULL`).get(runId);
  const allocatedMinutes = Number(totals.allocatedMinutes) || 0;
  const updated = db.prepare(`UPDATE shift_runs SET allocated_minutes=?,
      status=CASE WHEN ? >= capacity_minutes_snapshot-0.01 THEN 'complete' ELSE 'open' END
    WHERE id=? AND organization_id=? AND site_id=?`)
    .run(allocatedMinutes, allocatedMinutes, runId, organizationId, siteId);
  if (updated.changes !== 1) throw new HttpError(404, 'Vardiya bu firma veya tesiste bulunamadı.');
  return { allocatedMinutes, sectionCount: Number(totals.sectionCount) || 0 };
}
function sectionStateSnapshot(row, downtime) {
  return {
    ...reviewSnapshot(row, downtime), id: row.id, organizationId: row.organizationId, siteId: row.siteId,
    shiftRunId: row.runId, workDate: row.workDate, machineId: row.machineId, shiftId: row.shiftId,
    capacityMinutes: row.capacityMinutes, allocatedMinutes: row.allocatedMinutes,
    createdBy: row.createdBy, createdAt: row.createdAt, updatedBy: row.updatedBy, updatedAt: row.updatedAt,
  };
}
app.post('/api/records/:id/archive', requireLevel('admin'), rateLimitAuth(10, 'production-section-archive'), (req, res, next) => {
  try {
    const sectionId = cleanText(req.params.id, 100);
    const reason = validateSectionStateReason(req.body, sectionArchivePhrase);
    const tx = db.transaction(() => {
      const row = findSectionForReview(sectionId, req.ctx);
      if (!row) {
        if (findSectionForReview(sectionId, req.ctx, true)) throw new HttpError(409, 'Bu kayıt zaten arşivde.');
        throw new HttpError(404, 'Kayıt bulunamadı veya bu tesise ait değil.');
      }
      const downtime = sectionDowntime(sectionId);
      const before = sectionStateSnapshot(row, downtime);
      const archivedAt = nowIso();
      const inserted = db.prepare(`INSERT INTO production_section_archives(section_id,archived_by,archived_at,reason)
        VALUES(?,?,?,?)`).run(sectionId, req.ctx.userId, archivedAt, reason);
      if (inserted.changes !== 1) throw new HttpError(409, 'Kayıt başka bir işlemde arşivlendi; sayfa yenilenmeli.');
      const allocation = refreshShiftRunAllocation(row.runId, req.ctx.organizationId, req.ctx.siteId);
      audit(req.ctx, 'production_section', sectionId, 'archive', before, {
        ...before, isArchived: true, archivedBy: req.ctx.userId, archivedAt, archiveReason: reason,
        allocatedMinutesAfter: allocation.allocatedMinutes, remainingActiveSections: allocation.sectionCount,
      });
    });
    tx.immediate();
    const record = listRecords(req.ctx, {}, true).find(item => item.id === sectionId);
    res.json({ ok: true, record, reversible: true });
  } catch (err) { next(err); }
});
app.post('/api/records/:id/restore', requireLevel('admin'), rateLimitAuth(10, 'production-section-restore'), (req, res, next) => {
  try {
    const sectionId = cleanText(req.params.id, 100);
    const reason = validateSectionStateReason(req.body, sectionRestorePhrase);
    const tx = db.transaction(() => {
      const row = findSectionForReview(sectionId, req.ctx, true);
      if (!row) {
        if (findSectionForReview(sectionId, req.ctx)) throw new HttpError(409, 'Bu kayıt zaten etkin.');
        throw new HttpError(404, 'Arşivlenmiş kayıt bulunamadı veya bu tesise ait değil.');
      }
      const current = db.prepare(`SELECT COALESCE(SUM(ps.planned_minutes),0) AS allocatedMinutes
        FROM production_sections ps LEFT JOIN production_section_archives psa ON psa.section_id=ps.id
        WHERE ps.shift_run_id=? AND psa.section_id IS NULL`).get(row.runId);
      const restoredAllocation = (Number(current.allocatedMinutes) || 0) + Number(row.plannedMinutes);
      if (restoredAllocation > Number(row.capacityMinutes) + 0.01) {
        throw new HttpError(409, `Geri yükleme vardiya kapasitesini aşar: ${restoredAllocation} / ${row.capacityMinutes} dakika.`);
      }
      const downtime = sectionDowntime(sectionId);
      const before = { ...sectionStateSnapshot(row, downtime), isArchived: true,
        archivedBy: row.archivedBy, archivedAt: row.archivedAt, archiveReason: row.archiveReason };
      const removed = db.prepare('DELETE FROM production_section_archives WHERE section_id=?').run(sectionId);
      if (removed.changes !== 1) throw new HttpError(409, 'Arşiv durumu başka bir işlemde değişti; sayfa yenilenmeli.');
      const allocation = refreshShiftRunAllocation(row.runId, req.ctx.organizationId, req.ctx.siteId);
      audit(req.ctx, 'production_section', sectionId, 'restore', before, {
        ...sectionStateSnapshot({ ...row, allocatedMinutes: allocation.allocatedMinutes }, downtime),
        isArchived: false, restoredBy: req.ctx.userId, restoredAt: nowIso(), restoreReason: reason,
      });
    });
    tx.immediate();
    const record = listRecords(req.ctx).find(item => item.id === sectionId);
    res.json({ ok: true, record, reversible: true });
  } catch (err) { next(err); }
});
app.patch('/api/records/:id', requireLevel('supervisor'), (req, res, next) => {
  try {
    const sectionId = cleanText(req.params.id, 100);
    const rawDowntime = req.body?.downtime;
    if (!Array.isArray(rawDowntime) || rawDowntime.length > 50) throw new HttpError(400, 'Duruş kayıtlarını kontrol edin (en fazla 50 neden).');
    const values = validateSection({
      plannedMinutes: req.body?.plannedMinutes, totalUnits: req.body?.totalUnits,
      scrapUnits: req.body?.scrapUnits, note: req.body?.note, downtime: rawDowntime,
    }, req.ctx);
    const tx = db.transaction(() => {
      const previous = findSectionForReview(sectionId, req.ctx);
      if (!previous) throw new HttpError(404, 'Kayıt bulunamadı veya bu kayda erişim yetkiniz yok.');
      const ideal = Number(previous.idealCycleSecSnapshot);
      if (!isWithinIdealRuntimeTolerance(values.totalUnits, ideal, values.plannedMinutes - values.downMinutes)) {
        throw new HttpError(400, 'İdeal süre, net çalışma süresinin %110’unu aşıyor; adetleri, duruşları veya ideal hızı kontrol edin.');
      }
      const newAllocated = Number(previous.allocatedMinutes) - Number(previous.plannedMinutes) + values.plannedMinutes;
      if (newAllocated > Number(previous.capacityMinutes) + 0.01) {
        throw new HttpError(409, `Planlı süre toplamı ${newAllocated} dakika; vardiya kapasitesi ${previous.capacityMinutes} dakika.`);
      }
      const before = reviewSnapshot(previous, sectionDowntime(sectionId));
      const updatedAt = nowIso();
      db.prepare(`UPDATE production_sections SET planned_minutes=?,total_units=?,scrap_units=?,note=?,updated_by=?,updated_at=?,
          review_status='pending',reviewed_by=NULL,reviewed_at=NULL WHERE id=?`)
        .run(values.plannedMinutes, values.totalUnits, values.scrapUnits, values.note, req.ctx.userId, updatedAt, sectionId);
      db.prepare('DELETE FROM downtime_events WHERE production_section_id=?').run(sectionId);
      const addDowntime = db.prepare('INSERT INTO downtime_events(id,production_section_id,reason_id,minutes,note) VALUES(?,?,?,?,?)');
      values.downtime.forEach(item => addDowntime.run(id(), sectionId, item.reasonId, item.minutes, item.note));
      db.prepare(`UPDATE shift_runs SET allocated_minutes=?,status=CASE WHEN ? >= capacity_minutes_snapshot-0.01 THEN 'complete' ELSE 'open' END
        WHERE id=?`).run(newAllocated, newAllocated, previous.runId);
      const after = { ...before, plannedMinutes: values.plannedMinutes, totalUnits: values.totalUnits,
        scrapUnits: values.scrapUnits, note: values.note, reviewStatus: 'pending', reviewedBy: null, reviewedAt: null,
        downtime: values.downtime.map(item => ({ reasonId: item.reasonId, minutes: item.minutes, note: item.note })) };
      audit(req.ctx, 'production_section', sectionId, 'update', before, after);
    });
    tx.immediate();
    const record = listRecords(req.ctx).find(item => item.id === sectionId);
    res.json({ ok: true, record });
  } catch (err) { next(err); }
});
app.post('/api/records/:id/review', requireLevel('supervisor'), (req, res, next) => {
  try {
    const sectionId = cleanText(req.params.id, 100);
    const tx = db.transaction(() => {
      const row = findSectionForReview(sectionId, req.ctx);
      if (!row) throw new HttpError(404, 'Kayıt bulunamadı veya bu kayda erişim yetkiniz yok.');
      if (row.reviewStatus === 'approved') throw new HttpError(409, 'Bu kayıt daha önce onaylanmış.');
      const before = reviewSnapshot(row, sectionDowntime(sectionId));
      const reviewedAt = nowIso();
      db.prepare(`UPDATE production_sections SET review_status='approved',reviewed_by=?,reviewed_at=?,updated_by=?,updated_at=? WHERE id=?`)
        .run(req.ctx.userId, reviewedAt, req.ctx.userId, reviewedAt, sectionId);
      audit(req.ctx, 'production_section', sectionId, 'approve', before,
        { ...before, reviewStatus: 'approved', reviewedBy: req.ctx.userId, reviewedAt });
    });
    tx.immediate();
    const record = listRecords(req.ctx).find(item => item.id === sectionId);
    res.json({ ok: true, record });
  } catch (err) { next(err); }
});

function currentIdealRate(machineId, productId, productDefault) {
  const custom = db.prepare(`SELECT ideal_cycle_sec FROM machine_product_rates
    WHERE machine_id=? AND product_id=? AND effective_to IS NULL`).get(machineId, productId);
  return custom?.ideal_cycle_sec > 0 ? Number(custom.ideal_cycle_sec) : Number(productDefault);
}
app.get('/api/demo-data', requireLevel('admin'), (req, res) => {
  res.json(demoDataStatus(req.ctx));
});
app.post('/api/demo-data', requireLevel('admin'), (req, res, next) => {
  try {
    if (process.env.NODE_ENV === 'production') throw new HttpError(404, 'Örnek veri yükleme üretim ortamında kapalıdır.');
    const days = Number(req.body?.days ?? 14);
    if (!Number.isSafeInteger(days) || days < 7 || days > 60) throw new HttpError(400, 'Örnek veri süresi 7–60 takvim günü arasında olmalı.');
    const batchId = id(), runIds = [], sectionIds = [];
    let downtimeCount = 0;
    const tx = db.transaction(() => {
      if (db.prepare('SELECT 1 FROM shift_runs WHERE organization_id=? AND site_id=? LIMIT 1')
        .get(req.ctx.organizationId, req.ctx.siteId)) {
        throw new HttpError(409, 'Örnek veriler yalnızca üretim kaydı olmayan boş tesise yüklenebilir.');
      }
      const machines = db.prepare(`SELECT id,code,name FROM machines WHERE site_id=? AND active=1 ORDER BY code`).all(req.ctx.siteId);
      const shifts = db.prepare(`SELECT id,name,planned_minutes AS plannedMinutes FROM shifts WHERE site_id=? AND active=1 ORDER BY name`).all(req.ctx.siteId);
      const products = db.prepare(`SELECT id,code,name,unit,default_ideal_cycle_sec AS defaultIdealCycleSec
        FROM products WHERE organization_id=? AND active=1 ORDER BY code`).all(req.ctx.organizationId);
      const reasons = db.prepare(`SELECT id,name FROM downtime_reasons WHERE site_id=? AND active=1 ORDER BY name`).all(req.ctx.siteId);
      if (!machines.length || !shifts.length || !products.length) throw new HttpError(409, 'Örnek veri için en az bir etkin makine, vardiya ve ürün tanımlayın.');
      if (days * machines.length * shifts.length > 2500) throw new HttpError(413, 'Örnek veri hacmi çok büyük; makine/vardiya sayısını veya gün aralığını azaltın.');
      const productRatesByMachine = new Map();
      for (const machine of machines) {
        const rates = products.map(product => ({ product,
          ideal: currentIdealRate(machine.id, product.id, product.defaultIdealCycleSec),
        })).filter(item => Number.isFinite(item.ideal) && item.ideal > 0);
        if (!rates.length) throw new HttpError(409, `${machine.name} için en az bir ürün ideal çevrim süresi tanımlayın.`);
        productRatesByMachine.set(machine.id, rates);
      }
      const addRun = db.prepare(`INSERT INTO shift_runs(id,organization_id,site_id,machine_id,shift_id,work_date,
        capacity_minutes_snapshot,allocated_minutes,status,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)`);
      const addSection = db.prepare(`INSERT INTO production_sections(id,shift_run_id,product_id,planned_minutes,total_units,
        scrap_units,ideal_cycle_sec_snapshot,note,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?)`);
      const addDown = db.prepare('INSERT INTO downtime_events(id,production_section_id,reason_id,minutes,note) VALUES(?,?,?,?,?)');
      const today = new Date(`${dateInZone(req.ctx.timezone)}T12:00:00Z`);
      for (let daysBack = 0; daysBack < days; daysBack++) {
        const sampleDate = new Date(today);
        sampleDate.setUTCDate(sampleDate.getUTCDate() - daysBack);
        const workDate = sampleDate.toISOString().slice(0,10);
        if (sampleDate.getUTCDay() === 0) continue;
        for (let machineIndex = 0; machineIndex < machines.length; machineIndex++) {
          const machine = machines[machineIndex];
          const machineProducts = productRatesByMachine.get(machine.id);
          for (let shiftIndex = 0; shiftIndex < shifts.length; shiftIndex++) {
            const shift = shifts[shiftIndex];
            const planned = Number(shift.plannedMinutes);
            if (!Number.isFinite(planned) || planned <= 0 || planned > 1440) throw new HttpError(409, `Vardiya ${shift.name} için planlı süre geçerli değil.`);
            const runId = id();
            const performance = 0.82 + ((daysBack * 13 + machineIndex * 7 + shiftIndex * 3) % 12) / 100;
            const startProduct = (daysBack + machineIndex + shiftIndex) % machineProducts.length;
            const multiProduct = machineProducts.length > 1 && planned >= 2 && (daysBack + machineIndex + shiftIndex) % 5 === 0;
            const selectedProducts = [machineProducts[startProduct]];
            if (multiProduct) selectedProducts.push(machineProducts[(startProduct + 1) % machineProducts.length]);
            const firstMinutes = multiProduct ? Math.round(planned * 0.56 * 10) / 10 : planned;
            const sectionMinutes = multiProduct ? [firstMinutes, planned - firstMinutes] : [planned];
            const generatedDown = reasons.length ? 10 + ((daysBack * 19 + machineIndex * 11 + shiftIndex * 7) % 36) : 0;
            const downTotal = Math.max(0, Math.round(Math.min(generatedDown, sectionMinutes[0] - 0.1) * 10) / 10);
            addRun.run(runId, req.ctx.organizationId, req.ctx.siteId, machine.id, shift.id, workDate, planned, planned, 'complete', req.ctx.userId);
            runIds.push(runId);
            selectedProducts.forEach(({ product, ideal }, sectionIndex) => {
              const sectionId = id();
              const sectionDown = sectionIndex === 0 ? downTotal : 0;
              const runMinutes = Math.max(0, sectionMinutes[sectionIndex] - sectionDown);
              const totalUnits = Math.max(0, Math.floor(runMinutes * 60 / ideal * performance));
              const scrapRate = 0.004 + ((daysBack * 7 + machineIndex * 5 + shiftIndex * 3 + sectionIndex) % 10) / 1000;
              const scrapUnits = Math.floor(totalUnits * scrapRate);
              addSection.run(sectionId, runId, product.id, sectionMinutes[sectionIndex], totalUnits, scrapUnits, ideal,
                'Kurgusal örnek veri — gerçek üretim kaydı değildir.', req.ctx.userId, req.ctx.userId);
              sectionIds.push(sectionId);
              if (sectionIndex === 0 && downTotal > 0) {
                const firstDown = reasons.length > 1 ? Math.round(downTotal * 0.68 * 10) / 10 : downTotal;
                const firstReason = reasons[(daysBack + machineIndex + shiftIndex) % reasons.length];
                addDown.run(id(), sectionId, firstReason.id, firstDown, 'Kurgusal örnek duruş');
                downtimeCount++;
                const secondDown = Math.round((downTotal - firstDown) * 10) / 10;
                if (reasons.length > 1 && secondDown > 0) {
                  const secondReason = reasons[(daysBack + machineIndex + shiftIndex + 2) % reasons.length];
                  addDown.run(id(), sectionId, secondReason.id, secondDown, 'Kurgusal örnek duruş');
                  downtimeCount++;
                }
              }
            });
          }
        }
      }
      if (!sectionIds.length) throw new HttpError(409, 'Bu aralıkta örnek üretim kaydı oluşturulamadı.');
      audit(req.ctx, 'demo_data_batch', batchId, 'load', null, {
        source: 'admin-empty-site-demo-loader', days, runCount: runIds.length,
        sectionCount: sectionIds.length, downtimeCount, runIds, sectionIds,
      });
      return { runCount: runIds.length, sectionCount: sectionIds.length, downtimeCount };
    });
    const result = tx.immediate();
    res.status(201).json({ ok: true, batch: { id: batchId, days, ...result } });
  } catch (err) { next(err); }
});
app.delete('/api/demo-data/:batchId', requireLevel('admin'), (req, res, next) => {
  try {
    if (process.env.NODE_ENV === 'production') throw new HttpError(404, 'Örnek veri yönetimi üretim ortamında kapalıdır.');
    if (req.body?.confirmation !== 'REMOVE_SITE_DEMO_DATA') throw new HttpError(400, 'Örnek verileri kaldırmak için onay kodu gerekli.');
    const batchId = cleanText(req.params.batchId, 100);
    let removed = null;
    const tx = db.transaction(() => {
      const batch = demoBatchLedger(req.ctx, batchId)[0];
      if (!batch) throw new HttpError(404, 'Bu tesiste kaldırılabilir örnek veri grubu bulunamadı.');
      const rows = demoBatchSectionRows(req.ctx, batch.sectionIds);
      if (!rows.length) throw new HttpError(404, 'Bu örnek veri grubu zaten kaldırılmış.');
      const touchedRunIds = [...new Set([...batch.runIds, ...rows.map(row => row.shiftRunId)])];
      rows.forEach(row => {
        audit(req.ctx, 'production_section', row.id, 'delete_demo_data', reviewSnapshot(row, sectionDowntime(row.id)), null);
        db.prepare('DELETE FROM production_sections WHERE id=?').run(row.id);
      });
      let removedRunCount = 0;
      for (const runId of touchedRunIds) {
        const remaining = db.prepare(`SELECT COUNT(*) AS sectionCount,COALESCE(SUM(planned_minutes),0) AS allocated
          FROM production_sections WHERE shift_run_id=?`).get(runId);
        if (!remaining.sectionCount) {
          removedRunCount += db.prepare('DELETE FROM shift_runs WHERE id=? AND organization_id=? AND site_id=?')
            .run(runId, req.ctx.organizationId, req.ctx.siteId).changes;
        } else {
          db.prepare(`UPDATE shift_runs SET allocated_minutes=?,status=CASE WHEN ? >= capacity_minutes_snapshot-0.01 THEN 'complete' ELSE 'open' END
            WHERE id=? AND organization_id=? AND site_id=?`)
            .run(remaining.allocated, remaining.allocated, runId, req.ctx.organizationId, req.ctx.siteId);
        }
      }
      audit(req.ctx, 'demo_data_batch', batchId, 'remove', { sectionCount: rows.length, runCount: touchedRunIds.length },
        { removedSectionCount: rows.length, removedRunCount });
      removed = { sectionCount: rows.length, runCount: removedRunCount };
    });
    tx.immediate();
    res.json({ ok: true, removed });
  } catch (err) { next(err); }
});

function validateSection(input, context) {
  const plannedMinutes = Number(input?.plannedMinutes);
  const totalUnits = Number(input?.totalUnits);
  const scrapUnits = Number(input?.scrapUnits ?? 0);
  if (!Number.isFinite(plannedMinutes) || plannedMinutes <= 0 || plannedMinutes > 1440) throw new HttpError(400, 'Her ürün bölümü için planlı süre 0–1440 dakika arasında olmalı.');
  if (!Number.isSafeInteger(totalUnits) || totalUnits < 0 || !Number.isSafeInteger(scrapUnits) || scrapUnits < 0 || scrapUnits > totalUnits) throw new HttpError(400, 'Üretim ve fire adetleri geçerli tam sayı olmalı.');
  const rawDowntime = Array.isArray(input?.downtime) ? input.downtime : [];
  const downtime = rawDowntime.map(item => {
    const minutes = Number(item?.minutes);
    const reasonId = cleanText(item?.reasonId, 100);
    if (!Number.isFinite(minutes) || minutes < 0) throw new HttpError(400, 'Duruş süresi geçerli ve negatif olmayan bir sayı olmalı.');
    if (minutes > 0 && !reasonId) throw new HttpError(400, 'Her duruş için neden seçin.');
    if (minutes > 0) {
      const reason = db.prepare('SELECT id FROM downtime_reasons WHERE id=? AND site_id=? AND active=1').get(reasonId, context.siteId);
      if (!reason) throw new HttpError(400, 'Duruş nedeni bu tesiste bulunamadı.');
    }
    return { reasonId, minutes, note: cleanText(item?.note, 500) };
  }).filter(x => x.minutes > 0);
  const downMinutes = downtime.reduce((sum, item) => sum + item.minutes, 0);
  if (downMinutes >= plannedMinutes) throw new HttpError(400, 'Toplam duruş planlı süreden kısa olmalı.');
  const note = cleanText(input?.note, 1000);
  return { plannedMinutes, totalUnits, scrapUnits, downtime, downMinutes, note };
}

app.post('/api/shift-runs', requireLevel('operator'), (req, res, next) => {
  try {
    const machineId = cleanText(req.body?.machineId, 100);
    const shiftId = cleanText(req.body?.shiftId, 100);
    const workDate = cleanText(req.body?.workDate, 10);
    const sections = req.body?.sections;
    if (!validDate(workDate) || workDate > dateInZone(req.ctx.timezone)) throw new HttpError(400, 'Geçerli ve bugünden ileri olmayan bir vardiya tarihi seçin.');
    if (!Array.isArray(sections) || sections.length < 1 || sections.length > 30) throw new HttpError(400, 'En az bir, en fazla 30 ürün bölümü ekleyin.');
    const machine = db.prepare('SELECT id FROM machines WHERE id=? AND site_id=? AND active=1').get(machineId, req.ctx.siteId);
    const shift = db.prepare('SELECT id,planned_minutes FROM shifts WHERE id=? AND site_id=? AND active=1').get(shiftId, req.ctx.siteId);
    if (!machine || !shift) throw new HttpError(400, 'Makine veya vardiya bu tesiste bulunamadı.');
    if (req.ctx.role !== 'admin' && req.ctx.machineScopes.length && !req.ctx.machineScopes.includes(machineId)) throw new HttpError(403, 'Bu makine için kayıt girme yetkiniz yok.');
    const prepared = [];
    const productSeen = new Set();
    for (const item of sections) {
      const productId = cleanText(item?.productId, 100);
      if (!productId || productSeen.has(productId)) throw new HttpError(400, 'Her ürün bir vardiyada yalnızca bir bölümde yer alabilir.');
      productSeen.add(productId);
      const product = db.prepare('SELECT id,default_ideal_cycle_sec FROM products WHERE id=? AND organization_id=? AND active=1').get(productId, req.ctx.organizationId);
      if (!product) throw new HttpError(400, 'Ürün bu firmada bulunamadı.');
      const values = validateSection(item, req.ctx);
      const idealCycleSecSnapshot = currentIdealRate(machineId, productId, product.default_ideal_cycle_sec);
      if (!Number.isFinite(idealCycleSecSnapshot) || idealCycleSecSnapshot <= 0) throw new HttpError(400, 'Bu makine–ürün için ideal çevrim süresi tanımlayın.');
      if (!isWithinIdealRuntimeTolerance(values.totalUnits, idealCycleSecSnapshot, values.plannedMinutes - values.downMinutes)) {
        throw new HttpError(400, 'İdeal süre, net çalışma süresinin %110’unu aşıyor; adetleri, duruşları veya ideal hızı kontrol edin.');
      }
      prepared.push({ productId, idealCycleSecSnapshot, ...values });
    }
    const plannedToAdd = prepared.reduce((sum, x) => sum + x.plannedMinutes, 0);
    const runId = id();
    const sectionIds = prepared.map(() => id());
    const tx = db.transaction(() => {
      let run = db.prepare(`SELECT id,capacity_minutes_snapshot AS capacity,allocated_minutes AS allocated
        FROM shift_runs WHERE site_id=? AND machine_id=? AND shift_id=? AND work_date=?`).get(req.ctx.siteId, machineId, shiftId, workDate);
      if (!run) {
        db.prepare(`INSERT INTO shift_runs(id,organization_id,site_id,machine_id,shift_id,work_date,capacity_minutes_snapshot,allocated_minutes,created_by)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(runId, req.ctx.organizationId, req.ctx.siteId, machineId, shiftId, workDate, Number(shift.planned_minutes), 0, req.ctx.userId);
        run = { id: runId, capacity: Number(shift.planned_minutes), allocated: 0 };
      }
      const duplicates = db.prepare(`SELECT product_id FROM production_sections WHERE shift_run_id=? AND product_id IN (${prepared.map(() => '?').join(',')})`)
        .all(run.id, ...prepared.map(x => x.productId));
      if (duplicates.length) throw new HttpError(409, 'Bu vardiyada bu ürün için zaten üretim bölümü var.');
      if (Number(run.allocated) + plannedToAdd > Number(run.capacity) + 0.01) {
        throw new HttpError(409, `Planlı süre toplamı ${Number(run.allocated) + plannedToAdd} dakika; vardiya kapasitesi ${run.capacity} dakika.`);
      }
      const addSection = db.prepare(`INSERT INTO production_sections(id,shift_run_id,product_id,planned_minutes,total_units,scrap_units,ideal_cycle_sec_snapshot,note,created_by,updated_by)
        VALUES(?,?,?,?,?,?,?,?,?,?)`);
      const addDowntime = db.prepare('INSERT INTO downtime_events(id,production_section_id,reason_id,minutes,note) VALUES(?,?,?,?,?)');
      prepared.forEach((item, index) => {
        const sectionId = sectionIds[index];
        addSection.run(sectionId, run.id, item.productId, item.plannedMinutes, item.totalUnits, item.scrapUnits, item.idealCycleSecSnapshot, item.note, req.ctx.userId, req.ctx.userId);
        item.downtime.forEach(event => addDowntime.run(id(), sectionId, event.reasonId, event.minutes, event.note));
        audit(req.ctx, 'production_section', sectionId, 'create', null, { shiftRunId: run.id, productId: item.productId, plannedMinutes: item.plannedMinutes, idealCycleSecSnapshot: item.idealCycleSecSnapshot });
      });
      db.prepare(`UPDATE shift_runs SET allocated_minutes=allocated_minutes+?,status=CASE WHEN allocated_minutes+? >= capacity_minutes_snapshot-0.01 THEN 'complete' ELSE 'open' END
        WHERE id=?`).run(plannedToAdd, plannedToAdd, run.id);
      return { shiftRunId: run.id, sectionIds, capacityMinutes: Number(run.capacity), allocatedMinutes: Number(run.allocated) + plannedToAdd };
    });
    const result = tx.immediate();
    res.status(201).json({ ok: true, ...result });
  } catch (err) { next(err); }
});

app.post('/api/rates', requireLevel('admin'), (req, res, next) => {
  try {
    const machineId = cleanText(req.body?.machineId, 100);
    const productId = cleanText(req.body?.productId, 100);
    const raw = req.body?.idealCycleSec;
    const value = raw === '' || raw === null || raw === undefined || Number(raw) === 0 ? null : Number(raw);
    const machine = db.prepare('SELECT id FROM machines WHERE id=? AND site_id=? AND active=1').get(machineId, req.ctx.siteId);
    const product = db.prepare('SELECT id FROM products WHERE id=? AND organization_id=? AND active=1').get(productId, req.ctx.organizationId);
    if (!machine || !product) throw new HttpError(400, 'Makine veya ürün bu firmada bulunamadı.');
    if (value !== null && (!Number.isFinite(value) || value <= 0 || value > 86400)) throw new HttpError(400, 'İdeal süre 0’dan büyük ve en fazla 86400 saniye olmalı.');
    const tx = db.transaction(() => {
      const existing = db.prepare(`SELECT id,ideal_cycle_sec AS idealCycleSec FROM machine_product_rates
        WHERE machine_id=? AND product_id=? AND effective_to IS NULL`).get(machineId, productId);
      if (existing) db.prepare('UPDATE machine_product_rates SET effective_to=? WHERE id=?').run(nowIso(), existing.id);
      if (value !== null) {
        const rateId = id();
        db.prepare(`INSERT INTO machine_product_rates(id,machine_id,product_id,ideal_cycle_sec,effective_from,created_by)
          VALUES(?,?,?,?,?,?)`).run(rateId, machineId, productId, value, nowIso(), req.ctx.userId);
        audit(req.ctx, 'machine_product_rate', rateId, existing ? 'change' : 'create', existing || null, { machineId, productId, idealCycleSec: value });
      } else if (existing) {
        audit(req.ctx, 'machine_product_rate', existing.id, 'remove', existing, null);
      }
    });
    tx.immediate();
    res.json({ ok: true, machineId, productId, idealCycleSec: value });
  } catch (err) { next(err); }
});

app.get('/api/audit', requireLevel('supervisor'), (req, res) => {
  const rows = db.prepare(`SELECT a.id,a.entity_type AS entityType,a.entity_id AS entityId,a.action,a.created_at AS createdAt,
      u.name AS actorName,a.before_json AS beforeJson,a.after_json AS afterJson
    FROM audit_logs a JOIN users u ON u.id=a.actor_user_id
    WHERE a.organization_id=? AND a.site_id=? ORDER BY a.created_at DESC LIMIT 200`).all(req.ctx.organizationId, req.ctx.siteId);
  res.json({ audit: rows });
});

app.use('/api', (err, _req, res, _next) => {
  const isConstraint = String(err.code || '').startsWith('SQLITE_CONSTRAINT');
  const status = err.status || (isConstraint ? 409 : 500);
  if (status >= 500) console.error(JSON.stringify({ timestamp: nowIso(), level: 'error', event: 'api_error',
    requestId: _req.requestId, method: _req.method, path: _req.path, status, errorType: err.name, code: err.code || null }));
  const message = status === 500 ? 'Sunucu tarafında bir hata oluştu.'
    : (isConstraint ? 'Kayıt başka bir işlemle çakıştı veya zaten mevcut.' : err.message);
  res.status(status).json({ error: message });
});
app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  setHeaders(res, filePath) {
    if (['index.html','app.js','styles.css'].includes(path.basename(filePath))) res.setHeader('Cache-Control', 'no-store');
  },
}));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

let httpServer = null;
if (require.main === module) {
  httpServer = app.listen(PORT, HOST, () => console.log(`Fabrika Lite web MVP listening on ${HOST}:${PORT}`));
  let shuttingDown = false;
  const shutdown = signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ timestamp: nowIso(), level: 'info', event: 'shutdown_started', signal }));
    clearInterval(sessionCleanupTimer);
    const forceTimer = setTimeout(() => {
      console.error(JSON.stringify({ timestamp: nowIso(), level: 'error', event: 'shutdown_timeout' }));
      httpServer.closeAllConnections?.();
      try { db.close(); } catch (_) {}
      process.exit(1);
    }, 15_000);
    forceTimer.unref();
    httpServer.close(error => {
      clearTimeout(forceTimer);
      try { db.close(); } catch (closeError) { error ||= closeError; }
      if (error) {
        console.error(JSON.stringify({ timestamp: nowIso(), level: 'error', event: 'shutdown_failed', errorType: error.name }));
        process.exitCode = 1;
      }
    });
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}
module.exports = { app, db, passwordHash, passwordMatches, dateInZone };
