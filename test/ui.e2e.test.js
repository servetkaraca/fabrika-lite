'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabrika-ui-e2e-'));
process.env.DB_FILE = path.join(tempDir, 'ui.sqlite');
process.env.FABRIKA_DEMO_DAYS = '10';
process.env.SESSION_SECRET = 'test-only-ui-e2e-session-secret';
process.env.PREVIEW_SESSION_HEADER = 'true';
const { app, db } = require('../server');
let server;
let base;
const openWindows = [];

before(() => new Promise(resolve => {
  server = app.listen(0, '127.0.0.1', () => {
    // Node fetch keeps sockets alive; leave idle connections open longer than this multi-page flow.
    server.keepAliveTimeout = 60_000;
    server.headersTimeout = 65_000;
    base = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
}));
after(async () => {
  openWindows.forEach(window => window.close());
  await new Promise(resolve => server.close(resolve));
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, description, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${description}`);
}
function totp(secret, step = Math.floor(Date.now() / 30_000)) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0;
  const bytes = [];
  for (const char of secret) {
    value = (value << 5) | alphabet.indexOf(char); bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
    value &= (1 << bits) - 1;
  }
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = digest.at(-1) & 15;
  const binary = (((digest[offset] & 127) << 24) | ((digest[offset + 1] & 255) << 16)
    | ((digest[offset + 2] & 255) << 8) | (digest[offset + 3] & 255)) >>> 0;
  return String(binary % 1_000_000).padStart(6, '0');
}
async function openPage(url = base, { emptyRecords = false } = {}) {
  const dom = await JSDOM.fromURL(url, {
    runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true,
    beforeParse(window) {
      window.scrollTo = () => {};
      window.print = () => { window.__printCalled = true; };
      window.confirm = () => true;
      window.URL.createObjectURL = blob => { window.__downloadedBlob = blob; return 'blob:fabrika-ui-test'; };
      window.URL.revokeObjectURL = () => {};
      const nativeAnchorClick = window.HTMLAnchorElement.prototype.click;
      window.HTMLAnchorElement.prototype.click = function click() {
        if (this.download) { window.__downloadedFile = this.download; return; }
        return nativeAnchorClick.call(this);
      };
      window.fetch = async (input, options = {}) => {
        const target = new URL(typeof input === 'string' ? input : input.url, window.location.href);
        if (emptyRecords && target.pathname === '/api/records') {
          return new Response(JSON.stringify({ records: [] }), {
            status: 200, headers: { 'Content-Type': 'application/json' },
          });
        }
        let response;
        try {
          response = await globalThis.fetch(target, {
            method: options.method || 'GET', headers: new Headers(options.headers || {}),
            body: options.body, redirect: 'manual',
          });
        } catch (error) {
          window.__fetchFailures ||= [];
          window.__fetchFailures.push({ path: target.pathname, method: options.method || 'GET', message: error.message, cause: error.cause?.code, detail: error.cause?.message });
          throw error;
        }
        if (target.pathname === '/api/production-history-cleanup/backup' && response.ok) {
          window.__cleanupBackupResponse = await response.clone().json();
        }
        return response;
      };
    },
  });
  openWindows.push(dom.window);
  return dom;
}
function submit(window, selector) {
  const form = window.document.querySelector(selector);
  assert.ok(form, `expected form ${selector}`);
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
}

// Real app.js is loaded into JSDOM; API calls go to an isolated local test server.
test('browser UI restores analytics, verifies cleanup backups, and completes MFA and invitation workflows', async () => {
  const adminDom = await openPage(base, { emptyRecords: true });
  const window = adminDom.window, document = window.document;
  await waitFor(() => document.querySelector('#loginForm'), 'login form');
  submit(window, '#loginForm');
  await waitFor(() => document.querySelector('.app-shell'), 'demo admin login');
  assert.match(document.querySelector('.card.empty').textContent, /Henüz vardiya kaydı yok/, 'an empty dashboard explains the first action to the operator');
  for (const detail of ['Planlı süre nereye gitti?', 'Günlük OEE eğilimi', 'Önce bunlara bakın', 'Vardiya karşılaştırması', 'Raporu yazdır']) {
    assert.ok(document.body.textContent.includes(detail), `dashboard restores the original detail: ${detail}`);
  }
  assert.match(document.body.textContent, /hedef OEE 75%/);
  assert.ok(document.querySelector('#oeeGuide'), 'dashboard includes an expandable OEE explanation');
  assert.match(document.querySelector('#oeeGuide').textContent, /PLC\/ERP canlı telemetrisi bağlı değildir/,
    'dashboard copy makes clear that values come from manual entry, not a machine connection');
  document.querySelector('#oeeGuide summary').click();
  assert.equal(document.querySelector('#oeeGuide').open, true, 'OEE formula guide expands on request');
  for (const metric of ['Kullanılabilirlik', 'Performans', 'Kalite', 'OEE']) {
    assert.ok(document.querySelector('#oeeGuide').textContent.includes(metric), `formula guide includes ${metric}`);
  }
  assert.match(document.querySelector('#oeeGuide').textContent, /Σ, seçili dönemdeki tüm ürün bölümlerinin toplamını/);

  const dataDom = await openPage(base);
  const dataWindow = dataDom.window, dataDocument = dataWindow.document;
  await waitFor(() => dataDocument.querySelector('#loginForm'), 'seeded dashboard login');
  submit(dataWindow, '#loginForm');
  await waitFor(() => dataDocument.querySelector('.app-shell') || dataDocument.querySelector('#loginError'), 'seeded demo dashboard login result');
  assert.ok(dataDocument.querySelector('.app-shell'), `seeded demo login failed: ${dataDocument.querySelector('#loginError')?.textContent || 'unknown error'}`);
  assert.ok(dataDocument.querySelector('.demo-data-notice'), 'dashboard labels seeded sample values as fictional');
  assert.ok(dataDocument.querySelector('.demo-row-badge'), 'record rows identify sample entries');
  assert.ok(dataDocument.querySelector('.loss-stack'), 'seed history renders a balanced production loss breakdown');
  for (const formula of ['=1+1', '+SUM(A1:A2)', '-1+2', '@SUM(A1:A2)', '  =1+1', '\t=1+1', '\u0000=1+1']) {
    assert.ok(dataWindow.csvCell(formula).startsWith("'"), `CSV output neutralizes spreadsheet formula input: ${JSON.stringify(formula)}`);
  }
  assert.equal(dataWindow.csvCell('normal;value'), '"normal;value"', 'CSV still quotes the configured semicolon delimiter');
  assert.ok(dataDocument.querySelectorAll('.oee-trend-svg circle').length >= 2, 'multiple seeded dates render a daily OEE chart');
  assert.ok(dataDocument.querySelectorAll('.dash-grid .chart-card:first-child .chart-row').length >= 2, 'machine OEE comparisons render for the seeded machines');
  assert.ok(dataDocument.querySelectorAll('.insight-shift-grid table tbody tr').length >= 2, 'shift comparison contains actual production rows');
  const periods = [...dataDocument.querySelector('#periodSelect').options].map(option => option.value);
  assert.deepEqual(periods, ['today','7','30','month','all'], 'dashboard offers today, week, month, 30-day, and all-time views');
  dataDocument.querySelector('#periodSelect').value = '7';
  dataDocument.querySelector('#periodSelect').dispatchEvent(new dataWindow.Event('change', { bubbles: true }));
  dataDocument.querySelector('#machineFilter').value = 'machine-cnc-1';
  dataDocument.querySelector('#machineFilter').dispatchEvent(new dataWindow.Event('change', { bubbles: true }));
  assert.equal(dataDocument.querySelectorAll('.dash-grid .chart-card:first-child .chart-row').length, 1, 'machine filter narrows the production comparison');
  dataDocument.querySelector('#printReport').click();
  assert.equal(dataWindow.__printCalled, true, 'dashboard report invokes the print action');

  dataDocument.querySelector('.nav-item[data-page="records"]').click();
  await waitFor(() => dataDocument.querySelector('#recordSearch'), 'production records and filters');
  const recordRowsSelector = '#recordTable tbody tr.production-record-row';
  const initialRecordRows = dataDocument.querySelectorAll(recordRowsSelector).length;
  assert.ok(initialRecordRows > 0, 'seeded production records render in the records screen');
  dataWindow.eval('state.records[0].note = "=1+1"');
  dataDocument.querySelector('#exportCsv').click();
  assert.match(dataWindow.__downloadedFile, /\.csv$/);
  const exportedCsv = await new Promise((resolve, reject) => {
    const reader = new dataWindow.FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error('CSV export could not be read in the test harness'));
    reader.readAsText(dataWindow.__downloadedBlob);
  });
  assert.ok(exportedCsv.includes(";'=1+1;"), 'exported free-text fields are inert when opened as a spreadsheet');
  for (const id of ['recordFrom','recordTo','recordMachine','recordProduct','recordReviewStatus']) {
    assert.ok(dataDocument.querySelector(`#${id}`), `records screen exposes the ${id} filter`);
  }
  assert.match(dataDocument.querySelector('#recordVisibleCount').textContent, new RegExp(`${initialRecordRows}`));
  const machineFilter = dataDocument.querySelector('#recordMachine');
  assert.ok(machineFilter.options.length > 1, 'machine choices are based on records visible to this site/session');
  machineFilter.value = machineFilter.options[1].value;
  machineFilter.dispatchEvent(new dataWindow.Event('change', { bubbles: true }));
  const machineFilteredRows = dataDocument.querySelectorAll(recordRowsSelector).length;
  assert.ok(machineFilteredRows > 0 && machineFilteredRows < initialRecordRows, 'machine filter narrows the records table');
  dataDocument.querySelector('#resetRecordFilters').click();
  assert.equal(dataDocument.querySelectorAll(recordRowsSelector).length, initialRecordRows, 'reset restores the unfiltered record list');
  const productFilter = dataDocument.querySelector('#recordProduct');
  assert.ok(productFilter.options.length > 1, 'product choices include historical product snapshots');
  productFilter.value = productFilter.options[1].value;
  productFilter.dispatchEvent(new dataWindow.Event('change', { bubbles: true }));
  assert.ok(dataDocument.querySelectorAll(recordRowsSelector).length > 0, 'product filter finds matching production sections');
  dataDocument.querySelector('#resetRecordFilters').click();
  const firstRecordRow = dataDocument.querySelector(recordRowsSelector);
  const [day,month,year] = firstRecordRow.cells[0].textContent.split('.');
  const recordDate = `${year}-${month}-${day}`;
  const fromFilter = dataDocument.querySelector('#recordFrom'), toFilter = dataDocument.querySelector('#recordTo');
  fromFilter.value = recordDate; toFilter.value = recordDate;
  fromFilter.dispatchEvent(new dataWindow.Event('change', { bubbles: true }));
  toFilter.dispatchEvent(new dataWindow.Event('change', { bubbles: true }));
  assert.ok(dataDocument.querySelectorAll(recordRowsSelector).length > 0, 'inclusive date range filters retain matching-day entries');
  const nextDay = new Date(`${recordDate}T12:00:00`); nextDay.setDate(nextDay.getDate() + 1);
  fromFilter.value = nextDay.toISOString().slice(0,10);
  fromFilter.dispatchEvent(new dataWindow.Event('change', { bubbles: true }));
  assert.match(dataDocument.querySelector('#recordTable').textContent, /Tarih aralığını kontrol edin/, 'reversed date ranges are explained rather than silently misapplied');
  dataDocument.querySelector('#resetRecordFilters').click();
  const pendingFilter = dataDocument.querySelector('#recordReviewStatus');
  pendingFilter.value = 'pending'; pendingFilter.dispatchEvent(new dataWindow.Event('change', { bubbles: true }));
  assert.ok(dataDocument.querySelectorAll(recordRowsSelector).length > 0, 'review-status filter surfaces records awaiting approval');
  dataDocument.querySelector('#resetRecordFilters').click();
  const searchValue = firstRecordRow.cells[1].textContent.split(' · ')[0].trim();
  const recordSearch = dataDocument.querySelector('#recordSearch');
  recordSearch.value = searchValue; recordSearch.dispatchEvent(new dataWindow.Event('input', { bubbles: true }));
  assert.ok(dataDocument.querySelectorAll(recordRowsSelector).length > 0, 'text search includes machine codes');
  dataDocument.querySelector('#resetRecordFilters').click();
  const reviewButton = dataDocument.querySelector(`${recordRowsSelector} [data-toggle-review]`);
  assert.ok(reviewButton, 'review controls remain available after the filter table rerenders');
  const reviewRow = dataDocument.querySelector(`#reviewRow-${reviewButton.dataset.toggleReview}`);
  reviewButton.click();
  assert.equal(reviewRow.hidden, false, 'review editor is rebound after filter changes');
  const archiveButton = dataDocument.querySelector(`${recordRowsSelector} [data-toggle-archive]`);
  assert.ok(archiveButton, 'admins can open the reversible record-archive confirmation');
  const archiveTarget = archiveButton.dataset.toggleArchive;
  archiveButton.click();
  const archiveForm = dataDocument.querySelector(`[data-archive-record-form="${archiveTarget}"]`);
  assert.ok(archiveForm && !archiveForm.closest('tr').hidden);
  const archiveReason = archiveForm.querySelector('[name="reason"]');
  archiveReason.value = 'UI parity check'; archiveReason.dispatchEvent(new dataWindow.Event('input', { bubbles: true }));
  const archiveConfirmation = archiveForm.querySelector('[name="confirmation"]');
  archiveConfirmation.value = 'ARCHIVE_PRODUCTION_SECTION'; archiveConfirmation.dispatchEvent(new dataWindow.Event('input', { bubbles: true }));
  assert.equal(archiveForm.querySelector('[data-record-state-submit]').disabled, false,
    'the UI requires an audit reason and exact archive phrase before enabling the action');
  submit(dataWindow, `[data-archive-record-form="${archiveTarget}"]`);
  try {
    await waitFor(() => !dataDocument.querySelector(`${recordRowsSelector} [data-toggle-archive="${archiveTarget}"]`), 'record removal from active list');
  } catch (error) {
    throw new Error(`${error.message}; toast=${dataDocument.querySelector('#toast')?.textContent}; failures=${JSON.stringify(dataWindow.__fetchFailures)}; row=${dataDocument.querySelector(`${recordRowsSelector} [data-toggle-archive="${archiveTarget}"]`)?.outerHTML}`);
  }
  const recordView = dataDocument.querySelector('#recordView');
  recordView.value = 'archived'; recordView.dispatchEvent(new dataWindow.Event('change', { bubbles: true }));
  await waitFor(() => dataDocument.querySelector(`#recordTable [data-toggle-restore="${archiveTarget}"]`), 'archived record view');
  assert.match(dataDocument.querySelector('#recordTable').textContent, /UI parity check/);
  dataDocument.querySelector(`#recordTable [data-toggle-restore="${archiveTarget}"]`).click();
  const restoreForm = dataDocument.querySelector(`[data-restore-record-form="${archiveTarget}"]`);
  const restoreReason = restoreForm.querySelector('[name="reason"]');
  restoreReason.value = 'UI geri yükleme testi'; restoreReason.dispatchEvent(new dataWindow.Event('input', { bubbles: true }));
  const restoreConfirmation = restoreForm.querySelector('[name="confirmation"]');
  restoreConfirmation.value = 'RESTORE_PRODUCTION_SECTION'; restoreConfirmation.dispatchEvent(new dataWindow.Event('input', { bubbles: true }));
  submit(dataWindow, `[data-restore-record-form="${archiveTarget}"]`);
  await waitFor(() => !dataDocument.querySelector(`#recordTable [data-toggle-restore="${archiveTarget}"]`), 'record restoration');
  const activeRecordView = dataDocument.querySelector('#recordView');
  activeRecordView.value = 'active'; activeRecordView.dispatchEvent(new dataWindow.Event('change', { bubbles: true }));
  await waitFor(() => dataDocument.querySelector(`${recordRowsSelector} [data-toggle-archive="${archiveTarget}"]`), 'restored active record');
  assert.equal(dataDocument.querySelector('[data-toggle-delete]'), null, 'no irreversible row-delete action is exposed');

  document.querySelector('.nav-item[data-page="entry"]').click();
  await waitFor(() => document.querySelector('#entryForm'), 'production entry form');
  assert.ok(document.querySelector('#entryPreview'), 'entry screen includes a live OEE preview panel');
  assert.match(document.querySelector('#entryPreview').textContent, /canlı hesaplanır/);
  assert.match(document.querySelector('.footer-note').textContent, /net sürenin %110’una kadar tolerans/,
    'entry screen explains the ideal-runtime tolerance rather than hiding a validation rule');
  assert.equal(document.querySelectorAll('.field-hint').length >= 3, true, 'production fields explain planned time, total output, and scrap');
  assert.match(document.querySelector('.section-grid').textContent, /İyi ürün \+ fire toplamı/);
  const entrySection = document.querySelector('[data-section]');
  for (const [selector,value] of [['[data-product]',entrySection.querySelector('[data-product]').options[1].value],['[data-planned]','60'],['[data-total]','2'],['[data-scrap]','0']]) {
    const input = entrySection.querySelector(selector); input.value = value;
    input.dispatchEvent(new window.Event(selector === '[data-product]' ? 'change' : 'input', { bubbles: true }));
  }
  assert.match(document.querySelector('#entryPreview').textContent, /Tahmini OEE/,
    'the preview calculates a live OEE when a section is complete');
  const totalInput = entrySection.querySelector('[data-total]');
  const idealSeconds = Number.parseFloat(entrySection.querySelector('[data-rate-hint]').textContent.replace(',', '.'));
  assert.ok(idealSeconds > 0, 'selected machine-product ideal cycle is visible in the entry form');
  totalInput.value = String(Math.floor(60 * 60 * 1.05 / idealSeconds));
  totalInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.match(document.querySelector('#entryPreview').textContent, /%100’ü aşıyor/,
    'slightly above-ideal performance is surfaced as a warning without clipping');
  assert.equal(document.querySelectorAll('#entryPreview .entry-preview-message.error').length, 0,
    'the standalone prototype 10 percent tolerance still allows entry');
  totalInput.value = String(Math.ceil(60 * 60 * 1.15 / idealSeconds));
  totalInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.match(document.querySelector('#entryPreview').textContent, /net çalışma süresinin %110’unu aşıyor/,
    'the live preview blocks values above the restored tolerance');
  totalInput.value = '2'; totalInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  const scrapInput = entrySection.querySelector('[data-scrap]'); scrapInput.value = '3';
  scrapInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.match(document.querySelector('#entryPreview').textContent, /Fire adedi toplam üretim adedini aşamaz/,
    'the live preview explains inconsistent quantities before submission');
  submit(window, '#entryForm');
  await waitFor(() => document.querySelector('#entryError .auth-error'), 'scrap quantity validation');
  assert.match(document.querySelector('#entryError').textContent, /Fire adedi toplam üretim adedini aşamaz/);

  const entryDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString().slice(0,10);
  const dateInput = document.querySelector('#runDate'); dateInput.value = entryDate;
  dateInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  scrapInput.value = '0'; scrapInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  const savedProductId = entrySection.querySelector('[data-product]').value;
  const savedShiftId = document.querySelector('#runShift').value;
  const availableMachines = [...document.querySelector('#runMachine').options].filter(option => option.value);
  const currentMachineIndex = availableMachines.findIndex(option => option.value === document.querySelector('#runMachine').value);
  const expectedNextMachine = availableMachines[currentMachineIndex + 1] || null;
  submit(window, '#entryForm');
  await waitFor(() => document.querySelector('#entryContinuationNotice'), 'next-machine production entry');
  assert.equal(document.querySelector('#runMachine').value, expectedNextMachine?.value || '', 'save advances to the next machine in the site list');
  assert.equal(document.querySelector('#runDate').value, entryDate, 'next-machine entry keeps the production date');
  assert.equal(document.querySelector('#runShift').value, savedShiftId, 'next-machine entry keeps the shift');
  assert.equal(document.querySelector('[data-section] [data-product]').value, savedProductId, 'single-product entry keeps the selected product');
  assert.equal(document.querySelector('[data-section] [data-planned]').value, '60', 'single-product entry keeps planned minutes for the next machine');
  const continuationText = document.querySelector('#entryContinuationNotice').textContent;
  if (expectedNextMachine) assert.ok(continuationText.includes(expectedNextMachine.textContent.split('·').slice(1).join('·').trim()));
  else assert.match(continuationText, /Tüm makineler işlendi/);

  document.querySelector('.nav-item[data-page="settings"]').click();
  await waitFor(() => document.querySelector('#mfaSetupForm'), 'MFA controls');
  assert.ok(document.querySelector('#demoDataPanel'), 'non-production site settings expose scoped sample-data controls');
  assert.equal(document.querySelectorAll('[data-remove-demo-batch]').length, 1, 'seeded sample history is grouped for a guarded demo-only reset');
  assert.match(document.querySelector('#demoDataPanel').textContent, /Kurgusal kayıtlar|kurgusal/);
  const cleanupPanel = document.querySelector('#productionHistoryCleanupPanel');
  assert.ok(cleanupPanel, 'admins see the production-history cleanup workflow in settings');
  assert.match(cleanupPanel.textContent, /Yalnızca seçili tesis/);
  assert.match(cleanupPanel.textContent, /diğer tesisler ve audit geçmişi/);
  assert.ok(document.querySelector('[data-cleanup-create-backup]'), 'cleanup begins with a mandatory pre-delete backup');
  assert.equal(document.querySelector('#productionCleanupBackupInput'), null, 'backup upload is gated until a server-issued backup exists');
  assert.equal(document.querySelector('#productionHistoryCleanupAuthorizeForm'), null, 'fresh password/MFA step-up is gated behind backup verification');
  assert.equal(document.querySelector('#productionHistoryCleanupConfirmForm'), null, 'typed destructive confirmation is gated behind fresh verification');
  document.querySelector('[data-cleanup-create-backup]').click();
  await waitFor(() => document.querySelector('#productionCleanupBackupInput'), 'server-issued cleanup backup');
  assert.match(window.__downloadedFile, /fabrika-lite-temizlik-oncesi-.*\.json/);
  const issuedCleanupBackup = window.__cleanupBackupResponse;
  assert.equal(issuedCleanupBackup.backup.format, 'fabrika-lite-organization-backup');
  const cleanupBackupText = JSON.stringify(issuedCleanupBackup.backup);
  const cleanupFileInput = document.querySelector('#productionCleanupBackupInput');
  Object.defineProperty(cleanupFileInput, 'files', { configurable: true, value: [{
    name: window.__downloadedFile, size: new Blob([cleanupBackupText]).size,
    text: async () => cleanupBackupText,
  }] });
  cleanupFileInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => document.querySelector('#productionHistoryCleanupAuthorizeForm'), 'verified cleanup backup and fresh password step-up');
  assert.ok(document.querySelector('#productionHistoryCleanupAuthorizeForm [name="password"]'));
  assert.equal(document.querySelector('#productionHistoryCleanupConfirmForm'), null,
    'UI still hides the permanent-delete button until password/MFA verification succeeds');
  assert.match(document.querySelector('.readiness-card').textContent, /PostgreSQL geçişi ile oturum\/veri erişimi taslakları uygulamaya bağlı değildir/);
  assert.equal(document.querySelector('#organizationNameForm [name="name"]').value, 'Örnek Üretim A.Ş.');
  document.querySelector('#organizationNameForm [name="name"]').value = 'UI Çok Tesisli Firma';
  submit(window, '#organizationNameForm');
  await waitFor(() => document.querySelector('.top-title strong')?.textContent === 'UI Çok Tesisli Firma', 'organization profile update');
  assert.equal(document.querySelector('#organizationNameForm [name="name"]').value, 'UI Çok Tesisli Firma');
  assert.equal(document.querySelector('.top-title strong').textContent, 'UI Çok Tesisli Firma', 'organization name refreshes the shared app header');
  assert.equal(document.querySelector('#oeeTargetForm [name="oeeTarget"]').value, '75.0');
  document.querySelector('#oeeTargetForm [name="oeeTarget"]').value = '80';
  submit(window, '#oeeTargetForm');
  await waitFor(() => document.querySelector('#oeeTargetForm [name="oeeTarget"]')?.value === '80.0', 'site OEE target save');
  assert.match(document.querySelector('.target-copy').textContent, /hedef ve üzeri yeşil/);
  document.querySelector('#mfaSetupForm [name="password"]').value = 'demo123';
  submit(window, '#mfaSetupForm');
  await waitFor(() => document.querySelector('#mfaEnableForm'), 'authenticator setup');
  const secret = document.querySelector('.mfa-secret code').textContent.trim();
  document.querySelector('#mfaEnableForm [name="code"]').value = totp(secret);
  submit(window, '#mfaEnableForm');
  await waitFor(() => document.querySelector('.mfa-recovery-codes code'), 'one-time recovery code display');
  const recoveryCodes = [...document.querySelectorAll('.mfa-recovery-codes code')].map(code => code.textContent.trim());
  const recoveryCode = recoveryCodes[0];
  assert.equal(recoveryCodes.length, 10);
  document.querySelector('[data-mfa-recovery-close]').click();
  assert.ok(document.querySelector('#mfaDisableForm'), 'MFA becomes active after recovery codes are acknowledged');

  document.querySelector('#logoutBtn').click();
  await waitFor(() => document.querySelector('#loginForm'), 'logout after MFA setup');
  submit(window, '#loginForm');
  await waitFor(() => document.querySelector('#mfaLoginForm'), 'login challenge');
  document.querySelector('#mfaLoginCode').value = recoveryCode;
  submit(window, '#mfaLoginForm');
  await waitFor(() => document.querySelector('.app-shell'), 'MFA challenge completion with recovery code');

  document.querySelector('#logoutBtn').click();
  await waitFor(() => document.querySelector('#loginForm'), 'logout before recovery-code replay test');
  submit(window, '#loginForm');
  await waitFor(() => document.querySelector('#mfaLoginForm'), 'second MFA challenge');
  document.querySelector('#mfaLoginCode').value = recoveryCode;
  submit(window, '#mfaLoginForm');
  await waitFor(() => document.querySelector('#mfaLoginForm .auth-error'), 'reused recovery-code rejection');
  assert.match(document.querySelector('#mfaLoginForm .auth-error').textContent, /geçersiz/i);
  document.querySelector('#mfaBackToLogin').click();
  await waitFor(() => document.querySelector('#loginForm'), 'return to login after rejected recovery code');
  submit(window, '#loginForm');
  await waitFor(() => document.querySelector('#mfaLoginForm'), 'third MFA challenge');
  document.querySelector('#mfaLoginCode').value = recoveryCodes[1];
  submit(window, '#mfaLoginForm');
  await waitFor(() => document.querySelector('.app-shell'), 'second one-time recovery code login');

  document.querySelector('.nav-item[data-page="settings"]').click();
  await waitFor(() => document.querySelector('#mfaDisableForm'), 'MFA disable controls');
  document.querySelector('#mfaDisableForm [name="password"]').value = 'demo123';
  document.querySelector('#mfaDisableForm [name="code"]').value = totp(secret, Math.floor(Date.now() / 30_000) + 1);
  submit(window, '#mfaDisableForm');
  await waitFor(() => document.querySelector('#mfaSetupForm'), 'MFA disable and refreshed status');

  const inviteViaSettings = async (email) => {
    if (!document.querySelector('#inviteForm')) {
      document.querySelector('.nav-item[data-page="settings"]').click();
      await waitFor(() => document.querySelector('#inviteForm'), 'user invitation form');
    }
    const previousLink = document.querySelector('#inviteLink')?.value || '';
    document.querySelector('#inviteForm [name="email"]').value = email;
    submit(window, '#inviteForm');
    await waitFor(() => {
      const nextLink = document.querySelector('#inviteLink')?.value || '';
      return nextLink && nextLink !== previousLink;
    }, `invite link for ${email}`);
    return document.querySelector('#inviteLink').value;
  };

  const newUserLink = await inviteViaSettings('ui.new.user@example.test');
  const newUserDom = await openPage(newUserLink);
  const newWindow = newUserDom.window, newDocument = newWindow.document;
  await waitFor(() => newDocument.querySelector('#inviteAcceptForm'), 'new-user invitation acceptance form');
  newDocument.querySelector('#inviteName').value = 'Yeni UI Kullanıcısı';
  newDocument.querySelector('#invitePassword').value = 'ui-strong-password-10';
  newDocument.querySelector('#invitePasswordConfirm').value = 'ui-strong-password-10';
  submit(newWindow, '#inviteAcceptForm');
  await waitFor(() => newDocument.querySelector('.app-shell'), 'new-user account creation and invite acceptance');
  assert.match(newDocument.querySelector('.side-user b').textContent, /Yeni UI Kullanıcısı/);

  const existingUserLink = await inviteViaSettings('admin@demo.local');
  const existingUserDom = await openPage(existingUserLink);
  const existingWindow = existingUserDom.window, existingDocument = existingWindow.document;
  await waitFor(() => existingDocument.querySelector('#inviteExistingLoginForm'), 'existing-account password prompt');
  assert.equal(existingDocument.querySelector('#inviteAcceptForm'), null, 'existing account is not asked to create a second user or reset its password');
  existingDocument.querySelector('#inviteLoginPassword').value = 'demo123';
  submit(existingWindow, '#inviteExistingLoginForm');
  await waitFor(() => existingDocument.querySelector('.app-shell'), 'existing account login and safe invitation linking');
  assert.match(existingDocument.querySelector('.side-user b').textContent, /yöneticisi/i);
  assert.equal(new URL(existingWindow.location.href).search, '', 'accepted invitation token is removed from the browser URL');

  document.querySelector('.nav-item[data-page="settings"]').click();
  await waitFor(() => document.querySelector('#demoDataPanel [data-remove-demo-batch]'), 'demo-only reset control');
  document.querySelector('#demoDataPanel [data-remove-demo-batch]').click();
  await waitFor(() => document.querySelector('#demoDataPanel') && !document.querySelector('#demoDataPanel [data-remove-demo-batch]'), 'demo-only data removal');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shift_runs WHERE site_id=?').get('site-demo').n, 1,
    'demo reset removes the seeded batch but preserves the real production entry saved in the UI flow');
  assert.match(document.querySelector('#demoDataPanel').textContent, /Örnek veri yalnızca üretim kaydı olmayan boş tesise eklenebilir/);

  document.querySelector('.nav-item[data-page="settings"]').click();
  await waitFor(() => document.querySelector('#siteForm'), 'site creation for the sample-data load flow');
  document.querySelector('#siteForm [name="name"]').value = 'UI Demo Data Site';
  document.querySelector('#siteForm [name="machineCode"]').value = 'UI-DM-01';
  document.querySelector('#siteForm [name="machineName"]').value = 'UI Örnek Makinesi';
  submit(window, '#siteForm');
  await waitFor(() => document.querySelector('#demoDataPanel [data-load-demo-data]'), 'empty-site demo-data loader');
  document.querySelector('#demoDataDays').value = '14';
  document.querySelector('#demoDataPanel [data-load-demo-data]').click();
  await waitFor(() => document.querySelector('#demoDataPanel [data-remove-demo-batch]'), 'demo-data batch created from settings');
  assert.match(document.querySelector('#demoDataPanel').textContent, /14 gün/);
  assert.equal(document.querySelector('#demoDataPanel [data-load-demo-data]'), null, 'demo data cannot be loaded twice into the same site');
});
