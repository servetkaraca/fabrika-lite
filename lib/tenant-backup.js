const crypto = require('node:crypto');

const BACKUP_FORMAT = 'fabrika-lite-organization-backup';
const BACKUP_VERSION = 2;
const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
const MAX_BACKUP_ROWS = 100_000;
const DATA_TABLES = [
  { key: 'machines', table: 'machines', label: 'makine' },
  { key: 'products', table: 'products', label: 'ürün' },
  { key: 'shifts', table: 'shifts', label: 'vardiya' },
  { key: 'downtimeReasons', table: 'downtime_reasons', label: 'duruş nedeni' },
  { key: 'rates', table: 'machine_product_rates', label: 'makine–ürün hızı' },
  { key: 'shiftRuns', table: 'shift_runs', label: 'vardiya kaydı' },
  { key: 'sections', table: 'production_sections', label: 'üretim bölümü' },
  { key: 'sectionArchives', table: 'production_section_archives', label: 'arşiv işareti' },
  { key: 'downtimeEvents', table: 'downtime_events', label: 'duruş detayı' },
  { key: 'auditLogs', table: 'audit_logs', label: 'audit kaydı' },
];
const LEGACY_DATA_TABLES = DATA_TABLES.filter(({ key }) => key !== 'sectionArchives');

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}
function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function signatureMatches(actual, expected) {
  if (typeof actual !== 'string' || !/^[a-f0-9]{64}$/i.test(actual) || !/^[a-f0-9]{64}$/i.test(expected || '')) return false;
  return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}
function rowsForSites(db, table, siteIds, orderBy = 'id') {
  if (!siteIds.length) return [];
  const placeholders = siteIds.map(() => '?').join(',');
  return db.prepare(`SELECT * FROM ${table} WHERE site_id IN (${placeholders}) ORDER BY ${orderBy}`).all(...siteIds);
}
function createOrganizationBackup(db, ctx, { id, nowIso }) {
  const buildBackup = () => {
    const organization = db.prepare(`SELECT id,name FROM organizations WHERE id=? AND status='active'`).get(ctx.organizationId);
    if (!organization) throw httpError(404, 'Etkin firma bulunamadı.');
    const sites = db.prepare(`SELECT id,organization_id,name,timezone,industry_template,active
      FROM sites WHERE organization_id=? ORDER BY id`).all(ctx.organizationId);
    const siteIds = sites.map(site => site.id);
    const data = {
      machines: rowsForSites(db, 'machines', siteIds),
      products: db.prepare('SELECT * FROM products WHERE organization_id=? ORDER BY id').all(ctx.organizationId),
      shifts: rowsForSites(db, 'shifts', siteIds),
      downtimeReasons: rowsForSites(db, 'downtime_reasons', siteIds),
      rates: db.prepare(`SELECT r.* FROM machine_product_rates r
        JOIN machines m ON m.id=r.machine_id JOIN sites s ON s.id=m.site_id
        JOIN products p ON p.id=r.product_id
        WHERE s.organization_id=? AND p.organization_id=? ORDER BY r.id`).all(ctx.organizationId, ctx.organizationId),
      shiftRuns: db.prepare('SELECT * FROM shift_runs WHERE organization_id=? ORDER BY id').all(ctx.organizationId),
      sections: db.prepare(`SELECT ps.* FROM production_sections ps JOIN shift_runs sr ON sr.id=ps.shift_run_id
        WHERE sr.organization_id=? ORDER BY ps.id`).all(ctx.organizationId),
      sectionArchives: db.prepare(`SELECT psa.* FROM production_section_archives psa
        JOIN production_sections ps ON ps.id=psa.section_id JOIN shift_runs sr ON sr.id=ps.shift_run_id
        WHERE sr.organization_id=? ORDER BY psa.section_id`).all(ctx.organizationId),
      downtimeEvents: db.prepare(`SELECT de.* FROM downtime_events de JOIN production_sections ps ON ps.id=de.production_section_id
        JOIN shift_runs sr ON sr.id=ps.shift_run_id WHERE sr.organization_id=? ORDER BY de.id`).all(ctx.organizationId),
      auditLogs: db.prepare('SELECT * FROM audit_logs WHERE organization_id=? ORDER BY id').all(ctx.organizationId),
  };
  const totalRows = Object.values(data).reduce((sum, rows) => sum + rows.length, 0);
  if (totalRows > MAX_BACKUP_ROWS) throw httpError(413, `Firma yedeği en fazla ${MAX_BACKUP_ROWS.toLocaleString('tr-TR')} kayıt içerebilir.`);
  const counts = { sites: sites.length, ...Object.fromEntries(Object.entries(data).map(([key, rows]) => [key, rows.length])) };
  const payload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    appVersion: require('../package.json').version,
    backupId: id(),
    createdAt: nowIso(),
    organization,
    sites,
    counts,
    data,
  };
  const serializedPayload = JSON.stringify(payload);
  if (Buffer.byteLength(serializedPayload, 'utf8') > MAX_BACKUP_BYTES) throw httpError(413, 'Firma yedeği 20 MB sınırını aşıyor; sunucu düzeyinde yedekleme kullanın.');
  return { ...payload, checksum: sha256(serializedPayload) };
  };
  return db.transaction(buildBackup).deferred();
}
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function tableColumnInfo(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all();
}
function validateRows(db, key, table, rows) {
  if (!Array.isArray(rows)) throw httpError(400, `Yedek dosyasındaki ${key} listesi bozuk.`);
  const columnInfo = tableColumnInfo(db, table);
  const columns = columnInfo.map(column => column.name);
  const identityColumn = columns.includes('id') ? 'id' : columns.includes('section_id') ? 'section_id' : null;
  if (!identityColumn) throw new Error(`Backup table ${table} has no supported identity column.`);
  const ids = new Set();
  for (const row of rows) {
    if (!isPlainObject(row)) throw httpError(400, `Yedek dosyasında geçersiz ${key} kaydı var.`);
    const rowKeys = Object.keys(row);
    if (rowKeys.length !== columns.length || columns.some(column => !Object.hasOwn(row, column))) {
      throw httpError(400, `Yedek dosyasındaki ${key} alanları bu uygulama sürümüyle uyumlu değil.`);
    }
    for (const column of columnInfo) {
      const value = row[column.name];
      const declaredType = String(column.type || '').toUpperCase();
      if (value == null) {
        if (column.notnull || column.pk) throw httpError(400, `Yedek dosyasında eksik ${key} alanı var.`);
        continue;
      }
      const validType = declaredType.includes('INT') ? typeof value === 'number' && Number.isInteger(value)
        : /REAL|FLOA|DOUB|NUMERIC|DECIMAL/.test(declaredType) ? typeof value === 'number' && Number.isFinite(value)
          : /TEXT|CHAR|CLOB/.test(declaredType) ? typeof value === 'string' : false;
      if (!validType) throw httpError(400, `Yedek dosyasındaki ${key} alan türü geçersiz.`);
      if (['active','crosses_midnight'].includes(column.name) && value !== 0 && value !== 1) {
        throw httpError(400, `Yedek dosyasındaki ${key} etkinlik alanı geçersiz.`);
      }
    }
    const identity = row[identityColumn];
    if (typeof identity !== 'string' || identity.length < 1 || identity.length > 100) throw httpError(400, `Yedek dosyasında geçersiz ${key} kimliği var.`);
    if (ids.has(identity)) throw httpError(400, `Yedek dosyasında yinelenen ${key} kimliği var.`);
    ids.add(identity);
  }
  return { columns, ids, identityColumn };
}
function parseAndValidateBackup(db, ctx, rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) throw httpError(400, 'Yedek dosyası boş.');
  if (Buffer.byteLength(rawText, 'utf8') > MAX_BACKUP_BYTES) throw httpError(413, 'Yedek dosyası en fazla 20 MB olabilir.');
  let document;
  try { document = JSON.parse(rawText.replace(/^\uFEFF/, '')); }
  catch (_) { throw httpError(400, 'Yedek dosyası geçerli JSON değil.'); }
  if (!isPlainObject(document)) throw httpError(400, 'Yedek dosyası biçimi geçersiz.');
  const allowedDocumentKeys = ['format','version','appVersion','backupId','createdAt','organization','sites','counts','data','checksum'];
  if (Object.keys(document).length !== allowedDocumentKeys.length || allowedDocumentKeys.some(key => !Object.hasOwn(document, key))) {
    throw httpError(400, 'Yedek dosyasında beklenmeyen veya eksik alan var.');
  }
  const { checksum, ...payload } = document;
  if (!signatureMatches(checksum, sha256(JSON.stringify(payload)))) throw httpError(400, 'Yedek dosyasının checksum doğrulaması başarısız. Dosya bozuk veya değiştirilmiş olabilir.');
  if (document.format !== BACKUP_FORMAT || ![1, BACKUP_VERSION].includes(document.version)) throw httpError(400, 'Bu yedek biçimi desteklenmiyor.');
  const dataTables = document.version === 1 ? LEGACY_DATA_TABLES : DATA_TABLES;
  if (!isPlainObject(document.organization) || Object.keys(document.organization).length !== 2
    || !Object.hasOwn(document.organization, 'id') || !Object.hasOwn(document.organization, 'name')
    || document.organization.id !== ctx.organizationId) {
    throw httpError(403, 'Bu yedek dosyası başka bir firmaya ait; yalnızca aynı firma yedeği geri yüklenebilir.');
  }
  if (typeof document.organization.name !== 'string' || document.organization.name.length > 200
    || typeof document.appVersion !== 'string' || document.appVersion.length > 40
    || typeof document.backupId !== 'string' || document.backupId.length < 1 || document.backupId.length > 100
    || typeof document.createdAt !== 'string' || document.createdAt.length > 50 || !Number.isFinite(Date.parse(document.createdAt))) {
    throw httpError(400, 'Yedek dosyasının firma veya sürüm bilgisi geçersiz.');
  }
  if (!Array.isArray(document.sites) || !isPlainObject(document.data) || !isPlainObject(document.counts)) {
    throw httpError(400, 'Yedek dosyasının veri bölümleri eksik.');
  }
  const siteIds = new Set();
  const siteKeys = ['id','organization_id','name','timezone','industry_template','active'];
  for (const site of document.sites) {
    if (!isPlainObject(site) || Object.keys(site).length !== siteKeys.length || siteKeys.some(key => !Object.hasOwn(site, key))
      || typeof site.id !== 'string' || site.id.length < 1 || site.id.length > 100
      || site.organization_id !== ctx.organizationId || typeof site.name !== 'string' || typeof site.timezone !== 'string'
      || typeof site.industry_template !== 'string' || (site.active !== 0 && site.active !== 1) || siteIds.has(site.id)) {
      throw httpError(400, 'Yedek dosyasındaki tesis kapsamı geçersiz.');
    }
    siteIds.add(site.id);
  }
  if (!siteIds.has(ctx.siteId)) throw httpError(403, 'Yedek dosyası açık olan tesisi kapsamıyor.');
  const currentSiteIds = new Set(db.prepare('SELECT id FROM sites WHERE organization_id=?').all(ctx.organizationId).map(row => row.id));
  for (const siteId of siteIds) {
    if (!currentSiteIds.has(siteId)) throw httpError(409, 'Yedekteki bir tesis artık bu firmada bulunmuyor. Veri değiştirilmedi.');
  }
  const tableInfo = {};
  for (const { key, table } of dataTables) {
    const result = validateRows(db, key, table, document.data[key]);
    tableInfo[key] = result;
  }
  if (Object.keys(document.data).length !== dataTables.length || dataTables.some(({ key }) => !Object.hasOwn(document.data, key))) {
    throw httpError(400, 'Yedek dosyasındaki veri tabloları geçersiz.');
  }
  const totalRows = Object.values(document.data).reduce((sum, rows) => sum + rows.length, 0);
  if (totalRows > MAX_BACKUP_ROWS) throw httpError(413, `Yedekte en fazla ${MAX_BACKUP_ROWS.toLocaleString('tr-TR')} kayıt bulunabilir.`);
  const expectedCounts = { sites: document.sites.length, ...Object.fromEntries(dataTables.map(({ key }) => [key, document.data[key].length])) };
  for (const [key, value] of Object.entries(expectedCounts)) {
    if (document.counts[key] !== value) throw httpError(400, 'Yedek dosyasının kayıt sayısı özeti tutarsız.');
  }
  if (Object.keys(document.counts).length !== Object.keys(expectedCounts).length) throw httpError(400, 'Yedek dosyasının kayıt sayısı özeti geçersiz.');
  validateTenantReferences(db, ctx, document, dataTables);
  return { document, tableInfo, siteIds, dataTables };
}
function validateTenantReferences(db, ctx, document, dataTables) {
  const data = document.data;
  const siteIds = new Set(document.sites.map(site => site.id));
  const machineSite = new Map(data.machines.map(row => [row.id, row.site_id]));
  const shiftSite = new Map(data.shifts.map(row => [row.id, row.site_id]));
  const reasonSite = new Map(data.downtimeReasons.map(row => [row.id, row.site_id]));
  const productIds = new Set(data.products.map(row => row.id));
  const runSite = new Map(data.shiftRuns.map(row => [row.id, row.site_id]));
  const sectionRun = new Map(data.sections.map(row => [row.id, row.shift_run_id]));
  const userBelongsToOrganization = db.prepare(`SELECT 1 FROM role_assignments WHERE user_id=? AND organization_id=? LIMIT 1`);
  const assertOrganizationUser = (userId, required = false) => {
    if (userId == null) {
      if (required) throw httpError(400, 'Yedek dosyasında zorunlu kullanıcı kimliği eksik.');
      return;
    }
    if (typeof userId !== 'string' || userId.length < 1 || userId.length > 100) {
      throw httpError(400, 'Yedek dosyasında geçersiz kullanıcı kimliği var.');
    }
    if (!userBelongsToOrganization.get(userId, ctx.organizationId)) {
      throw httpError(409, 'Yedekteki bir kayıt kullanıcısı bu firmada bulunmuyor; kullanıcı hesapları ve yetkileri geri yüklenmedi.');
    }
  };
  for (const row of data.machines) if (!siteIds.has(row.site_id)) throw httpError(400, 'Yedek dosyasında firmaya ait olmayan makine kapsamı var.');
  for (const row of data.products) if (row.organization_id !== ctx.organizationId) throw httpError(400, 'Yedek dosyasında firmaya ait olmayan ürün var.');
  for (const row of [...data.shifts, ...data.downtimeReasons]) if (!siteIds.has(row.site_id)) throw httpError(400, 'Yedek dosyasında firmaya ait olmayan tesis tanımı var.');
  for (const row of data.rates) {
    if (!machineSite.has(row.machine_id) || !productIds.has(row.product_id)) throw httpError(400, 'Yedek dosyasında makine–ürün hızı kapsamı geçersiz.');
    assertOrganizationUser(row.created_by);
  }
  for (const row of data.shiftRuns) {
    if (row.organization_id !== ctx.organizationId || !siteIds.has(row.site_id)
      || machineSite.get(row.machine_id) !== row.site_id || shiftSite.get(row.shift_id) !== row.site_id) {
      throw httpError(400, 'Yedek dosyasında vardiya kaydı kapsamı geçersiz.');
    }
    assertOrganizationUser(row.created_by, true);
  }
  for (const row of data.sections) {
    if (!runSite.has(row.shift_run_id) || !productIds.has(row.product_id)) {
      throw httpError(400, 'Yedek dosyasında üretim bölümü kapsamı geçersiz.');
    }
    assertOrganizationUser(row.created_by, true);
    assertOrganizationUser(row.updated_by, true);
    assertOrganizationUser(row.reviewed_by);
  }
  for (const row of data.sectionArchives || []) {
    if (!sectionRun.has(row.section_id)) throw httpError(400, 'Yedek dosyasında arşiv işareti olmayan bir üretim bölümü var.');
    assertOrganizationUser(row.archived_by, true);
  }
  for (const row of data.downtimeEvents) {
    const siteId = runSite.get(sectionRun.get(row.production_section_id));
    if (!siteId || reasonSite.get(row.reason_id) !== siteId) throw httpError(400, 'Yedek dosyasında duruş detayı kapsamı geçersiz.');
  }
  for (const row of data.auditLogs) {
    if (row.organization_id !== ctx.organizationId || !siteIds.has(row.site_id)) throw httpError(400, 'Yedek dosyasındaki audit kapsamı geçersiz.');
    assertOrganizationUser(row.actor_user_id, true);
  }
}
function rowMatches(existing, row, columns) {
  return columns.every(column => existing[column] === row[column] || (existing[column] == null && row[column] == null));
}
function assertNoNaturalConflict(db, table, row) {
  let conflict = null;
  if (table === 'machines') conflict = db.prepare('SELECT id FROM machines WHERE site_id=? AND code=? COLLATE NOCASE AND id<>?').get(row.site_id, row.code, row.id);
  else if (table === 'products') conflict = db.prepare('SELECT id FROM products WHERE organization_id=? AND code=? COLLATE NOCASE AND id<>?').get(row.organization_id, row.code, row.id);
  else if (table === 'shifts') conflict = db.prepare('SELECT id FROM shifts WHERE site_id=? AND name=? COLLATE NOCASE AND id<>?').get(row.site_id, row.name, row.id);
  else if (table === 'downtime_reasons') conflict = db.prepare('SELECT id FROM downtime_reasons WHERE site_id=? AND name=? COLLATE NOCASE AND id<>?').get(row.site_id, row.name, row.id);
  else if (table === 'machine_product_rates' && row.effective_to == null) {
    conflict = db.prepare(`SELECT id FROM machine_product_rates WHERE machine_id=? AND product_id=? AND effective_to IS NULL AND id<>?`)
      .get(row.machine_id, row.product_id, row.id);
  } else if (table === 'shift_runs') {
    conflict = db.prepare(`SELECT id FROM shift_runs WHERE site_id=? AND machine_id=? AND shift_id=? AND work_date=? AND id<>?`)
      .get(row.site_id, row.machine_id, row.shift_id, row.work_date, row.id);
  } else if (table === 'production_sections') {
    conflict = db.prepare(`SELECT id FROM production_sections WHERE shift_run_id=? AND product_id=? AND id<>?`)
      .get(row.shift_run_id, row.product_id, row.id);
  }
  if (conflict) throw httpError(409, `Yedekteki ${table} kaydı mevcut farklı bir kimlik veya benzersiz alanla çakışıyor. Hiçbir değişiklik yapılmadı.`);
}
function insertRows(db, ctx, validated, { id, audit, nowIso }) {
  const { document, tableInfo } = validated;
  const dataTables = validated.dataTables || DATA_TABLES;
  const inserted = Object.fromEntries(dataTables.map(({ key }) => [key, 0]));
  const duplicates = Object.fromEntries(dataTables.map(({ key }) => [key, 0]));
  const insertStatements = new Map();
  for (const { key, table } of dataTables) {
    const columns = tableInfo[key].columns;
    const statement = db.prepare(`INSERT INTO ${table}(${columns.map(column => `"${column}"`).join(',')}) VALUES(${columns.map(() => '?').join(',')})`);
    insertStatements.set(key, statement);
  }
  for (const { key, table } of dataTables) {
    const { columns, identityColumn } = tableInfo[key];
    const findExisting = db.prepare(`SELECT * FROM ${table} WHERE "${identityColumn}"=?`);
    for (const row of document.data[key]) {
      const existing = findExisting.get(row[identityColumn]);
      if (existing) {
        if (!rowMatches(existing, row, columns)) throw httpError(409, `Yedekteki ${key} kaydının kimliği mevcut ama içeriği farklı. Hiçbir veri değiştirilmedi.`);
        duplicates[key]++;
        continue;
      }
      assertNoNaturalConflict(db, table, row);
      insertStatements.get(key).run(...columns.map(column => row[column]));
      inserted[key]++;
    }
  }
  const totalInserted = Object.values(inserted).reduce((sum, count) => sum + count, 0);
  const totalDuplicates = Object.values(duplicates).reduce((sum, count) => sum + count, 0);
  audit(ctx, 'organization_backup', document.backupId, 'restore', null, {
    backupCreatedAt: document.createdAt, inserted, duplicates, totalInserted, totalDuplicates,
  });
  return {
    ok: true, mode: 'restore', backup: { id: document.backupId, createdAt: document.createdAt, organizationName: document.organization.name },
    counts: document.counts, inserted, duplicates, totalInserted, totalDuplicates,
  };
}
function restoreOrganizationBackup(db, ctx, rawText, dependencies, dryRun) {
  const validated = parseAndValidateBackup(db, ctx, rawText);
  const rollback = Symbol('backup-preview-rollback');
  let previewResult;
  const tx = db.transaction(() => {
    const result = insertRows(db, ctx, validated, dependencies);
    if (dryRun) { previewResult = result; throw rollback; }
    return result;
  });
  try { return tx.immediate(); }
  catch (error) {
    if (dryRun && error === rollback) return { ...previewResult, mode: 'preview' };
    throw error;
  }
}

module.exports = {
  BACKUP_FORMAT, BACKUP_VERSION, MAX_BACKUP_BYTES,
  createOrganizationBackup, parseAndValidateBackup, restoreOrganizationBackup,
};
