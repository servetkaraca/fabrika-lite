const crypto = require('node:crypto');

function countProductionHistory(db, organizationId, siteId) {
  const shiftRunCount = db.prepare(`SELECT COUNT(*) AS count FROM shift_runs WHERE organization_id=? AND site_id=?`)
    .get(organizationId, siteId).count;
  const productionSectionCount = db.prepare(`SELECT COUNT(*) AS count FROM production_sections ps
    JOIN shift_runs sr ON sr.id=ps.shift_run_id WHERE sr.organization_id=? AND sr.site_id=?`)
    .get(organizationId, siteId).count;
  const downtimeEventCount = db.prepare(`SELECT COUNT(*) AS count FROM downtime_events de
    JOIN production_sections ps ON ps.id=de.production_section_id JOIN shift_runs sr ON sr.id=ps.shift_run_id
    WHERE sr.organization_id=? AND sr.site_id=?`)
    .get(organizationId, siteId).count;
  return { shiftRunCount, productionSectionCount, downtimeEventCount };
}

function snapshotProductionHistory(db, organizationId, siteId) {
  const shiftRuns = db.prepare(`SELECT * FROM shift_runs WHERE organization_id=? AND site_id=? ORDER BY id`)
    .all(organizationId, siteId);
  const sections = db.prepare(`SELECT ps.* FROM production_sections ps JOIN shift_runs sr ON sr.id=ps.shift_run_id
    WHERE sr.organization_id=? AND sr.site_id=? ORDER BY ps.id`)
    .all(organizationId, siteId);
  const downtimeEvents = db.prepare(`SELECT de.* FROM downtime_events de
    JOIN production_sections ps ON ps.id=de.production_section_id JOIN shift_runs sr ON sr.id=ps.shift_run_id
    WHERE sr.organization_id=? AND sr.site_id=? ORDER BY de.id`)
    .all(organizationId, siteId);
  const sectionArchives = db.prepare(`SELECT psa.* FROM production_section_archives psa
    JOIN production_sections ps ON ps.id=psa.section_id JOIN shift_runs sr ON sr.id=ps.shift_run_id
    WHERE sr.organization_id=? AND sr.site_id=? ORDER BY psa.section_id`)
    .all(organizationId, siteId);
  const counts = {
    shiftRunCount: shiftRuns.length,
    productionSectionCount: sections.length,
    downtimeEventCount: downtimeEvents.length,
  };
  const fingerprint = crypto.createHash('sha256')
    .update(JSON.stringify({ shiftRuns, sections, downtimeEvents, sectionArchives }), 'utf8')
    .digest('hex');
  return { counts, fingerprint };
}

function fingerprintOrganizationBackup(backup) {
  const snapshot = {
    organization: backup.organization,
    sites: backup.sites,
    counts: backup.counts,
    data: backup.data,
  };
  return crypto.createHash('sha256').update(JSON.stringify(snapshot), 'utf8').digest('hex');
}

module.exports = { countProductionHistory, snapshotProductionHistory, fingerprintOrganizationBackup };
