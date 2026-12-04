const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabrika-lite-test-'));
const previousMfaKey = process.env.MFA_ENCRYPTION_KEY;
const testMfaKey = crypto.createHash('sha256').update('fabrika-lite-api-test-mfa-key').digest();
process.env.MFA_ENCRYPTION_KEY = testMfaKey.toString('base64');
process.env.DB_FILE = path.join(tempDir, 'test.sqlite');
process.env.FABRIKA_DEMO_DAYS = '0';
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.PREVIEW_SESSION_HEADER = 'true';
const { app, db, passwordHash } = require('../server');

function encryptLegacyMfaSecret(secret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', testMfaKey, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return { secret_ciphertext: ciphertext.toString('base64'), secret_iv: iv.toString('base64'), secret_tag: cipher.getAuthTag().toString('base64') };
}
function decryptUserBoundMfaSecret(row, userId) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', testMfaKey, Buffer.from(row.secret_iv, 'base64'));
  decipher.setAAD(Buffer.from(`fabrika-lite:mfa:v1:${userId}`, 'utf8'));
  decipher.setAuthTag(Buffer.from(row.secret_tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(row.secret_ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

let server;
let base;

before(() => new Promise(resolve => {
  server = app.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
}));
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (previousMfaKey === undefined) delete process.env.MFA_ENCRYPTION_KEY;
  else process.env.MFA_ENCRYPTION_KEY = previousMfaKey;
});

test('multi-user API protects roles, allocates shift minutes, snapshots rates, and audits changes', async () => {
  async function call(route, { cookie, authorization, previewSession, method = 'GET', body } = {}) {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (authorization) headers.authorization = authorization;
    if (previewSession !== undefined) headers['x-fabrika-preview-session'] = previewSession;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${base}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const setCookie = response.headers.get('set-cookie');
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) {}
    return { response, data, cookie: setCookie ? setCookie.split(';')[0] : cookie, text };
  }
  async function callRaw(route, { cookie, method = 'POST', body, contentType = 'application/vnd.fabrika-lite.backup', headers: extraHeaders = {} } = {}) {
    const headers = { 'content-type': contentType, ...extraHeaders };
    if (cookie) headers.cookie = cookie;
    const response = await fetch(`${base}${route}`, { method, headers, body });
    const setCookie = response.headers.get('set-cookie');
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) {}
    return { response, data, cookie: setCookie ? setCookie.split(';')[0] : cookie, text };
  }
  async function login(email) {
    const result = await call('/api/login', { method: 'POST', body: { email, password: 'demo123' } });
    assert.equal(result.response.status, 200, result.text);
    return result.cookie;
  }
  function dateOffset(daysBack = 0) {
    const date = new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())}T12:00:00`);
    date.setDate(date.getDate() - daysBack);
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  }
  function totpForTest(secret, step = Math.floor(Date.now() / 30_000)) {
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
    const number = (((digest[offset] & 127) << 24) | ((digest[offset + 1] & 255) << 16)
      | ((digest[offset + 2] & 255) << 8) | (digest[offset + 3] & 255)) >>> 0;
    return String(number % 1_000_000).padStart(6, '0');
  }

  const health = await call('/api/health');
  assert.equal(health.data.ok, true);
  assert.equal(health.data.ready, true);
  assert.match(health.response.headers.get('x-request-id'), /^[0-9a-f-]{36}$/i);
  assert.equal(health.response.headers.get('x-content-type-options'), 'nosniff');
  const hiddenMetrics = await fetch(`${base}/internal/metrics`);
  assert.equal(hiddenMetrics.status, 404, 'internal metrics are not exposed without a configured bearer secret');
  const priorMetricsToken = process.env.METRICS_BEARER_TOKEN;
  process.env.METRICS_BEARER_TOKEN = 'metrics-test-secret-that-is-long-enough-123456';
  const deniedMetrics = await fetch(`${base}/internal/metrics`, { headers: { authorization: 'Bearer wrong' } });
  assert.equal(deniedMetrics.status, 404);
  const allowedMetrics = await fetch(`${base}/internal/metrics`, { headers: { authorization: `Bearer ${process.env.METRICS_BEARER_TOKEN}` } });
  assert.equal(allowedMetrics.status, 200);
  assert.match(await allowedMetrics.text(), /fabrika_http_requests_total/);
  if (priorMetricsToken === undefined) delete process.env.METRICS_BEARER_TOKEN; else process.env.METRICS_BEARER_TOKEN = priorMetricsToken;

  const registrationPayload = {
    organizationName: 'Self Service Metal A.Ş.', siteName: 'Ankara Başlangıç Tesisi', adminName: 'Yeni Firma Yöneticisi',
    email: 'selfservice.owner@example.test', password: 'secure-selfservice-password', timezone: 'Europe/Istanbul',
    industryTemplate: 'cnc_metal', machineCode: 'CNC-START', machineName: 'CNC Başlangıç', lineName: 'Metal İşleme',
    productCode: 'BRACKET-01', productName: 'İlk Braket', unit: 'adet', idealCycleSec: 20,
  };
  const registration = await call('/api/register', { method: 'POST', body: registrationPayload });
  assert.equal(registration.response.status, 202, registration.text);
  assert.equal(registration.data.delivery, 'preview');
  const firstVerificationUrl = new URL(registration.data.verificationUrl);
  const firstVerificationToken = firstVerificationUrl.searchParams.get('verify');
  assert.equal(firstVerificationToken.length, 43);
  const pendingRegistration = db.prepare(`SELECT o.status,u.active,s.active AS siteActive,rv.token_hash
    FROM registration_verifications rv JOIN organizations o ON o.id=rv.organization_id
    JOIN users u ON u.id=rv.user_id JOIN sites s ON s.id=rv.site_id WHERE u.email=?`).get('selfservice.owner@example.test');
  assert.deepEqual({ status: pendingRegistration.status, userActive: pendingRegistration.active, siteActive: pendingRegistration.siteActive },
    { status: 'pending', userActive: 0, siteActive: 0 });
  assert.notEqual(pendingRegistration.token_hash, firstVerificationToken);
  const pendingLogin = await call('/api/login', { method: 'POST', body: { email: 'selfservice.owner@example.test', password: 'secure-selfservice-password' } });
  assert.equal(pendingLogin.response.status, 401, 'unverified account cannot sign in');
  const validFirstLink = await call(`/api/registration/validate?token=${encodeURIComponent(firstVerificationToken)}`);
  assert.equal(validFirstLink.response.status, 200);
  assert.equal(db.prepare("SELECT status FROM organizations WHERE name='Self Service Metal A.Ş.'").get().status, 'pending', 'GET validation does not activate the tenant');
  const resentVerification = await call('/api/registration/resend', { method: 'POST', body: { email: 'selfservice.owner@example.test' } });
  assert.equal(resentVerification.response.status, 202);
  const secondVerificationToken = new URL(resentVerification.data.verificationUrl).searchParams.get('verify');
  assert.notEqual(secondVerificationToken, firstVerificationToken);
  assert.equal((await call(`/api/registration/validate?token=${encodeURIComponent(firstVerificationToken)}`)).response.status, 400, 'resend revokes the prior token');
  assert.equal((await call(`/api/registration/validate?token=${encodeURIComponent(secondVerificationToken)}`)).response.status, 200);
  const originalNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const productionRegistrationBlocked = await call('/api/register', { method: 'POST', body: {
    organizationName: 'No Email Setup Ltd.', siteName: 'Yeni Tesis', adminName: 'Yeni Yönetici', email: 'no.mail@example.test',
    password: 'secure-production-pass', timezone: 'Europe/Istanbul', industryTemplate: 'general', machineCode: 'M-01', machineName: 'Makine',
    productCode: 'P-01', productName: 'Ürün', unit: 'adet', idealCycleSec: 10,
  } });
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalNodeEnv;
  assert.equal(productionRegistrationBlocked.response.status, 503, 'production signup requires configured email delivery');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM organizations WHERE name='No Email Setup Ltd.'").get().n, 0);

  const productionEnvKeys = ['NODE_ENV', 'RESEND_API_KEY', 'RESEND_FROM_EMAIL', 'PUBLIC_APP_URL'];
  const savedProductionEnv = Object.fromEntries(productionEnvKeys.map(key => [key, process.env[key]]));
  const nativeFetch = globalThis.fetch;
  const providerRequests = [];
  let providerCalls = 0;
  let deliveryMode = 'failure';
  globalThis.fetch = async (input, options) => {
    if (String(input) === 'https://api.resend.com/emails') {
      providerCalls += 1;
      providerRequests.push(JSON.parse(options.body));
      const ok = deliveryMode === 'success';
      return { ok, status: ok ? 200 : 503 };
    }
    return Reflect.apply(nativeFetch, globalThis, [input, options]);
  };
  try {
    process.env.NODE_ENV = 'production';
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.RESEND_FROM_EMAIL = 'Fabrika Lite <noreply@example.test>';
    process.env.PUBLIC_APP_URL = 'https://fabrika.example.test';
    db.prepare('DELETE FROM auth_rate_limits').run();
    const beforeDuplicate = db.prepare(`SELECT (SELECT COUNT(*) FROM organizations) AS organizations,
      (SELECT COUNT(*) FROM registration_verifications) AS verifications`).get();
    const duplicateRegistration = await call('/api/register', { method: 'POST', body: {
      ...registrationPayload, email: 'SelfService.Owner@example.test', organizationName: 'This Duplicate Must Not Be Created',
    } });
    assert.equal(duplicateRegistration.response.status, 202, duplicateRegistration.text);
    assert.equal(duplicateRegistration.data.email, undefined, 'production duplicate response does not disclose account existence');
    assert.equal(duplicateRegistration.data.verificationUrl, undefined);
    assert.equal(duplicateRegistration.text.includes('selfservice.owner@example.test'), false);
    assert.deepEqual(db.prepare(`SELECT (SELECT COUNT(*) FROM organizations) AS organizations,
      (SELECT COUNT(*) FROM registration_verifications) AS verifications`).get(), beforeDuplicate,
    'duplicate email does not create a second tenant or token');
    assert.equal(providerCalls, 0, 'duplicate registration does not send another verification email');

    db.prepare('DELETE FROM auth_rate_limits').run();
    const failedEmail = 'delivery.fail@example.test';
    const failedDelivery = await call('/api/register', { method: 'POST', body: {
      ...registrationPayload, organizationName: 'Email Delivery Failure Ltd.', siteName: 'Failure Test Site',
      adminName: 'Delivery Test Owner', email: failedEmail, machineCode: 'FAIL-M1', productCode: 'FAIL-P1',
    } });
    assert.equal(failedDelivery.response.status, 502, failedDelivery.text);
    assert.match(failedDelivery.data.error, /Doğrulama e-postası gönderilemedi/);
    assert.equal(failedDelivery.data.verificationUrl, undefined, 'production failure does not expose a development link');
    assert.equal(providerCalls, 1);
    const failedEmailToken = new URL(providerRequests[0].html.match(/href="([^"]+)"/)[1]).searchParams.get('verify');
    const failedPendingState = db.prepare(`SELECT o.status,u.active,rv.used_at,rv.expires_at
      FROM registration_verifications rv JOIN organizations o ON o.id=rv.organization_id
      JOIN users u ON u.id=rv.user_id WHERE u.email=?`).get(failedEmail);
    assert.deepEqual({ status: failedPendingState.status, active: failedPendingState.active, usedAt: failedPendingState.used_at },
      { status: 'pending', active: 0, usedAt: null }, 'email failure leaves a recoverable inactive registration');
    assert(new Date(failedPendingState.expires_at).getTime() > Date.now());

    deliveryMode = 'success';
    db.prepare('DELETE FROM auth_rate_limits').run();
    const resentAfterFailure = await call('/api/registration/resend', { method: 'POST', body: { email: failedEmail } });
    assert.equal(resentAfterFailure.response.status, 202, resentAfterFailure.text);
    assert.equal(resentAfterFailure.data.verificationUrl, undefined);
    assert.equal(providerCalls, 2, 'pending registration can retry delivery');
    const recoveredToken = new URL(providerRequests[1].html.match(/href="([^"]+)"/)[1]).searchParams.get('verify');
    assert.equal((await call(`/api/registration/validate?token=${encodeURIComponent(failedEmailToken)}`)).response.status, 400,
      'retry revokes the token from the failed delivery attempt');
    assert.equal((await call(`/api/registration/validate?token=${encodeURIComponent(recoveredToken)}`)).response.status, 200);

    db.prepare('DELETE FROM auth_rate_limits').run();
    const productionReset = await call('/api/password-reset/request', { method: 'POST', body: { email: 'admin@demo.local' } });
    assert.equal(productionReset.response.status, 202, productionReset.text);
    assert.equal(productionReset.data.resetUrl, undefined, 'production never exposes the reset token in the API response');
    assert.equal(providerCalls, 3, 'reset instructions use the configured transactional email provider');
    assert.equal(providerRequests[2].subject, 'Fabrika Lite parola sıfırlama');
    const resetLink = new URL(providerRequests[2].html.match(/href="([^"]+)"/)[1]);
    assert.equal(resetLink.origin, 'https://fabrika.example.test');
    const productionResetToken = resetLink.searchParams.get('reset');
    const storedResetHash = db.prepare(`SELECT token_hash FROM password_reset_tokens WHERE user_id='user-admin' AND used_at IS NULL`).get().token_hash;
    assert.notEqual(storedResetHash, productionResetToken, 'only a one-way hash of the reset token is stored');
    assert.equal((await call(`/api/password-reset/validate?token=${encodeURIComponent(productionResetToken)}`)).response.status, 200);
    const unknownProductionReset = await call('/api/password-reset/request', { method: 'POST', body: { email: 'not.registered@example.test' } });
    assert.equal(unknownProductionReset.response.status, 202);
    assert.equal(unknownProductionReset.data.message, productionReset.data.message, 'production reset responses do not reveal whether an account exists');
    assert.equal(providerCalls, 3, 'unknown addresses do not trigger email delivery');
  } finally {
    globalThis.fetch = nativeFetch;
    for (const key of productionEnvKeys) {
      if (savedProductionEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedProductionEnv[key];
    }
    db.prepare('DELETE FROM auth_rate_limits').run();
  }

  const savedNodeEnvForExpiry = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'test';
    const expiredEmail = 'expired.registration@example.test';
    const expiredRegistration = await call('/api/register', { method: 'POST', body: {
      ...registrationPayload, organizationName: 'Expired Registration Ltd.', siteName: 'Expired Test Site',
      adminName: 'Expired Test Owner', email: expiredEmail, machineCode: 'EXP-M1', productCode: 'EXP-P1',
    } });
    assert.equal(expiredRegistration.response.status, 202, expiredRegistration.text);
    const expiredToken = new URL(expiredRegistration.data.verificationUrl).searchParams.get('verify');
    db.prepare(`UPDATE registration_verifications SET expires_at='2000-01-01T00:00:00.000Z'
      WHERE user_id=(SELECT id FROM users WHERE email=?) AND used_at IS NULL`).run(expiredEmail);
    assert.equal((await call(`/api/registration/validate?token=${encodeURIComponent(expiredToken)}`)).response.status, 400,
      'expired link cannot be validated');
    assert.equal((await call('/api/registration/verify', { method: 'POST', body: { token: expiredToken } })).response.status, 400,
      'expired link cannot activate the tenant');
    const stillPending = db.prepare(`SELECT o.status,u.active FROM organizations o JOIN users u ON u.email=? WHERE o.id=(
      SELECT organization_id FROM registration_verifications WHERE user_id=u.id LIMIT 1)`).get(expiredEmail);
    assert.deepEqual(stillPending, { status: 'pending', active: 0 });
    db.prepare('DELETE FROM auth_rate_limits').run();
    const resentExpired = await call('/api/registration/resend', { method: 'POST', body: { email: expiredEmail } });
    assert.equal(resentExpired.response.status, 202, resentExpired.text);
    const renewedExpiredToken = new URL(resentExpired.data.verificationUrl).searchParams.get('verify');
    assert.notEqual(renewedExpiredToken, expiredToken);
    assert.equal((await call(`/api/registration/validate?token=${encodeURIComponent(renewedExpiredToken)}`)).response.status, 200,
      'an expired pending registration can recover by requesting a fresh link');
  } finally {
    if (savedNodeEnvForExpiry === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnvForExpiry;
  }

  const verifiedSignup = await call('/api/registration/verify', { method: 'POST', body: { token: secondVerificationToken } });
  assert.equal(verifiedSignup.response.status, 200, verifiedSignup.text);
  assert.equal(verifiedSignup.data.user.organizationName, 'Self Service Metal A.Ş.');
  assert.equal(verifiedSignup.data.user.role, 'admin');
  assert.equal(verifiedSignup.data.user.accessibleSites.length, 1);
  assert.equal((await call('/api/me', { cookie: verifiedSignup.cookie })).response.status, 200, 'verification establishes a session');
  const registrationAudit = (await call('/api/audit', { cookie: verifiedSignup.cookie })).data.audit;
  assert(registrationAudit.some(row => row.entityType === 'organization_registration' && row.action === 'verify'));
  const newTenantRefs = (await call('/api/reference-data', { cookie: verifiedSignup.cookie })).data;
  assert.equal(newTenantRefs.site.name, 'Ankara Başlangıç Tesisi');
  assert.deepEqual(newTenantRefs.machines.map(machine => machine.code), ['CNC-START']);
  assert.deepEqual(newTenantRefs.products.map(product => product.code), ['BRACKET-01']);
  assert.equal(newTenantRefs.shifts.length, 3);
  const tenantRecord = await call('/api/shift-runs', { cookie: verifiedSignup.cookie, method: 'POST', body: {
    workDate: dateOffset(0), machineId: newTenantRefs.machines[0].id, shiftId: newTenantRefs.shifts[0].id,
    sections: [{ productId: newTenantRefs.products[0].id, plannedMinutes: 200, totalUnits: 400, scrapUnits: 5, downtime: [] }],
  } });
  assert.equal(tenantRecord.response.status, 201, tenantRecord.text);
  const reusedVerification = await call('/api/registration/verify', { method: 'POST', body: { token: secondVerificationToken } });
  assert.equal(reusedVerification.response.status, 400);

  const crossOrigin = await fetch(`${base}/api/login`, { method: 'POST', headers: { origin: 'https://attacker.example', 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@demo.local', password: 'demo123' }) });
  assert.equal(crossOrigin.status, 403);
  const sameOrigin = await fetch(`${base}/api/logout`, { method: 'POST', headers: { origin: base } });
  assert.equal(sameOrigin.status, 401, 'same-origin write reaches authentication rather than Origin rejection');
  const admin = await login('admin@demo.local');
  assert(db.prepare('SELECT COUNT(*) AS n FROM web_sessions').get().n >= 1, 'session is persisted in SQLite');
  const bridgeLogin = await call('/api/login', { method: 'POST', body: { email: 'admin@demo.local', password: 'demo123' } });
  assert.equal(bridgeLogin.response.status, 200, bridgeLogin.text);
  assert.match(bridgeLogin.data.previewSessionToken, /^[A-Za-z0-9_-]{16,128}$/);
  const bearerMe = await call('/api/me', { authorization: `Bearer ${bridgeLogin.data.previewSessionToken}` });
  assert.equal(bearerMe.response.status, 200, bearerMe.text);
  assert.equal(bearerMe.data.user.userId, 'user-admin', 'preview login works without relying on third-party cookies');
  const validBearerWithBadHeader = await call('/api/me', {
    authorization: `Bearer ${bridgeLogin.data.previewSessionToken}`, previewSession: 'malformed token!',
  });
  assert.equal(validBearerWithBadHeader.response.status, 200, 'a malformed optional header cannot shadow a valid bearer session');
  const malformedBridgeLogin = await call('/api/login', {
    method: 'POST', previewSession: 'malformed token!', body: { email: 'admin@demo.local', password: 'demo123' },
  });
  assert.equal(malformedBridgeLogin.response.status, 200, malformedBridgeLogin.text);
  assert(malformedBridgeLogin.data.previewSessionToken, 'malformed stale preview data cannot block a valid credential login');
  const refs = (await call('/api/reference-data', { cookie: admin })).data;
  assert.equal(refs.machines.length, 3);
  assert.equal(refs.products.length, 3);
  assert.equal(refs.site.oeeTarget, 0.75, 'site has a configurable OEE target with a 75% default');
  const initialDefinitions = (await call('/api/definitions', { cookie: admin })).data.definitions;
  assert.equal(initialDefinitions.machines.length, 3);
  assert.equal(initialDefinitions.products.length, 3);
  assert.equal(initialDefinitions.shifts.length, 3);
  assert.equal(initialDefinitions.reasons.length, 6);

  const createdMachineDef = (await call('/api/definitions/machines', { cookie: admin, method: 'POST', body: {
    code: 'qa-test-01', name: 'Kalite Makinesi', lineName: 'Kalite Kontrol',
  } }));
  assert.equal(createdMachineDef.response.status, 201, createdMachineDef.text);
  assert.equal(createdMachineDef.data.item.code, 'QA-TEST-01', 'machine code is normalized');
  const duplicateMachineDef = await call('/api/definitions/machines', { cookie: admin, method: 'POST', body: {
    code: 'Qa-Test-01', name: 'Yinelenen Makine',
  } });
  assert.equal(duplicateMachineDef.response.status, 409, 'machine codes are unique case-insensitively within a site');
  const createdProductDef = await call('/api/definitions/products', { cookie: admin, method: 'POST', body: {
    code: 'qa-product-01', name: 'Deneme Ürünü', unit: 'adet', defaultIdealCycleSec: 12,
  } });
  assert.equal(createdProductDef.response.status, 201, createdProductDef.text);
  assert.equal(createdProductDef.data.item.code, 'QA-PRODUCT-01');
  const duplicateProductDef = await call('/api/definitions/products', { cookie: admin, method: 'POST', body: {
    code: 'QA-PRODUCT-01', name: 'Yinelenen Ürün', unit: 'adet', defaultIdealCycleSec: 10,
  } });
  assert.equal(duplicateProductDef.response.status, 409, 'product codes are unique across the company');
  const invalidShiftDef = await call('/api/definitions/shifts', { cookie: admin, method: 'POST', body: {
    name: 'Geçersiz Gece Vardiyası', plannedMinutes: 240, startTime: '22:00', endTime: '06:00', crossesMidnight: false,
  } });
  assert.equal(invalidShiftDef.response.status, 400, 'shift schedule must agree with the crosses-midnight flag');
  const createdShiftDef = await call('/api/definitions/shifts', { cookie: admin, method: 'POST', body: {
    name: 'Kalite Vardiyası', plannedMinutes: 240, startTime: '08:00', endTime: '12:00', crossesMidnight: false,
  } });
  assert.equal(createdShiftDef.response.status, 201, createdShiftDef.text);
  const createdReasonDef = await call('/api/definitions/reasons', { cookie: admin, method: 'POST', body: { name: 'Test Kalibrasyonu' } });
  assert.equal(createdReasonDef.response.status, 201, createdReasonDef.text);
  const duplicateShiftDef = await call('/api/definitions/shifts', { cookie: admin, method: 'POST', body: {
    name: 'kalite vardiyası', plannedMinutes: 240,
  } });
  assert.equal(duplicateShiftDef.response.status, 409, 'shift names are unique case-insensitively within a site');
  const duplicateReasonDef = await call('/api/definitions/reasons', { cookie: admin, method: 'POST', body: { name: 'test kalibrasyonu' } });
  assert.equal(duplicateReasonDef.response.status, 409, 'downtime reasons are unique case-insensitively within a site');
  const createdDefinitions = {
    machine: createdMachineDef.data.item, product: createdProductDef.data.item,
    shift: createdShiftDef.data.item, reason: createdReasonDef.data.item,
  };
  const newActiveRefs = (await call('/api/reference-data', { cookie: admin })).data;
  assert(newActiveRefs.machines.some(item => item.id === createdDefinitions.machine.id));
  assert(newActiveRefs.products.some(item => item.id === createdDefinitions.product.id));
  assert(newActiveRefs.shifts.some(item => item.id === createdDefinitions.shift.id));
  assert(newActiveRefs.reasons.some(item => item.id === createdDefinitions.reason.id));
  const foreignDefinitionEdit = await call(`/api/definitions/machines/${createdDefinitions.machine.id}`, {
    cookie: verifiedSignup.cookie, method: 'PATCH', body: { active: false },
  });
  assert.equal(foreignDefinitionEdit.response.status, 404, 'definitions are scoped to the current tenant and site');

  const definitionRunDate = dateOffset(4);
  const definitionRun = await call('/api/shift-runs', { cookie: admin, method: 'POST', body: {
    workDate: definitionRunDate, machineId: createdDefinitions.machine.id, shiftId: createdDefinitions.shift.id,
    sections: [{ productId: createdDefinitions.product.id, plannedMinutes: 200, totalUnits: 500, scrapUnits: 5,
      downtime: [{ reasonId: createdDefinitions.reason.id, minutes: 5 }] }],
  } });
  assert.equal(definitionRun.response.status, 201, definitionRun.text);
  let definitionRecord = (await call('/api/records', { cookie: admin })).data.records.find(row => row.workDate === definitionRunDate && row.machineId === createdDefinitions.machine.id);
  assert(definitionRecord);
  assert.equal(definitionRecord.idealCycleSecSnapshot, 12);
  let currentDefinitions = (await call('/api/definitions', { cookie: admin })).data.definitions;
  assert.equal(currentDefinitions.machines.find(item => item.id === createdDefinitions.machine.id).usageCount, 1);
  assert.equal(currentDefinitions.products.find(item => item.id === createdDefinitions.product.id).usageCount, 1);
  assert.equal(currentDefinitions.shifts.find(item => item.id === createdDefinitions.shift.id).usageCount, 1);
  assert.equal(currentDefinitions.reasons.find(item => item.id === createdDefinitions.reason.id).usageCount, 1);

  const editedProductDef = await call(`/api/definitions/products/${createdDefinitions.product.id}`, { cookie: admin, method: 'PATCH', body: {
    name: 'Deneme Ürünü Güncel', defaultIdealCycleSec: 10,
  } });
  assert.equal(editedProductDef.response.status, 200, editedProductDef.text);
  assert.equal(editedProductDef.data.item.defaultIdealCycleSec, 10);
  const toleratedRunDate = dateOffset(13);
  const toleratedRun = await call('/api/shift-runs', { cookie: admin, method: 'POST', body: {
    workDate: toleratedRunDate, machineId: createdDefinitions.machine.id, shiftId: createdDefinitions.shift.id,
    sections: [{ productId: createdDefinitions.product.id, plannedMinutes: 100, totalUnits: 660, scrapUnits: 0, downtime: [] }],
  } });
  assert.equal(toleratedRun.response.status, 201, toleratedRun.text);
  const toleratedRecord = (await call('/api/records', { cookie: admin })).data.records.find(row => row.workDate === toleratedRunDate
    && row.machineId === createdDefinitions.machine.id && row.productId === createdDefinitions.product.id);
  assert(toleratedRecord);
  assert.equal(toleratedRecord.totalUnits * toleratedRecord.idealCycleSecSnapshot / 60 / toleratedRecord.plannedMinutes, 1.1,
    'the standalone prototype accepts exactly 110% theoretical runtime and does not clamp the stored ratio');
  const aboveToleranceDate = dateOffset(14);
  const aboveToleranceRun = await call('/api/shift-runs', { cookie: admin, method: 'POST', body: {
    workDate: aboveToleranceDate, machineId: createdDefinitions.machine.id, shiftId: createdDefinitions.shift.id,
    sections: [{ productId: createdDefinitions.product.id, plannedMinutes: 100, totalUnits: 661, scrapUnits: 0, downtime: [] }],
  } });
  assert.equal(aboveToleranceRun.response.status, 400, 'entry beyond the 10% tolerance is rejected');
  assert.match(aboveToleranceRun.data.error, /%110/);
  const aboveToleranceReview = await call(`/api/records/${toleratedRecord.id}`, { cookie: admin, method: 'PATCH', body: {
    plannedMinutes: 100, totalUnits: 661, scrapUnits: 0, downtime: [],
  } });
  assert.equal(aboveToleranceReview.response.status, 400, 'review edits enforce the same tolerance as new entries');
  const lockedProductUnit = await call(`/api/definitions/products/${createdDefinitions.product.id}`, { cookie: admin, method: 'PATCH', body: { unit: 'kutu' } });
  assert.equal(lockedProductUnit.response.status, 409, 'used product unit cannot be changed under historical records');
  const lockedProductCode = await call(`/api/definitions/products/${createdDefinitions.product.id}`, { cookie: admin, method: 'PATCH', body: { code: 'QA-PRODUCT-02' } });
  assert.equal(lockedProductCode.response.status, 409, 'used product code cannot be changed under historical records');
  const editedMachineDef = await call(`/api/definitions/machines/${createdDefinitions.machine.id}`, { cookie: admin, method: 'PATCH', body: {
    name: 'Kalite Makinesi 2', lineName: 'Kalibrasyon',
  } });
  assert.equal(editedMachineDef.response.status, 200, editedMachineDef.text);
  const lockedMachineCode = await call(`/api/definitions/machines/${createdDefinitions.machine.id}`, { cookie: admin, method: 'PATCH', body: { code: 'QA-TEST-02' } });
  assert.equal(lockedMachineCode.response.status, 409, 'used machine code cannot be changed under historical records');
  const editedShiftDef = await call(`/api/definitions/shifts/${createdDefinitions.shift.id}`, { cookie: admin, method: 'PATCH', body: {
    plannedMinutes: 260, endTime: '12:20',
  } });
  assert.equal(editedShiftDef.response.status, 200, editedShiftDef.text);
  const editedReasonDef = await call(`/api/definitions/reasons/${createdDefinitions.reason.id}`, { cookie: admin, method: 'PATCH', body: { name: 'Test Kalibrasyonu Güncel' } });
  assert.equal(editedReasonDef.response.status, 200, editedReasonDef.text);
  definitionRecord = (await call('/api/records', { cookie: admin })).data.records.find(row => row.id === definitionRecord.id);
  assert.equal(definitionRecord.idealCycleSecSnapshot, 12, 'editing product defaults never changes a saved OEE snapshot');
  assert.equal(definitionRecord.capacityMinutesSnapshot, 240, 'editing a shift affects only future capacity snapshots');

  for (const [type, item] of Object.entries({ reasons: createdDefinitions.reason, products: createdDefinitions.product,
    shifts: createdDefinitions.shift, machines: createdDefinitions.machine })) {
    const deactivated = await call(`/api/definitions/${type}/${item.id}`, { cookie: admin, method: 'PATCH', body: { active: false } });
    assert.equal(deactivated.response.status, 200, deactivated.text);
    assert.equal(deactivated.data.item.active, 0);
    const currentRefs = (await call('/api/reference-data', { cookie: admin })).data;
    const refKey = type === 'reasons' ? 'reasons' : type;
    assert(!currentRefs[refKey].some(row => row.id === item.id), `${type} deactivation removes it from new-entry reference data`);
    const forbiddenInactiveEntry = await call('/api/shift-runs', { cookie: admin, method: 'POST', body: {
      workDate: dateOffset(5), machineId: createdDefinitions.machine.id, shiftId: createdDefinitions.shift.id,
      sections: [{ productId: createdDefinitions.product.id, plannedMinutes: 20, totalUnits: 20, scrapUnits: 0,
        downtime: [{ reasonId: createdDefinitions.reason.id, minutes: 1 }] }],
    } });
    assert.equal(forbiddenInactiveEntry.response.status, 400, `inactive ${type} cannot be used for a new production entry`);
    const reactivated = await call(`/api/definitions/${type}/${item.id}`, { cookie: admin, method: 'PATCH', body: { active: true } });
    assert.equal(reactivated.response.status, 200, reactivated.text);
  }
  const preservedDefinitionHistory = (await call('/api/records', { cookie: admin })).data.records.find(row => row.id === definitionRecord.id);
  assert(preservedDefinitionHistory, 'deactivation does not delete old production records');

  const day = dateOffset(0);
  const firstSlot = {
    workDate: day, machineId: 'machine-press-1', shiftId: 'shift-day', sections: [
      { productId: 'product-lid', plannedMinutes: 270, totalUnits: 3400, scrapUnits: 20,
        downtime: [{ reasonId: 'reason-1', minutes: 12 }, { reasonId: 'reason-2', minutes: 8 }] },
      { productId: 'product-box', plannedMinutes: 180, totalUnits: 1400, scrapUnits: 10, downtime: [] },
    ],
  };
  const created = await call('/api/shift-runs', { cookie: admin, method: 'POST', body: firstSlot });
  assert.equal(created.response.status, 201, created.text);
  assert.equal(created.data.allocatedMinutes, 450);

  let rows = (await call('/api/records', { cookie: admin })).data.records
    .filter(row => row.workDate === day && row.machineId === firstSlot.machineId && row.shiftId === firstSlot.shiftId);
  assert.equal(rows.length, 2);
  assert.equal(rows.reduce((sum, row) => sum + row.plannedMinutes, 0), 450);
  assert.equal(rows.reduce((sum, row) => sum + row.downtime.length, 0), 2);
  assert.equal(rows.find(row => row.productId === 'product-lid').idealCycleSecSnapshot, 3.9);
  assert.equal(rows.find(row => row.productId === 'product-box').idealCycleSecSnapshot, 5.8);

  const duplicate = await call('/api/shift-runs', { cookie: admin, method: 'POST', body: {
    ...firstSlot, sections: [{ productId: 'product-lid', plannedMinutes: 10, totalUnits: 10, scrapUnits: 0, downtime: [] }],
  } });
  assert.equal(duplicate.response.status, 409);
  const overCapacity = await call('/api/shift-runs', { cookie: admin, method: 'POST', body: {
    ...firstSlot, sections: [{ productId: 'product-bracket', plannedMinutes: 1, totalUnits: 1, scrapUnits: 0, downtime: [] }],
  } });
  assert.equal(overCapacity.response.status, 409);
  const overOee = await call('/api/shift-runs', { cookie: admin, method: 'POST', body: {
    ...firstSlot, sections: [{ productId: 'product-bracket', plannedMinutes: 1, totalUnits: 100, scrapUnits: 0, downtime: [] }],
  } });
  assert.equal(overOee.response.status, 400);

  const rateChange = await call('/api/rates', { cookie: admin, method: 'POST', body: {
    machineId: 'machine-press-1', productId: 'product-box', idealCycleSec: 4.7,
  } });
  assert.equal(rateChange.response.status, 200, rateChange.text);
  rows = (await call('/api/records', { cookie: admin })).data.records
    .filter(row => row.workDate === day && row.machineId === firstSlot.machineId && row.shiftId === firstSlot.shiftId);
  assert.equal(rows.find(row => row.productId === 'product-box').idealCycleSecSnapshot, 5.8);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM machine_product_rates WHERE machine_id='machine-press-1' AND product_id='product-box'`).get().n, 1);

  const viewer = await login('rapor@demo.local');
  const invalidOrganizationName = await call('/api/organization-settings', { cookie: admin, method: 'PATCH', body: { name: ' ' } });
  assert.equal(invalidOrganizationName.response.status, 400, 'organization name must be valid before saving');
  const updatedOrganizationName = await call('/api/organization-settings', { cookie: admin, method: 'PATCH', body: { name: 'Örnek Üretim Çok Tesisli' } });
  assert.equal(updatedOrganizationName.response.status, 200, updatedOrganizationName.text);
  assert.equal(updatedOrganizationName.data.organization.name, 'Örnek Üretim Çok Tesisli');
  assert.equal((await call('/api/me', { cookie: admin })).data.user.organizationName, 'Örnek Üretim Çok Tesisli',
    'the renamed organization is reflected in every site context');
  const forbiddenOrganizationRename = await call('/api/organization-settings', { cookie: viewer, method: 'PATCH', body: { name: 'Viewer cannot rename' } });
  assert.equal(forbiddenOrganizationRename.response.status, 403, 'only an administrator may rename the organization');
  const selfServiceOrganizationRename = await call('/api/organization-settings', { cookie: verifiedSignup.cookie, method: 'PATCH', body: { name: 'Kendi Firma Adı' } });
  assert.equal(selfServiceOrganizationRename.response.status, 200, selfServiceOrganizationRename.text);
  assert.equal(db.prepare("SELECT name FROM organizations WHERE id='org-demo'").get().name, 'Örnek Üretim Çok Tesisli',
    'an administrator cannot rename a different tenant through the organization-settings route');
  assert(db.prepare("SELECT 1 FROM audit_logs WHERE organization_id='org-demo' AND entity_type='organization' AND action='update_name'").get(),
    'organization renames create audit events');

  const updatedOeeTarget = await call('/api/site-settings', { cookie: admin, method: 'PATCH', body: { oeeTarget: 0.82 } });
  assert.equal(updatedOeeTarget.response.status, 200, updatedOeeTarget.text);
  assert.equal(updatedOeeTarget.data.site.oeeTarget, 0.82);
  assert.equal((await call('/api/reference-data', { cookie: viewer })).data.site.oeeTarget, 0.82,
    'all users in the site see the administrator-configured target');
  assert.equal((await call('/api/sites', { cookie: admin })).data.sites.find(site => site.id === 'site-demo').oeeTarget, 0.82);
  const invalidOeeTarget = await call('/api/site-settings', { cookie: admin, method: 'PATCH', body: { oeeTarget: 1.2 } });
  assert.equal(invalidOeeTarget.response.status, 400, 'target above 100% is rejected');
  const forbiddenOeeTarget = await call('/api/site-settings', { cookie: viewer, method: 'PATCH', body: { oeeTarget: 0.5 } });
  assert.equal(forbiddenOeeTarget.response.status, 403, 'only an administrator may change the site target');
  assert(db.prepare("SELECT 1 FROM audit_logs WHERE entity_type='site' AND entity_id='site-demo' AND action='update_oee_target'").get(),
    'target changes are audited');

  const forbiddenEntry = await call('/api/shift-runs', { cookie: viewer, method: 'POST', body: firstSlot });
  assert.equal(forbiddenEntry.response.status, 403);
  const forbiddenRate = await call('/api/rates', { cookie: viewer, method: 'POST', body: {
    machineId: 'machine-press-1', productId: 'product-lid', idealCycleSec: 3.8,
  } });
  assert.equal(forbiddenRate.response.status, 403);
  const forbiddenDefinitionRead = await call('/api/definitions', { cookie: viewer });
  assert.equal(forbiddenDefinitionRead.response.status, 403, 'definition management is admin-only');
  const forbiddenDefinitionWrite = await call(`/api/definitions/machines/${createdDefinitions.machine.id}`, {
    cookie: viewer, method: 'PATCH', body: { active: false },
  });
  assert.equal(forbiddenDefinitionWrite.response.status, 403);
  const forbiddenCsvImport = await call('/api/import/csv', { cookie: viewer, method: 'POST', body: { csv: 'Tarih;Makine', dryRun: true } });
  assert.equal(forbiddenCsvImport.response.status, 403, 'CSV import is restricted to administrators');

  const currentCsvHeaders = ['Tarih','Makine kodu','Makine','Hat','Vardiya','Vardiya kapasitesi dk','Ürün kodu','Ürün adı','Birim','İdeal sn/birim','Planlı dk','Duruş dk','Duruş detayları JSON','Toplam','Fire','Not','İnceleme durumu','Onaylayan','Onay zamanı'];
  const legacyCsvHeaders = ['Tarih','Makine','Bölüm','Vardiya','Vardiya planlı dk','Ürün kodu','Ürün adı','İdeal sn/adet','Ürün varsayılan sn/adet','Makineye özel sn/adet','Planlı dk','Duruş dk','Duruş nedenleri','Duruş detayları JSON','Toplam adet','Hatalı adet','İyi adet','Kullanılabilirlik','Performans','Kalite','OEE','Not'];
  const encodeCsv = (headers, rows) => '\ufeff' + [headers, ...rows].map(row => row.map(value => {
    const text = String(value ?? '');
    return /[;"\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(';')).join('\r\n');
  const currentImportDate = dateOffset(3);
  const currentCsv = encodeCsv(currentCsvHeaders, [[currentImportDate,'CSV-M01','CSV Import Press','CSV Line','CSV Import Shift',180,'CSV-P01','CSV Product','adet',4,100,5,
    JSON.stringify([{ reason: 'CSV Setup', minutes: 5, note: 'CSV downtime note' }]),1000,10,'Quoted; "CSV" note','Bekliyor','','']]);
  const countsBeforePreview = db.prepare(`SELECT (SELECT COUNT(*) FROM machines WHERE site_id='site-demo') AS machines,
    (SELECT COUNT(*) FROM products WHERE organization_id='org-demo') AS products,
    (SELECT COUNT(*) FROM shifts WHERE site_id='site-demo') AS shifts,
    (SELECT COUNT(*) FROM downtime_reasons WHERE site_id='site-demo') AS reasons,
    (SELECT COUNT(*) FROM shift_runs WHERE site_id='site-demo') AS runs,
    (SELECT COUNT(*) FROM production_sections) AS sections,
    (SELECT COUNT(*) FROM audit_logs WHERE site_id='site-demo') AS audits`).get();
  const currentPreview = await call('/api/import/csv', { cookie: admin, method: 'POST', body: { csv: currentCsv, dryRun: true } });
  assert.equal(currentPreview.response.status, 200, currentPreview.text);
  assert.equal(currentPreview.data.mode, 'preview');
  assert.equal(currentPreview.data.importedRows, 1);
  assert.equal(currentPreview.data.invalidRows, 0);
  assert.deepEqual(currentPreview.data.newDefinitions, { machines: 1, products: 1, shifts: 1, reasons: 1 });
  assert.deepEqual(db.prepare(`SELECT (SELECT COUNT(*) FROM machines WHERE site_id='site-demo') AS machines,
    (SELECT COUNT(*) FROM products WHERE organization_id='org-demo') AS products,
    (SELECT COUNT(*) FROM shifts WHERE site_id='site-demo') AS shifts,
    (SELECT COUNT(*) FROM downtime_reasons WHERE site_id='site-demo') AS reasons,
    (SELECT COUNT(*) FROM shift_runs WHERE site_id='site-demo') AS runs,
    (SELECT COUNT(*) FROM production_sections) AS sections,
    (SELECT COUNT(*) FROM audit_logs WHERE site_id='site-demo') AS audits`).get(), countsBeforePreview,
  'CSV preview rolls back production data, definitions, rates and audit events');
  const currentCommitted = await call('/api/import/csv', { cookie: admin, method: 'POST', body: { csv: currentCsv, dryRun: false } });
  assert.equal(currentCommitted.response.status, 200, currentCommitted.text);
  assert.equal(currentCommitted.data.importedRows, 1);
  assert.deepEqual(currentCommitted.data.newDefinitions, { machines: 1, products: 1, shifts: 1, reasons: 1 });
  let importedRecord = (await call('/api/records', { cookie: admin })).data.records.find(row => row.workDate === currentImportDate && row.machineCode === 'CSV-M01');
  assert(importedRecord);
  assert.equal(importedRecord.capacityMinutesSnapshot, 180);
  assert.equal(importedRecord.idealCycleSecSnapshot, 4);
  assert.equal(importedRecord.scrapUnits, 10);
  assert.equal(importedRecord.note, 'Quoted; "CSV" note');
  assert.equal(importedRecord.downtime[0].reasonName, 'CSV Setup');
  assert.equal(importedRecord.downtime[0].minutes, 5);
  assert.equal(importedRecord.reviewStatus, 'pending', 'imported records enter the normal review flow');
  const duplicatePreview = await call('/api/import/csv', { cookie: admin, method: 'POST', body: { csv: currentCsv, dryRun: true } });
  assert.equal(duplicatePreview.data.importedRows, 0);
  assert.equal(duplicatePreview.data.duplicateRows, 1, 're-importing a record does not duplicate a product section');

  const toleratedCsv = encodeCsv(currentCsvHeaders, [[dateOffset(9),'CSV-TOL-01','Tolerans Pres','CSV Line','CSV Tolerans',180,
    'CSV-TOL-P01','Tolerans Ürün','adet',10,100,0,'',660,0,'Yüzde on tolerans','Bekliyor','','']]);
  const toleratedCsvResult = await call('/api/import/csv', { cookie: admin, method: 'POST', body: { csv: toleratedCsv, dryRun: false } });
  assert.equal(toleratedCsvResult.data.importedRows, 1, 'CSV import follows the same 110% ideal-runtime tolerance');
  const rejectedCsv = encodeCsv(currentCsvHeaders, [[dateOffset(10),'CSV-TOL-01','Tolerans Pres','CSV Line','CSV Tolerans',180,
    'CSV-TOL-P01','Tolerans Ürün','adet',10,100,0,'',661,0,'Limit üstü','Bekliyor','','']]);
  const rejectedCsvResult = await call('/api/import/csv', { cookie: admin, method: 'POST', body: { csv: rejectedCsv, dryRun: true } });
  assert.equal(rejectedCsvResult.data.importedRows, 0);
  assert.equal(rejectedCsvResult.data.invalidRows, 1);
  assert.match(rejectedCsvResult.data.errors[0].message, /%110/);

  const partialDate = dateOffset(6);
  const partialCsv = encodeCsv(currentCsvHeaders, [
    [partialDate,'CSV-M02','CSV Second Press','CSV Line','CSV Shift 2',180,'CSV-P02','CSV Product 2','adet',4,100,0,'',100,0,'Valid row','','',''],
    [partialDate,'CSV-M03','CSV Rejected Press','CSV Line','CSV Shift 3',180,'CSV-P03','CSV Product 3','adet',100,100,0,'',100,0,'Over OEE','','',''],
  ]);
  const partialPreview = await call('/api/import/csv', { cookie: admin, method: 'POST', body: { csv: partialCsv, dryRun: true } });
  assert.equal(partialPreview.response.status, 200, partialPreview.text);
  assert.equal(partialPreview.data.importedRows, 1);
  assert.equal(partialPreview.data.invalidRows, 1);
  assert.equal(partialPreview.data.errors[0].row, 3);
  assert.deepEqual(partialPreview.data.newDefinitions, { machines: 1, products: 1, shifts: 1, reasons: 0 },
    'definitions created for a failed row are rolled back during preview');
  const partialCommit = await call('/api/import/csv', { cookie: admin, method: 'POST', body: { csv: partialCsv, dryRun: false } });
  assert.equal(partialCommit.data.importedRows, 1);
  assert.equal(partialCommit.data.invalidRows, 1, 'valid rows can be committed while invalid rows are skipped');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM machines WHERE site_id='site-demo' AND code='CSV-M03'").get().n, 0,
    'failed row definitions are rolled back on commit');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM production_sections ps JOIN products p ON p.id=ps.product_id WHERE p.code='CSV-P02'").get().n, 1);

  const legacyImportDate = dateOffset(8);
  const legacyCsv = encodeCsv(legacyCsvHeaders, [[legacyImportDate,'Pres 01','Şekillendirme','Gündüz',450,'PL-101','Kapak 40 mm',3.9,4.2,3.9,100,5,
    'Malzeme bekleme 5dk',JSON.stringify([{ reason: 'Malzeme bekleme', min: 5 }]),500,2,498,'','','','','Legacy CSV note']]);
  const legacyPreview = await call('/api/import/csv', { cookie: admin, method: 'POST', body: { csv: legacyCsv, dryRun: true } });
  assert.equal(legacyPreview.response.status, 200, legacyPreview.text);
  assert.equal(legacyPreview.data.importedRows, 1, 'standalone-prototype CSV headers and downtime JSON remain compatible');
  const legacyCommitted = await call('/api/import/csv', { cookie: admin, method: 'POST', body: { csv: legacyCsv, dryRun: false } });
  assert.equal(legacyCommitted.data.importedRows, 1);
  importedRecord = (await call('/api/records', { cookie: admin })).data.records.find(row => row.workDate === legacyImportDate && row.productCode === 'PL-101');
  assert(importedRecord);
  assert.equal(importedRecord.machineId, 'machine-press-1');
  assert.equal(importedRecord.downtime[0].reasonName, 'Malzeme bekleme');
  assert.equal(importedRecord.idealCycleSecSnapshot, 3.9);
  const malformedCsv = await call('/api/import/csv', { cookie: admin, method: 'POST', body: { csv: 'Tarih;Makine;Vardiya;Ürün;Planlı dk;Toplam\n"unclosed', dryRun: true } });
  assert.equal(malformedCsv.response.status, 400, 'malformed quoting is rejected before any writes');

  // An operator restricted to one machine cannot read or write outside that scope.
  db.prepare(`UPDATE role_assignments SET machine_id='machine-press-1' WHERE user_id='user-operator' AND role='operator'`).run();
  const operator = await login('operator@demo.local');
  const operatorRefs = (await call('/api/reference-data', { cookie: operator })).data;
  assert.deepEqual(operatorRefs.machines.map(machine => machine.id), ['machine-press-1']);
  const outOfScope = await call('/api/shift-runs', { cookie: operator, method: 'POST', body: {
    workDate: dateOffset(1), machineId: 'machine-pack-1', shiftId: 'shift-evening',
    sections: [{ productId: 'product-box', plannedMinutes: 10, totalUnits: 1, scrapUnits: 0, downtime: [] }],
  } });
  assert.equal(outOfScope.response.status, 403);
  const allowed = await call('/api/shift-runs', { cookie: operator, method: 'POST', body: {
    workDate: dateOffset(1), machineId: 'machine-press-1', shiftId: 'shift-evening',
    sections: [{ productId: 'product-bracket', plannedMinutes: 100, totalUnits: 250, scrapUnits: 2, downtime: [] }],
  } });
  assert.equal(allowed.response.status, 201, allowed.text);

  const supervisor = await login('vardiya@demo.local');
  const concurrentSlot = { workDate: dateOffset(2), machineId: 'machine-pack-1', shiftId: 'shift-day' };
  const attempts = await Promise.all([
    call('/api/shift-runs', { cookie: admin, method: 'POST', body: { ...concurrentSlot, sections: [{ productId: 'product-box', plannedMinutes: 300, totalUnits: 1, scrapUnits: 0, downtime: [] }] } }),
    call('/api/shift-runs', { cookie: supervisor, method: 'POST', body: { ...concurrentSlot, sections: [{ productId: 'product-bracket', plannedMinutes: 300, totalUnits: 1, scrapUnits: 0, downtime: [] }] } }),
  ]);
  assert.deepEqual(attempts.map(x => x.response.status).sort(), [201, 409]);
  const concurrentRows = (await call('/api/records', { cookie: admin })).data.records
    .filter(row => row.workDate === concurrentSlot.workDate && row.machineId === concurrentSlot.machineId && row.shiftId === concurrentSlot.shiftId);
  assert.equal(concurrentRows.length, 1);
  assert.equal(concurrentRows[0].plannedMinutes, 300);

  // Supervisors can correct a record within shift-capacity and OEE constraints, then approve it.
  const boxRecord = (await call('/api/records', { cookie: admin })).data.records.find(row => row.workDate === day && row.productId === 'product-box' && row.machineId === 'machine-press-1');
  assert(boxRecord);
  assert.equal(boxRecord.reviewStatus, 'pending');
  const forbiddenCorrection = await call(`/api/records/${boxRecord.id}`, { cookie: operator, method: 'PATCH', body: {
    plannedMinutes: 170, totalUnits: 1300, scrapUnits: 10, note: 'yetkisiz', downtime: [],
  } });
  assert.equal(forbiddenCorrection.response.status, 403);
  const correction = { plannedMinutes: 170, totalUnits: 1300, scrapUnits: 10, note: 'Sayım düzeltildi',
    downtime: [{ reasonId: 'reason-2', minutes: 10, note: 'Vardiya defteriyle doğrulandı' }] };
  const edited = await call(`/api/records/${boxRecord.id}`, { cookie: supervisor, method: 'PATCH', body: correction });
  assert.equal(edited.response.status, 200, edited.text);
  assert.equal(edited.data.record.reviewStatus, 'pending');
  assert.equal(edited.data.record.idealCycleSecSnapshot, 5.8);
  assert.equal(edited.data.record.downtime[0].note, 'Vardiya defteriyle doğrulandı');
  assert.equal(db.prepare('SELECT allocated_minutes FROM shift_runs WHERE id=?').get(boxRecord.shiftRunId).allocated_minutes, 440);

  const overCapacityCorrection = await call(`/api/records/${boxRecord.id}`, { cookie: supervisor, method: 'PATCH', body: { ...correction, plannedMinutes: 181 } });
  assert.equal(overCapacityCorrection.response.status, 409);
  const overOeeCorrection = await call(`/api/records/${boxRecord.id}`, { cookie: supervisor, method: 'PATCH', body: { ...correction, totalUnits: 4000 } });
  assert.equal(overOeeCorrection.response.status, 400);
  const approved = await call(`/api/records/${boxRecord.id}/review`, { cookie: supervisor, method: 'POST', body: {} });
  assert.equal(approved.response.status, 200, approved.text);
  assert.equal(approved.data.record.reviewStatus, 'approved');
  assert.equal(approved.data.record.reviewedByName, 'Vardiya sorumlusu');
  const duplicateApproval = await call(`/api/records/${boxRecord.id}/review`, { cookie: supervisor, method: 'POST', body: {} });
  assert.equal(duplicateApproval.response.status, 409);
  const reopened = await call(`/api/records/${boxRecord.id}`, { cookie: supervisor, method: 'PATCH', body: { ...correction, note: 'Onay sonrası yeniden düzeltildi' } });
  assert.equal(reopened.response.status, 200);
  assert.equal(reopened.data.record.reviewStatus, 'pending', 'correction clears an earlier approval');
  const approvedAgain = await call(`/api/records/${boxRecord.id}/review`, { cookie: supervisor, method: 'POST', body: {} });
  assert.equal(approvedAgain.data.record.reviewStatus, 'approved');

  // Record removal is a reversible, audited admin archive; the production row and downtime remain stored.
  assert.equal((await call(`/api/records/${boxRecord.id}/archive`, { cookie: supervisor, method: 'POST', body: {
    reason: 'Yanlış giriş', confirmation: 'ARCHIVE_PRODUCTION_SECTION',
  } })).response.status, 403, 'supervisors cannot archive production history');
  assert.equal((await call('/api/records/archived', { cookie: viewer })).response.status, 403,
    'viewers cannot inspect archived records');
  assert.equal((await call(`/api/records/${boxRecord.id}/archive`, { cookie: admin, method: 'POST', body: {
    reason: 'Yanlış giriş', confirmation: 'wrong',
  } })).response.status, 400, 'archive requires the exact explicit confirmation phrase');
  assert.equal((await call(`/api/records/${boxRecord.id}/archive`, { cookie: admin, method: 'POST', body: {
    reason: '  ', confirmation: 'ARCHIVE_PRODUCTION_SECTION',
  } })).response.status, 400, 'archive requires an audit reason');
  assert.equal((await call(`/api/records/${boxRecord.id}/archive`, { cookie: verifiedSignup.cookie, method: 'POST', body: {
    reason: 'Cross-tenant attempt', confirmation: 'ARCHIVE_PRODUCTION_SECTION',
  } })).response.status, 404, 'another tenant cannot archive this section');
  const recordCountBeforeArchive = db.prepare('SELECT COUNT(*) AS n FROM production_sections WHERE id=?').get(boxRecord.id).n;
  const archivedBox = await call(`/api/records/${boxRecord.id}/archive`, { cookie: admin, method: 'POST', body: {
    reason: 'Mükerrer üretim girişi', confirmation: 'ARCHIVE_PRODUCTION_SECTION',
  } });
  assert.equal(archivedBox.response.status, 200, archivedBox.text);
  assert.equal(archivedBox.data.reversible, true);
  assert.equal(archivedBox.data.record.isArchived, true);
  assert.equal(archivedBox.data.record.archiveReason, 'Mükerrer üretim girişi');
  assert.equal((await call('/api/records', { cookie: admin })).data.records.some(row => row.id === boxRecord.id), false,
    'archived sections leave active records and OEE inputs');
  const archiveList = await call('/api/records/archived', { cookie: admin });
  assert.equal(archiveList.response.status, 200, archiveList.text);
  assert.equal(archiveList.data.records.find(row => row.id === boxRecord.id).downtime[0].note, 'Vardiya defteriyle doğrulandı',
    'archiving retains linked downtime details');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM production_sections WHERE id=?').get(boxRecord.id).n, recordCountBeforeArchive,
    'archiving does not physically delete the section');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM downtime_events WHERE production_section_id=?').get(boxRecord.id).n, 1);
  assert.equal(db.prepare('SELECT allocated_minutes FROM shift_runs WHERE id=?').get(boxRecord.shiftRunId).allocated_minutes, 270,
    'archive frees its planned minutes from active shift allocation');
  assert.equal((await call(`/api/records/${boxRecord.id}`, { cookie: supervisor, method: 'PATCH', body: correction })).response.status, 404,
    'an archived record cannot be edited until restored');
  const replacementSection = await call('/api/shift-runs', { cookie: admin, method: 'POST', body: {
    ...firstSlot, sections: [{ productId: 'product-bracket', plannedMinutes: 180, totalUnits: 600, scrapUnits: 0, downtime: [] }],
  } });
  assert.equal(replacementSection.response.status, 201, replacementSection.text);
  assert.equal(replacementSection.data.allocatedMinutes, 450, 'replacement production fills only the capacity released by archiving');
  const restoreOverCapacity = await call(`/api/records/${boxRecord.id}/restore`, { cookie: admin, method: 'POST', body: {
    reason: 'Kapasite denetimi', confirmation: 'RESTORE_PRODUCTION_SECTION',
  } });
  assert.equal(restoreOverCapacity.response.status, 409, 'restore cannot exceed the remaining shift capacity');
  const archivedReplacement = (await call('/api/records', { cookie: admin })).data.records
    .find(row => row.workDate === day && row.productId === 'product-bracket' && row.machineId === firstSlot.machineId);
  assert(archivedReplacement);
  assert.equal((await call(`/api/records/${archivedReplacement.id}/archive`, { cookie: admin, method: 'POST', body: {
    reason: 'Kapasite senaryosu tamamlandı', confirmation: 'ARCHIVE_PRODUCTION_SECTION',
  } })).response.status, 200);
  assert.equal(db.prepare('SELECT allocated_minutes FROM shift_runs WHERE id=?').get(boxRecord.shiftRunId).allocated_minutes, 270);
  assert.equal((await call(`/api/records/${boxRecord.id}/restore`, { cookie: supervisor, method: 'POST', body: {
    reason: 'Yetkisiz geri yükleme', confirmation: 'RESTORE_PRODUCTION_SECTION',
  } })).response.status, 403);
  const restoredBox = await call(`/api/records/${boxRecord.id}/restore`, { cookie: admin, method: 'POST', body: {
    reason: 'Vardiya sorumlusu ile doğrulandı', confirmation: 'RESTORE_PRODUCTION_SECTION',
  } });
  assert.equal(restoredBox.response.status, 200, restoredBox.text);
  assert.equal(restoredBox.data.record.isArchived, false);
  assert.equal(restoredBox.data.record.reviewStatus, 'approved', 'restore preserves approval state and production snapshots');
  assert.equal(restoredBox.data.record.downtime[0].note, 'Vardiya defteriyle doğrulandı');
  assert.equal(db.prepare('SELECT allocated_minutes FROM shift_runs WHERE id=?').get(boxRecord.shiftRunId).allocated_minutes, 440);
  assert(db.prepare(`SELECT 1 FROM audit_logs WHERE entity_id=? AND entity_type='production_section' AND action='archive'`).get(boxRecord.id));
  assert(db.prepare(`SELECT 1 FROM audit_logs WHERE entity_id=? AND entity_type='production_section' AND action='restore'`).get(boxRecord.id));
  const archivedDefinition = await call(`/api/records/${definitionRecord.id}/archive`, { cookie: admin, method: 'POST', body: {
    reason: 'Eski kalite doğrulama satırı', confirmation: 'ARCHIVE_PRODUCTION_SECTION',
  } });
  assert.equal(archivedDefinition.response.status, 200, archivedDefinition.text);
  assert.equal((await call('/api/records', { cookie: admin })).data.records.some(row => row.id === definitionRecord.id), false);

  // Admins can issue expiring, machine-scoped invitations; only the hash is stored.
  const forbiddenInvite = await call('/api/invitations', { cookie: operator, method: 'POST', body: {
    email: 'forbidden@example.test', role: 'viewer',
  } });
  assert.equal(forbiddenInvite.response.status, 403);
  const invalidAdminInvite = await call('/api/invitations', { cookie: admin, method: 'POST', body: {
    email: 'bad-role@example.test', role: 'admin',
  } });
  assert.equal(invalidAdminInvite.response.status, 400);
  const invitationResult = await call('/api/invitations', { cookie: admin, method: 'POST', body: {
    email: 'new.operator@example.test', role: 'operator', machineId: 'machine-press-1',
  } });
  assert.equal(invitationResult.response.status, 201, invitationResult.text);
  const invite = invitationResult.data.invitation;
  assert.equal(invitationResult.data.delivery, 'preview');
  assert.equal(invite.token, undefined, 'the API never returns the raw token separately');
  const inviteToken = new URL(invite.inviteUrl).searchParams.get('invite');
  assert.equal(inviteToken.length, 43);
  const storedToken = db.prepare('SELECT token_hash FROM user_invitations WHERE id=?').get(invite.id).token_hash;
  assert.notEqual(storedToken, inviteToken);
  const validatedInvite = await call(`/api/invitations/validate?token=${encodeURIComponent(inviteToken)}`);
  assert.equal(validatedInvite.response.status, 200);
  assert.equal(validatedInvite.data.invitation.email, 'new.operator@example.test');
  assert.equal(validatedInvite.data.invitation.accountExists, false);
  const roster = await call('/api/users', { cookie: admin });
  assert(roster.data.invitations.some(item => item.id === invite.id));
  assert(!JSON.stringify(roster.data).includes(invite.token));
  const weakPassword = await call('/api/invitations/accept', { method: 'POST', body: {
    token: inviteToken, name: 'Yeni Operatör', password: 'short',
  } });
  assert.equal(weakPassword.response.status, 400);
  const acceptedInvite = await call('/api/invitations/accept', { method: 'POST', body: {
    token: inviteToken, name: 'Yeni Operatör', password: 'strong-demo-password',
  } });
  assert.equal(acceptedInvite.response.status, 200, acceptedInvite.text);
  assert.equal(acceptedInvite.data.user.role, 'operator');
  assert.equal((await call('/api/me', { cookie: acceptedInvite.cookie })).response.status, 200);
  const invitedRefs = (await call('/api/reference-data', { cookie: acceptedInvite.cookie })).data;
  assert.deepEqual(invitedRefs.machines.map(machine => machine.id), ['machine-press-1']);
  const reusedInvite = await call('/api/invitations/accept', { method: 'POST', body: {
    token: inviteToken, name: 'Başka Kullanıcı', password: 'another-strong-password',
  } });
  assert.equal(reusedInvite.response.status, 400);

  const crossTenantInviteResult = await call('/api/invitations', { cookie: admin, method: 'POST', body: {
    email: verifiedSignup.data.user.email, role: 'viewer',
  } });
  assert.equal(crossTenantInviteResult.response.status, 201, crossTenantInviteResult.text);
  const crossTenantInvite = crossTenantInviteResult.data.invitation;
  const crossTenantToken = new URL(crossTenantInvite.inviteUrl).searchParams.get('invite');
  const crossTenantValidated = await call(`/api/invitations/validate?token=${encodeURIComponent(crossTenantToken)}`);
  assert.equal(crossTenantValidated.data.invitation.accountExists, true);
  assert.equal(crossTenantValidated.data.invitation.accountActive, true);
  const crossTenantNewAccountAttempt = await call('/api/invitations/accept', { method: 'POST', body: {
    token: crossTenantToken, name: 'Taklit Hesap', password: 'another-strong-password',
  } });
  assert.equal(crossTenantNewAccountAttempt.response.status, 409, 'an existing account cannot be shadowed by creating another user');
  const wrongAccountAccept = await call('/api/invitations/accept-existing', { cookie: admin, method: 'POST', body: { token: crossTenantToken } });
  assert.equal(wrongAccountAccept.response.status, 403, 'acceptance requires an authenticated session matching the invited email');
  const linkedExistingAccount = await call('/api/invitations/accept-existing', { cookie: verifiedSignup.cookie, method: 'POST', body: { token: crossTenantToken } });
  assert.equal(linkedExistingAccount.response.status, 200, linkedExistingAccount.text);
  assert.equal(linkedExistingAccount.data.user.userId, verifiedSignup.data.user.userId, 'cross-tenant invitation links to the authenticated existing user');
  assert.equal(linkedExistingAccount.data.user.role, 'viewer', 'invitation grants only its requested site role');
  assert(linkedExistingAccount.data.user.accessibleSites.some(site => site.id === 'site-demo'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE email=? COLLATE NOCASE').get(verifiedSignup.data.user.email).n, 1,
    'cross-tenant linking never creates a duplicate account');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM role_assignments WHERE user_id=? AND site_id='site-demo' AND role='viewer' AND active=1`)
    .get(verifiedSignup.data.user.userId).n, 1);
  const reusedCrossTenantInvite = await call('/api/invitations/accept-existing', { cookie: linkedExistingAccount.cookie, method: 'POST', body: { token: crossTenantToken } });
  assert.equal(reusedCrossTenantInvite.response.status, 400, 'existing-account invitation tokens remain single-use');

  const savedInviteEnvKeys = ['NODE_ENV','RESEND_API_KEY','RESEND_FROM_EMAIL','PUBLIC_APP_URL'];
  const savedInviteEnv = Object.fromEntries(savedInviteEnvKeys.map(key => [key, process.env[key]]));
  const fetchBeforeInviteMock = globalThis.fetch;
  const inviteEmailRequests = [];
  let inviteDeliveryMode = 'success';
  globalThis.fetch = async (input, options) => {
    if (String(input) === 'https://api.resend.com/emails') {
      inviteEmailRequests.push(JSON.parse(options.body));
      const ok = inviteDeliveryMode === 'success';
      return { ok, status: ok ? 200 : 503 };
    }
    return Reflect.apply(fetchBeforeInviteMock, globalThis, [input, options]);
  };
  try {
    process.env.NODE_ENV = 'production';
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.RESEND_FROM_EMAIL = 'Fabrika Lite <noreply@example.test>';
    process.env.PUBLIC_APP_URL = 'https://fabrika.example.test';
    const productionInvite = await call('/api/invitations', { cookie: admin, method: 'POST', body: {
      email: 'production.invitee@example.test', role: 'operator',
    } });
    assert.equal(productionInvite.response.status, 201, productionInvite.text);
    assert.equal(productionInvite.data.delivery, 'email');
    assert.equal(productionInvite.data.invitation.inviteUrl, undefined, 'production never exposes an invitation token in the API response');
    assert.equal(inviteEmailRequests[0].to[0], 'production.invitee@example.test');
    assert.equal(inviteEmailRequests[0].subject.includes('kullanıcı daveti'), true);
    const sentInviteLink = new URL(inviteEmailRequests[0].html.match(/href="([^"]+)"/)[1]);
    assert.equal(sentInviteLink.origin, 'https://fabrika.example.test');
    const sentInviteToken = sentInviteLink.searchParams.get('invite');
    const productionInviteStored = db.prepare('SELECT token_hash FROM user_invitations WHERE id=?').get(productionInvite.data.invitation.id);
    assert.notEqual(productionInviteStored.token_hash, sentInviteToken, 'the invitation token is stored only as a hash');

    inviteDeliveryMode = 'failure';
    const failedInviteDelivery = await call('/api/invitations', { cookie: admin, method: 'POST', body: {
      email: 'retry.invitee@example.test', role: 'viewer',
    } });
    assert.equal(failedInviteDelivery.response.status, 502);
    const retryInviteId = db.prepare("SELECT id FROM user_invitations WHERE email='retry.invitee@example.test' AND used_at IS NULL").get().id;
    inviteDeliveryMode = 'success';
    db.prepare('DELETE FROM auth_rate_limits').run();
    const retriedInvite = await call(`/api/invitations/${retryInviteId}/resend`, { cookie: admin, method: 'POST', body: {} });
    assert.equal(retriedInvite.response.status, 200, retriedInvite.text);
    assert.equal(retriedInvite.data.delivery, 'email');
    const retriedInviteLink = new URL(inviteEmailRequests.at(-1).html.match(/href="([^"]+)"/)[1]);
    const retriedInviteToken = retriedInviteLink.searchParams.get('invite');
    assert.equal((await call(`/api/invitations/validate?token=${encodeURIComponent(retriedInviteToken)}`)).response.status, 200,
      'failed delivery can be retried with a freshly rotated invite token');
  } finally {
    globalThis.fetch = fetchBeforeInviteMock;
    for (const key of savedInviteEnvKeys) {
      if (savedInviteEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedInviteEnv[key];
    }
    db.prepare('DELETE FROM auth_rate_limits').run();
  }

  const revokeResult = await call('/api/invitations', { cookie: admin, method: 'POST', body: {
    email: 'revoke.me@example.test', role: 'viewer',
  } });
  assert.equal(revokeResult.response.status, 201);
  const originalRevokeToken = new URL(revokeResult.data.invitation.inviteUrl).searchParams.get('invite');
  const resentDevInvite = await call(`/api/invitations/${revokeResult.data.invitation.id}/resend`, { cookie: admin, method: 'POST', body: {} });
  assert.equal(resentDevInvite.response.status, 200, resentDevInvite.text);
  assert.equal((await call(`/api/invitations/validate?token=${encodeURIComponent(originalRevokeToken)}`)).response.status, 400,
    'resend invalidates the previous token');
  const revoked = await call(`/api/invitations/${revokeResult.data.invitation.id}`, { cookie: admin, method: 'DELETE' });
  assert.equal(revoked.response.status, 200);
  const revokeToken = new URL(resentDevInvite.data.invitation.inviteUrl).searchParams.get('invite');
  const revokedValidation = await call(`/api/invitations/validate?token=${encodeURIComponent(revokeToken)}`);
  assert.equal(revokedValidation.response.status, 400);

  const forbiddenSiteCreate = await call('/api/sites', { cookie: viewer, method: 'POST', body: {
    name: 'Yetkisiz Tesis', industryTemplate: 'cnc_metal', timezone: 'Europe/Istanbul', machineCode: 'NO-01', machineName: 'Yasak',
  } });
  assert.equal(forbiddenSiteCreate.response.status, 403);
  const newSiteResult = await call('/api/sites', { cookie: admin, method: 'POST', body: {
    name: 'Ankara Pilot Tesisi', industryTemplate: 'cnc_metal', timezone: 'Europe/Istanbul',
    machineCode: 'CNC-02', machineName: 'CNC Merkez 02', lineName: 'Metal İşleme',
  } });
  assert.equal(newSiteResult.response.status, 201, newSiteResult.text);
  const newSite = newSiteResult.data.site;
  assert.equal(newSite.machineCount, 1);
  assert.equal(newSiteResult.data.user.accessibleSites.some(site => site.id === newSite.id), true);
  const siteDefaults = {
    shifts: db.prepare('SELECT COUNT(*) AS n FROM shifts WHERE site_id=?').get(newSite.id).n,
    reasons: db.prepare('SELECT COUNT(*) AS n FROM downtime_reasons WHERE site_id=?').get(newSite.id).n,
    machines: db.prepare('SELECT COUNT(*) AS n FROM machines WHERE site_id=?').get(newSite.id).n,
  };
  assert.deepEqual(siteDefaults, { shifts: 3, reasons: 6, machines: 1 });
  const duplicateSite = await call('/api/sites', { cookie: admin, method: 'POST', body: {
    name: 'Ankara Pilot Tesisi', industryTemplate: 'general', timezone: 'Europe/Istanbul', machineCode: 'ALT-02', machineName: 'İkinci makine',
  } });
  assert.equal(duplicateSite.response.status, 409);

  db.prepare('INSERT INTO organizations(id,name) VALUES(?,?)').run('org-foreign', 'Başka Firma');
  db.prepare('INSERT INTO sites(id,organization_id,name) VALUES(?,?,?)').run('site-foreign', 'org-foreign', 'Başka Tesis');
  db.prepare('INSERT INTO users(id,email,name,password_hash) VALUES(?,?,?,?)')
    .run('user-foreign', 'someone@other-company.test', 'Diğer Firma Kullanıcısı', passwordHash('irrelevant-password'));
  db.prepare('INSERT INTO role_assignments(id,organization_id,site_id,user_id,role) VALUES(?,?,?,?,?)')
    .run('role-foreign', 'org-foreign', 'site-foreign', 'user-foreign', 'operator');

  const switched = await call('/api/select-site', { cookie: admin, method: 'POST', body: { siteId: newSite.id } });
  assert.equal(switched.response.status, 200);
  assert.equal(switched.data.user.siteId, newSite.id);
  const newSiteRefs = (await call('/api/reference-data', { cookie: admin })).data;
  assert.equal(newSiteRefs.machines[0].code, 'CNC-02');
  assert.equal(newSiteRefs.shifts.length, 3);
  const nonAdminDemoAccess = await call('/api/demo-data', { cookie: viewer });
  assert.equal(nonAdminDemoAccess.response.status, 403, 'only an administrator may manage sample data');
  const emptyDemoStatus = await call('/api/demo-data', { cookie: admin });
  assert.equal(emptyDemoStatus.response.status, 200);
  assert.equal(emptyDemoStatus.data.enabled, true);
  assert.equal(emptyDemoStatus.data.hasProductionData, false);
  assert.deepEqual(emptyDemoStatus.data.batches, []);
  const loadedDemo = await call('/api/demo-data', { cookie: admin, method: 'POST', body: { days: 14 } });
  assert.equal(loadedDemo.response.status, 201, loadedDemo.text);
  assert.ok(loadedDemo.data.batch.runCount > 0);
  assert.ok(loadedDemo.data.batch.sectionCount > 0);
  const demoBatchAudit = db.prepare(`SELECT after_json FROM audit_logs WHERE organization_id=? AND site_id=?
    AND entity_type='demo_data_batch' AND entity_id=? AND action='load'`).get('org-demo', newSite.id, loadedDemo.data.batch.id);
  assert.ok(demoBatchAudit, 'sample-data load is auditable and scoped to the active site');
  const demoBatchPayload = JSON.parse(demoBatchAudit.after_json);
  assert.equal(demoBatchPayload.sectionIds.length, loadedDemo.data.batch.sectionCount);
  const loadedRecords = (await call('/api/records', { cookie: admin })).data.records;
  assert.equal(loadedRecords.length, loadedDemo.data.batch.sectionCount);
  assert.ok(loadedRecords.every(record => record.isDemoData), 'records identify generated rows as synthetic');
  const sampleToMix = loadedRecords[0];
  const reducedMinutes = Math.max(0.1, Math.round(Number(sampleToMix.plannedMinutes) * 0.5 * 10) / 10);
  const reducedUnits = Math.floor(reducedMinutes * 60 / sampleToMix.idealCycleSecSnapshot * 0.5);
  const reducedSample = await call(`/api/records/${sampleToMix.id}`, { cookie: admin, method: 'PATCH', body: {
    plannedMinutes: reducedMinutes, totalUnits: reducedUnits, scrapUnits: 0, note: 'Sample reset preservation test', downtime: [],
  } });
  assert.equal(reducedSample.response.status, 200, reducedSample.text);
  const mixedRun = db.prepare('SELECT id,capacity_minutes_snapshot AS capacity,allocated_minutes AS allocated FROM shift_runs WHERE id=?')
    .get(sampleToMix.shiftRunId);
  const mixedProducts = new Set(db.prepare('SELECT product_id AS productId FROM production_sections WHERE shift_run_id=?')
    .all(sampleToMix.shiftRunId).map(row => row.productId));
  const preservedProduct = newSiteRefs.products.find(product => !mixedProducts.has(product.id));
  assert.ok(preservedProduct, 'fixture leaves a distinct product for a real entry beside the sample');
  const freeMinutes = mixedRun.capacity - mixedRun.allocated;
  assert.ok(freeMinutes > 0.1);
  const realPlannedMinutes = Math.min(20, freeMinutes);
  const realRecord = await call('/api/shift-runs', { cookie: admin, method: 'POST', body: {
    workDate: sampleToMix.workDate, machineId: sampleToMix.machineId, shiftId: sampleToMix.shiftId,
    sections: [{ productId: preservedProduct.id, plannedMinutes: realPlannedMinutes,
      totalUnits: Math.floor(realPlannedMinutes * 60 / preservedProduct.defaultIdealCycleSec * 0.5), scrapUnits: 0, downtime: [], note: 'Gerçek kayıt korunmalı' }],
  } });
  assert.equal(realRecord.response.status, 201, realRecord.text);
  const loadedDemoStatus = await call('/api/demo-data', { cookie: admin });
  assert.equal(loadedDemoStatus.data.hasProductionData, true);
  assert.equal(loadedDemoStatus.data.batches[0].id, loadedDemo.data.batch.id);
  const duplicateDemoLoad = await call('/api/demo-data', { cookie: admin, method: 'POST', body: { days: 14 } });
  assert.equal(duplicateDemoLoad.response.status, 409, 'sample data cannot be mixed into a site that already has production entries');
  const unconfirmedDemoDelete = await call(`/api/demo-data/${loadedDemo.data.batch.id}`, { cookie: admin, method: 'DELETE', body: {} });
  assert.equal(unconfirmedDemoDelete.response.status, 400, 'removing sample rows requires an explicit confirmation');
  await call('/api/select-site', { cookie: admin, method: 'POST', body: { siteId: 'site-demo' } });
  const crossSiteDemoDelete = await call(`/api/demo-data/${loadedDemo.data.batch.id}`, {
    cookie: admin, method: 'DELETE', body: { confirmation: 'REMOVE_SITE_DEMO_DATA' },
  });
  assert.equal(crossSiteDemoDelete.response.status, 404, 'a batch from another site cannot be removed');
  await call('/api/select-site', { cookie: admin, method: 'POST', body: { siteId: newSite.id } });
  const demoDelete = await call(`/api/demo-data/${loadedDemo.data.batch.id}`, {
    cookie: admin, method: 'DELETE', body: { confirmation: 'REMOVE_SITE_DEMO_DATA' },
  });
  assert.equal(demoDelete.response.status, 200, demoDelete.text);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shift_runs WHERE site_id=?').get(newSite.id).n, 1,
    'reset retains a mixed shift run that still contains a real production section');
  const remainingNewSiteRecords = (await call('/api/records', { cookie: admin })).data.records;
  assert.equal(remainingNewSiteRecords.length, 1);
  assert.equal(remainingNewSiteRecords[0].isDemoData, false);
  assert.match(remainingNewSiteRecords[0].note, /Gerçek kayıt korunmalı/);
  const oldDemoNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const productionDemoStatus = await call('/api/demo-data', { cookie: admin });
  const productionDemoLoad = await call('/api/demo-data', { cookie: admin, method: 'POST', body: { days: 14 } });
  if (oldDemoNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldDemoNodeEnv;
  assert.equal(productionDemoStatus.data.enabled, false);
  assert.equal(productionDemoLoad.response.status, 404, 'the sample loader is unavailable in production');
  const assignment = await call('/api/site-members', { cookie: admin, method: 'POST', body: {
    userId: 'user-operator', role: 'operator', machineId: newSiteRefs.machines[0].id,
  } });
  assert.equal(assignment.response.status, 201, assignment.text);
  const duplicateAssignment = await call('/api/site-members', { cookie: admin, method: 'POST', body: {
    userId: 'user-operator', role: 'operator', machineId: newSiteRefs.machines[0].id,
  } });
  assert.equal(duplicateAssignment.response.status, 409);
  const crossTenantAssignment = await call('/api/site-members', { cookie: admin, method: 'POST', body: {
    userId: 'user-foreign', role: 'operator', machineId: newSiteRefs.machines[0].id,
  } });
  assert.equal(crossTenantAssignment.response.status, 404);
  const crossTenantSite = await call('/api/select-site', { cookie: admin, method: 'POST', body: { siteId: 'site-foreign' } });
  assert.equal(crossTenantSite.response.status, 403);
  const currentSiteRoster = await call('/api/users', { cookie: admin });
  assert(!currentSiteRoster.data.organizationUsers.some(user => user.email === 'someone@other-company.test'));
  const siteList = await call('/api/sites', { cookie: admin });
  assert(!siteList.data.sites.some(site => site.id === 'site-foreign'));
  const onlyAdmin = currentSiteRoster.data.users.find(user => user.role === 'admin');
  assert(onlyAdmin);
  const revokeLastAdmin = await call(`/api/site-members/${onlyAdmin.assignmentId}`, { cookie: admin, method: 'DELETE' });
  assert.equal(revokeLastAdmin.response.status, 409);
  db.prepare(`UPDATE role_assignments SET active=0 WHERE id=?`).run(onlyAdmin.assignmentId);
  const inheritedAdminSite = await call('/api/select-site', { cookie: admin, method: 'POST', body: { siteId: newSite.id } });
  assert.equal(inheritedAdminSite.response.status, 200, 'company admin access carries across sites in the same organization');
  assert.equal(inheritedAdminSite.data.user.role, 'admin');
  assert(inheritedAdminSite.data.user.accessibleSites.some(site => site.id === newSite.id));
  const revokeMembership = await call(`/api/site-members/${assignment.data.assignment.id}`, { cookie: admin, method: 'DELETE' });
  assert.equal(revokeMembership.response.status, 200);
  const reassignMembership = await call('/api/site-members', { cookie: admin, method: 'POST', body: {
    userId: 'user-operator', role: 'operator', machineId: newSiteRefs.machines[0].id,
  } });
  assert.equal(reassignMembership.response.status, 201);
  assert.equal(reassignMembership.data.assignment.id, assignment.data.assignment.id, 'revoked role is reactivated rather than duplicated');
  const siteAudit = (await call('/api/audit', { cookie: admin })).data.audit;
  assert(siteAudit.some(row => row.action === 'create' && row.entityType === 'site'));
  assert(siteAudit.some(row => row.action === 'assign' && row.entityType === 'site_membership'));
  const returnToDemo = await call('/api/select-site', { cookie: admin, method: 'POST', body: { siteId: 'site-demo' } });
  assert.equal(returnToDemo.data.user.siteId, 'site-demo');

  for (let attempt = 0; attempt < 8; attempt++) {
    const failedLogin = await call('/api/login', { method: 'POST', body: { email: 'throttle@example.test', password: 'wrong' } });
    assert.equal(failedLogin.response.status, 401);
  }
  const limitedLogin = await call('/api/login', { method: 'POST', body: { email: 'throttle@example.test', password: 'wrong' } });
  assert.equal(limitedLogin.response.status, 429);

  const exportedBackup = await call('/api/backup/export', { cookie: admin });
  assert.equal(exportedBackup.response.status, 200, exportedBackup.text);
  assert.match(exportedBackup.response.headers.get('content-type') || '', /application\/json/);
  assert.match(exportedBackup.response.headers.get('content-disposition') || '', /attachment; filename="fabrika-lite-yedek-\d{4}-\d{2}-\d{2}\.json"/);
  assert.equal(exportedBackup.response.headers.get('cache-control'), 'no-store');
  const backup = exportedBackup.data;
  assert.equal(backup.format, 'fabrika-lite-organization-backup');
  assert.equal(backup.version, 2);
  assert.equal(backup.organization.id, 'org-demo');
  assert(backup.sites.every(site => site.organization_id === 'org-demo'), 'backup includes only this organization’s sites');
  assert.deepEqual(Object.keys(backup.data).sort(), ['auditLogs','downtimeEvents','downtimeReasons','machines','products','rates','sectionArchives','sections','shiftRuns','shifts'].sort());
  assert.equal(Object.hasOwn(backup, 'users'), false, 'user accounts and password hashes are not exported');
  assert.equal(Object.hasOwn(backup, 'role_assignments'), false, 'access assignments are not exported');
  assert.equal(Object.hasOwn(backup, 'web_sessions'), false, 'sessions are not exported');
  assert.deepEqual(backup.counts.downtimeEvents, backup.data.downtimeEvents.length);
  assert.deepEqual(backup.counts.sectionArchives, backup.data.sectionArchives.length);
  assert.equal(backup.data.sectionArchives.length, 2, 'tenant backups preserve the active archive state');

  const viewerExport = await call('/api/backup/export', { cookie: viewer });
  assert.equal(viewerExport.response.status, 403, 'backup export is administrator-only');
  const viewerRestore = await callRaw('/api/backup/restore', { cookie: viewer, body: JSON.stringify(backup) });
  assert.equal(viewerRestore.response.status, 403, 'backup restore is administrator-only');

  const backupAuditCount = () => db.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE organization_id='org-demo' AND entity_type='organization_backup'`).get().n;
  assert.equal(backupAuditCount(), 0);
  const previewBackup = await callRaw('/api/backup/restore/preview', { cookie: admin, body: JSON.stringify(backup) });
  assert.equal(previewBackup.response.status, 200, previewBackup.text);
  assert.equal(previewBackup.data.mode, 'preview');
  assert.equal(previewBackup.data.totalInserted, 0);
  assert.equal(previewBackup.data.totalDuplicates, Object.values(backup.data).reduce((sum, rows) => sum + rows.length, 0));
  assert.equal(backupAuditCount(), 0, 'dry-run rolls back its audit event and makes no changes');

  const invalidChecksum = { ...backup, organization: { ...backup.organization, name: 'modified without a new checksum' } };
  const invalidPreview = await callRaw('/api/backup/restore/preview', { cookie: admin, body: JSON.stringify(invalidChecksum) });
  assert.equal(invalidPreview.response.status, 400, 'checksum detects tampered backup files');
  function resignBackup(document) {
    const { checksum, ...payload } = document;
    return { ...payload, checksum: crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex') };
  }
  const otherTenantBackup = resignBackup({ ...backup, organization: { ...backup.organization, id: 'org-foreign' } });
  const crossTenantPreview = await callRaw('/api/backup/restore/preview', { cookie: admin, body: JSON.stringify(otherTenantBackup) });
  assert.equal(crossTenantPreview.response.status, 403, 'a valid checksum cannot bypass organization scoping');
  const invalidFieldBackup = JSON.parse(JSON.stringify(backup));
  invalidFieldBackup.data.machines[0].active = '1';
  const invalidFieldPreview = await callRaw('/api/backup/restore/preview', {
    cookie: admin, body: JSON.stringify(resignBackup(invalidFieldBackup)),
  });
  assert.equal(invalidFieldPreview.response.status, 400, 'restore rejects fields with incorrect database types');
  const legacyBackup = JSON.parse(JSON.stringify(backup));
  legacyBackup.version = 1;
  delete legacyBackup.data.sectionArchives;
  delete legacyBackup.counts.sectionArchives;
  const legacyBackupPreview = await callRaw('/api/backup/restore/preview', {
    cookie: admin, body: JSON.stringify(resignBackup(legacyBackup)),
  });
  assert.equal(legacyBackupPreview.response.status, 200, legacyBackupPreview.text);
  assert.equal(legacyBackupPreview.data.totalDuplicates, Object.values(legacyBackup.data).reduce((sum, rows) => sum + rows.length, 0),
    'version-1 backups remain readable after archive-state support was added');

  const archivedMarker = backup.data.sectionArchives.find(row => row.section_id === definitionRecord.id);
  assert(archivedMarker, 'backup captures the reversible archive state');
  db.prepare('DELETE FROM production_section_archives WHERE section_id=?').run(archivedMarker.section_id);
  assert((await call('/api/records', { cookie: admin })).data.records.some(row => row.id === archivedMarker.section_id),
    'the fixture simulates a missing archive marker before restore');
  const archivePreview = await callRaw('/api/backup/restore/preview', { cookie: admin, body: JSON.stringify(backup) });
  assert.equal(archivePreview.response.status, 200, archivePreview.text);
  assert.equal(archivePreview.data.inserted.sectionArchives, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM production_section_archives WHERE section_id=?').get(archivedMarker.section_id).n, 0,
    'archive-state restore preview makes no changes');
  const archiveRestore = await callRaw('/api/backup/restore', { cookie: admin, body: JSON.stringify(backup) });
  assert.equal(archiveRestore.response.status, 200, archiveRestore.text);
  assert.equal(archiveRestore.data.inserted.sectionArchives, 1);
  assert.deepEqual(db.prepare('SELECT * FROM production_section_archives WHERE section_id=?').get(archivedMarker.section_id), archivedMarker);
  assert.equal((await call('/api/records', { cookie: admin })).data.records.some(row => row.id === archivedMarker.section_id), false,
    'restored archive markers keep those sections out of active OEE');

  const lostDowntime = backup.data.downtimeEvents[0];
  assert(lostDowntime, 'fixture contains a downtime detail to restore');
  db.prepare('DELETE FROM downtime_events WHERE id=?').run(lostDowntime.id);
  const beforeDryRunRestore = db.prepare('SELECT COUNT(*) AS n FROM downtime_events').get().n;
  const additivePreview = await callRaw('/api/backup/restore/preview', { cookie: admin, body: JSON.stringify(backup) });
  assert.equal(additivePreview.response.status, 200, additivePreview.text);
  assert.equal(additivePreview.data.inserted.downtimeEvents, 1);
  assert.equal(additivePreview.data.totalInserted, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM downtime_events').get().n, beforeDryRunRestore, 'preview rolls back trial inserts');
  const appliedRestore = await callRaw('/api/backup/restore', { cookie: admin, body: JSON.stringify(backup) });
  assert.equal(appliedRestore.response.status, 200, appliedRestore.text);
  assert.equal(appliedRestore.data.mode, 'restore');
  assert.equal(appliedRestore.data.inserted.downtimeEvents, 1);
  assert.equal(appliedRestore.data.totalInserted, 1);
  assert.deepEqual(db.prepare('SELECT * FROM downtime_events WHERE id=?').get(lostDowntime.id), lostDowntime);
  assert.equal(backupAuditCount(), 2, 'archive-state recovery and the additive record restore are both audited');
  const duplicateRestore = await callRaw('/api/backup/restore', { cookie: admin, body: JSON.stringify(backup) });
  assert.equal(duplicateRestore.response.status, 200, duplicateRestore.text);
  assert.equal(duplicateRestore.data.totalInserted, 0, 'repeat restore does not duplicate identical rows');
  assert(duplicateRestore.data.totalDuplicates > 0);

  const anotherLostDowntime = backup.data.downtimeEvents.find(row => row.id !== lostDowntime.id);
  const conflictingAudit = backup.data.auditLogs[0];
  assert(anotherLostDowntime && conflictingAudit, 'fixture contains records to test atomic conflict handling');
  db.prepare('DELETE FROM downtime_events WHERE id=?').run(anotherLostDowntime.id);
  db.prepare('UPDATE audit_logs SET action=? WHERE id=?').run('backup-test-conflict', conflictingAudit.id);
  const atomicConflict = await callRaw('/api/backup/restore', { cookie: admin, body: JSON.stringify(backup) });
  assert.equal(atomicConflict.response.status, 409);
  assert.match(atomicConflict.data.error, /içeriği farklı/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM downtime_events WHERE id=?').get(anotherLostDowntime.id).n, 0,
    'a conflict near the end rolls back earlier inserts in the same restore');
  assert.equal(db.prepare('SELECT action FROM audit_logs WHERE id=?').get(conflictingAudit.id).action, 'backup-test-conflict',
    'restore never overwrites an existing record');

  const auditApi = await call('/api/audit', { cookie: admin });
  assert.equal(auditApi.response.status, 200, auditApi.text);
  assert(auditApi.data.audit.length <= 200, 'audit API returns a bounded recent page');
  const audit = db.prepare('SELECT entity_type AS entityType,action FROM audit_logs').all();
  assert(audit.some(row => row.action === 'create' && row.entityType === 'machine_product_rate'));
  assert(audit.some(row => row.action === 'create' && row.entityType === 'machine'));
  assert(audit.some(row => row.action === 'update' && row.entityType === 'product'), JSON.stringify(audit.filter(row => row.entityType.includes('product'))));
  assert(audit.some(row => row.action === 'update' && row.entityType === 'shift'));
  assert(audit.some(row => row.action === 'deactivate' && row.entityType === 'downtime_reason'));
  assert(audit.some(row => row.action === 'reactivate' && row.entityType === 'machine'));
  assert(audit.some(row => row.action === 'create' && row.entityType === 'production_section'));
  assert(audit.some(row => row.action === 'update' && row.entityType === 'production_section'));
  assert(audit.some(row => row.action === 'approve' && row.entityType === 'production_section'));
  assert(audit.some(row => row.action === 'import' && row.entityType === 'production_section'), 'CSV-imported production sections are audited');
  assert(audit.some(row => row.action === 'import' && row.entityType === 'machine'), 'CSV-created definitions are audited');
  assert(audit.some(row => row.action === 'import' && row.entityType === 'product'), 'CSV-created product definitions are audited');
  assert(audit.some(row => row.action === 'accept' && row.entityType === 'user_invitation'));
  assert(audit.some(row => row.action === 'revoke' && row.entityType === 'user_invitation'));

  assert.equal((await call('/api/me', { cookie: viewer })).response.status, 200, 'viewer has an active session before password reset');
  const expiredViewerRequest = await call('/api/password-reset/request', { method: 'POST', body: { email: 'rapor@demo.local' } });
  assert.equal(expiredViewerRequest.response.status, 202, expiredViewerRequest.text);
  const expiredViewerToken = new URL(expiredViewerRequest.data.resetUrl).searchParams.get('reset');
  db.prepare(`UPDATE password_reset_tokens SET expires_at='2000-01-01T00:00:00.000Z' WHERE user_id='user-viewer' AND used_at IS NULL`).run();
  assert.equal((await call(`/api/password-reset/validate?token=${encodeURIComponent(expiredViewerToken)}`)).response.status, 400,
    'expired password reset tokens cannot be validated');
  const viewerResetRequest = await call('/api/password-reset/request', { method: 'POST', body: { email: 'rapor@demo.local' } });
  assert.equal(viewerResetRequest.response.status, 202, viewerResetRequest.text);
  assert.equal(viewerResetRequest.data.delivery, 'preview');
  const viewerResetToken = new URL(viewerResetRequest.data.resetUrl).searchParams.get('reset');
  assert.equal((await call(`/api/password-reset/validate?token=${encodeURIComponent(viewerResetToken)}`)).response.status, 200);
  assert.equal((await call(`/api/password-reset/validate?token=${encodeURIComponent(expiredViewerToken)}`)).response.status, 400,
    'requesting a replacement invalidates the previous link');
  const newViewerPassword = 'new-viewer-password-2026';
  const confirmReset = await call('/api/password-reset/confirm', { method: 'POST', body: { token: viewerResetToken, password: newViewerPassword } });
  assert.equal(confirmReset.response.status, 200, confirmReset.text);
  assert.equal((await call(`/api/password-reset/validate?token=${encodeURIComponent(viewerResetToken)}`)).response.status, 400,
    'reset token is single use');
  assert.equal((await call('/api/me', { cookie: viewer })).response.status, 401, 'password reset revokes existing sessions');
  assert.equal((await call('/api/login', { method: 'POST', body: { email: 'rapor@demo.local', password: 'demo123' } })).response.status, 401,
    'old password is invalid after reset');
  assert.equal((await call('/api/login', { method: 'POST', body: { email: 'rapor@demo.local', password: newViewerPassword } })).response.status, 200,
    'new password works after reset');
  assert(db.prepare(`SELECT 1 FROM audit_logs WHERE actor_user_id='user-viewer' AND entity_type='user_password' AND action='reset'`).get(),
    'password reset is included in audit history');

  assert.equal((await call('/api/mfa/status')).response.status, 401, 'MFA status is protected by authentication');
  const initialMfaStatus = await call('/api/mfa/status', { cookie: admin });
  assert.equal(initialMfaStatus.response.status, 200);
  assert.equal(initialMfaStatus.data.enabled, false);
  const mfaSetup = await call('/api/mfa/setup', { cookie: admin, method: 'POST', body: { password: 'demo123' } });
  assert.equal(mfaSetup.response.status, 200, mfaSetup.text);
  assert.match(mfaSetup.data.secret, /^[A-Z2-7]+$/);
  assert.match(mfaSetup.data.otpauthUrl, /^otpauth:\/\/totp\//);
  const encryptedPendingSecret = db.prepare("SELECT secret_ciphertext FROM user_mfa_setup WHERE user_id='user-admin'").get().secret_ciphertext;
  assert.notEqual(encryptedPendingSecret, mfaSetup.data.secret, 'pending TOTP secret is encrypted at rest');
  const legacyPendingSecret = encryptLegacyMfaSecret(mfaSetup.data.secret);
  db.prepare(`UPDATE user_mfa_setup SET secret_ciphertext=?,secret_iv=?,secret_tag=? WHERE user_id='user-admin'`)
    .run(legacyPendingSecret.secret_ciphertext, legacyPendingSecret.secret_iv, legacyPendingSecret.secret_tag);
  const enableCode = totpForTest(mfaSetup.data.secret);
  const enabledMfa = await call('/api/mfa/enable', { cookie: admin, method: 'POST', body: { code: enableCode } });
  assert.equal(enabledMfa.response.status, 200, enabledMfa.text);
  assert.equal(enabledMfa.data.recoveryCodes.length, 10);
  const enabledCiphertext = db.prepare("SELECT secret_ciphertext,secret_iv,secret_tag FROM user_mfa WHERE user_id='user-admin'").get();
  assert.notEqual(enabledCiphertext.secret_ciphertext, mfaSetup.data.secret);
  assert.equal(decryptUserBoundMfaSecret(enabledCiphertext, 'user-admin'), mfaSetup.data.secret,
    'enabling MFA migrates a legacy setup secret to user-bound AES-GCM');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user_mfa_recovery_codes WHERE user_id='user-admin' AND used_at IS NULL").get().n, 10);

  const firstMfaLogin = await call('/api/login', { method: 'POST', body: { email: 'admin@demo.local', password: 'demo123' } });
  assert.equal(firstMfaLogin.response.status, 202);
  assert.equal(firstMfaLogin.data.mfaRequired, true);
  assert.equal(firstMfaLogin.data.user, undefined, 'password alone does not establish an MFA-protected session');
  const replayedTotp = await call('/api/mfa/login', { method: 'POST', body: {
    challengeToken: firstMfaLogin.data.challengeToken, code: enableCode,
  } });
  assert.equal(replayedTotp.response.status, 401, 'a TOTP already used during setup cannot be replayed');
  const legacyActiveSecret = encryptLegacyMfaSecret(mfaSetup.data.secret);
  db.prepare(`UPDATE user_mfa SET secret_ciphertext=?,secret_iv=?,secret_tag=? WHERE user_id='user-admin'`)
    .run(legacyActiveSecret.secret_ciphertext, legacyActiveSecret.secret_iv, legacyActiveSecret.secret_tag);
  const recoveryLogin = await call('/api/login', { method: 'POST', body: { email: 'admin@demo.local', password: 'demo123' } });
  const recoveryMfaResult = await call('/api/mfa/login', { method: 'POST', body: {
    challengeToken: recoveryLogin.data.challengeToken, code: enabledMfa.data.recoveryCodes[0],
  } });
  assert.equal(recoveryMfaResult.response.status, 200, recoveryMfaResult.text);
  assert.equal(recoveryMfaResult.data.user.userId, 'user-admin');
  const reboundCiphertext = db.prepare("SELECT secret_ciphertext,secret_iv,secret_tag FROM user_mfa WHERE user_id='user-admin'").get();
  assert.notDeepEqual(reboundCiphertext, legacyActiveSecret, 'successful legacy MFA login rewraps stored ciphertext');
  assert.equal(decryptUserBoundMfaSecret(reboundCiphertext, 'user-admin'), mfaSetup.data.secret);
  assert.throws(() => decryptUserBoundMfaSecret(reboundCiphertext, 'user-supervisor'),
    'rewrapped MFA secret cannot be moved to another user');
  const reusedRecoveryLogin = await call('/api/login', { method: 'POST', body: { email: 'admin@demo.local', password: 'demo123' } });
  const reusedRecoveryCode = await call('/api/mfa/login', { method: 'POST', body: {
    challengeToken: reusedRecoveryLogin.data.challengeToken, code: enabledMfa.data.recoveryCodes[0],
  } });
  assert.equal(reusedRecoveryCode.response.status, 401, 'recovery codes are single-use');
  assert.equal((await call('/api/mfa/status', { cookie: admin })).data.remainingRecoveryCodes, 9);

  // A foreign tenant with live history and this firm's second site prove the destructive action stays site- and tenant-scoped.
  db.prepare('INSERT INTO machines(id,site_id,code,name) VALUES(?,?,?,?)').run('machine-foreign-cleanup-test', 'site-foreign', 'F-01', 'Diğer Firma Makinesi');
  db.prepare('INSERT INTO shifts(id,site_id,name,planned_minutes) VALUES(?,?,?,?)').run('shift-foreign-cleanup-test', 'site-foreign', 'Diğer Firma Vardiyası', 450);
  db.prepare('INSERT INTO products(id,organization_id,code,name,default_ideal_cycle_sec) VALUES(?,?,?,?,?)')
    .run('product-foreign-cleanup-test', 'org-foreign', 'F-P-01', 'Diğer Firma Ürünü', 20);
  db.prepare('INSERT INTO downtime_reasons(id,site_id,name) VALUES(?,?,?)')
    .run('reason-foreign-cleanup-test', 'site-foreign', 'Diğer Firma Duruşu');
  db.prepare(`INSERT INTO shift_runs(id,organization_id,site_id,machine_id,shift_id,work_date,capacity_minutes_snapshot,
    allocated_minutes,status,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run('run-foreign-cleanup-test', 'org-foreign', 'site-foreign', 'machine-foreign-cleanup-test', 'shift-foreign-cleanup-test',
      '2026-11-24', 450, 60, 'open', 'user-foreign');
  db.prepare(`INSERT INTO production_sections(id,shift_run_id,product_id,planned_minutes,total_units,scrap_units,
    ideal_cycle_sec_snapshot,note,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run('section-foreign-cleanup-test', 'run-foreign-cleanup-test', 'product-foreign-cleanup-test', 60, 100, 1, 20,
      'Korunmalı yabancı kayıt', 'user-foreign', 'user-foreign');
  db.prepare('INSERT INTO downtime_events(id,production_section_id,reason_id,minutes,note) VALUES(?,?,?,?,?)')
    .run('down-foreign-cleanup-test', 'section-foreign-cleanup-test', 'reason-foreign-cleanup-test', 5, 'Korunmalı yabancı duruş');

  assert.equal((await call('/api/production-history-cleanup/status')).response.status, 401, 'cleanup status requires authentication');
  assert.equal((await call('/api/production-history-cleanup/status', { cookie: supervisor })).response.status, 403,
    'only admins can inspect destructive cleanup controls');
  const cleanupStatusBefore = await call('/api/production-history-cleanup/status', { cookie: admin });
  assert.equal(cleanupStatusBefore.response.status, 200, cleanupStatusBefore.text);
  assert.equal(cleanupStatusBefore.data.scope.siteId, 'site-demo');
  assert.equal(cleanupStatusBefore.data.eligible, true);
  assert.ok(cleanupStatusBefore.data.counts.shiftRunCount > 0);
  assert.ok(cleanupStatusBefore.data.counts.productionSectionCount > 0);
  assert.equal((await call('/api/production-history-cleanup/backup', { cookie: supervisor, method: 'POST', body: {} })).response.status, 403,
    'non-admins cannot create cleanup backups');
  assert.equal((await call('/api/production-history-cleanup', { cookie: admin, method: 'DELETE', body: {
    authorizationToken: 'x'.repeat(43), confirmation: 'DELETE_SITE_PRODUCTION_HISTORY',
  } })).response.status, 409, 'deletion is blocked without a fresh verified backup and authorization');

  const otherSiteHistoryBeforeCleanup = {
    runs: db.prepare('SELECT COUNT(*) AS n FROM shift_runs WHERE organization_id=? AND site_id=?').get('org-demo', newSite.id).n,
    sections: db.prepare(`SELECT COUNT(*) AS n FROM production_sections ps JOIN shift_runs sr ON sr.id=ps.shift_run_id
      WHERE sr.organization_id=? AND sr.site_id=?`).get('org-demo', newSite.id).n,
    downtime: db.prepare(`SELECT COUNT(*) AS n FROM downtime_events de JOIN production_sections ps ON ps.id=de.production_section_id
      JOIN shift_runs sr ON sr.id=ps.shift_run_id WHERE sr.organization_id=? AND sr.site_id=?`).get('org-demo', newSite.id).n,
  };
  assert.ok(otherSiteHistoryBeforeCleanup.runs > 0, 'the other same-tenant site has real production history');
  const definitionsBeforeCleanup = {
    machines: db.prepare('SELECT COUNT(*) AS n FROM machines WHERE site_id=?').get('site-demo').n,
    products: db.prepare('SELECT COUNT(*) AS n FROM products WHERE organization_id=?').get('org-demo').n,
    shifts: db.prepare('SELECT COUNT(*) AS n FROM shifts WHERE site_id=?').get('site-demo').n,
    reasons: db.prepare('SELECT COUNT(*) AS n FROM downtime_reasons WHERE site_id=?').get('site-demo').n,
    users: db.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM role_assignments WHERE organization_id=?`).get('org-demo').n,
    roleAssignments: db.prepare('SELECT COUNT(*) AS n FROM role_assignments WHERE organization_id=?').get('org-demo').n,
    mfa: db.prepare("SELECT COUNT(*) AS n FROM user_mfa WHERE user_id='user-admin'").get().n,
  };
  const foreignHistoryBeforeCleanup = {
    runs: db.prepare("SELECT COUNT(*) AS n FROM shift_runs WHERE organization_id='org-foreign' AND site_id='site-foreign'").get().n,
    sections: db.prepare(`SELECT COUNT(*) AS n FROM production_sections ps JOIN shift_runs sr ON sr.id=ps.shift_run_id
      WHERE sr.organization_id='org-foreign' AND sr.site_id='site-foreign'`).get().n,
    downtime: db.prepare(`SELECT COUNT(*) AS n FROM downtime_events de JOIN production_sections ps ON ps.id=de.production_section_id
      JOIN shift_runs sr ON sr.id=ps.shift_run_id WHERE sr.organization_id='org-foreign' AND sr.site_id='site-foreign'`).get().n,
  };
  const siteAuditCountBeforeCleanup = db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE organization_id='org-demo' AND site_id='site-demo'").get().n;

  const cleanupBackupResult = await call('/api/production-history-cleanup/backup', { cookie: admin, method: 'POST', body: {} });
  assert.equal(cleanupBackupResult.response.status, 200, cleanupBackupResult.text);
  const cleanupBackup = cleanupBackupResult.data.backup;
  const cleanupBackupTicket = cleanupBackupResult.data.backupTicket;
  assert.equal(cleanupBackup.organization.id, 'org-demo');
  assert.equal(cleanupBackup.format, 'fabrika-lite-organization-backup');
  assert.match(cleanupBackupTicket, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal(cleanupBackupResult.data.counts.shiftRunCount, cleanupStatusBefore.data.counts.shiftRunCount);
  assert.equal(cleanupBackupResult.response.headers.get('cache-control'), 'no-store');

  await call('/api/select-site', { cookie: admin, method: 'POST', body: { siteId: newSite.id } });
  const crossSiteCleanupBackup = await callRaw('/api/production-history-cleanup/verify-backup', { cookie: admin,
    body: JSON.stringify(cleanupBackup), headers: { 'x-production-cleanup-backup-ticket': cleanupBackupTicket } });
  assert.equal(crossSiteCleanupBackup.response.status, 409, 'a cleanup ticket cannot be used from a different site');
  await call('/api/select-site', { cookie: admin, method: 'POST', body: { siteId: 'site-demo' } });

  const tamperedCleanupBackup = { ...cleanupBackup, organization: { ...cleanupBackup.organization, name: 'Altered company' } };
  const { checksum: _ignoredCleanupChecksum, ...tamperedCleanupPayload } = tamperedCleanupBackup;
  tamperedCleanupBackup.checksum = crypto.createHash('sha256').update(JSON.stringify(tamperedCleanupPayload)).digest('hex');
  const rejectedCleanupBackup = await callRaw('/api/production-history-cleanup/verify-backup', { cookie: admin,
    body: JSON.stringify(tamperedCleanupBackup), headers: { 'x-production-cleanup-backup-ticket': cleanupBackupTicket } });
  assert.equal(rejectedCleanupBackup.response.status, 409, 'a freshly recomputed checksum cannot replace the server-issued snapshot');
  const verifiedCleanupBackup = await callRaw('/api/production-history-cleanup/verify-backup', { cookie: admin,
    body: JSON.stringify(cleanupBackup), headers: { 'x-production-cleanup-backup-ticket': cleanupBackupTicket } });
  assert.equal(verifiedCleanupBackup.response.status, 200, verifiedCleanupBackup.text);
  assert.equal(verifiedCleanupBackup.data.restorePreview.totalInserted, 0, 'backup verification runs the existing no-write restore rehearsal');
  assert.equal(verifiedCleanupBackup.data.siteCounts.shiftRunCount, cleanupStatusBefore.data.counts.shiftRunCount);

  const cleanupVerificationToken = verifiedCleanupBackup.data.verificationToken;
  const badCleanupPassword = await call('/api/production-history-cleanup/authorize', { cookie: admin, method: 'POST', body: {
    verificationToken: cleanupVerificationToken, password: 'wrong-password', code: 'not-a-valid-code',
  } });
  assert.equal(badCleanupPassword.response.status, 401, 'current admin password is required');
  const missingCleanupMfa = await call('/api/production-history-cleanup/authorize', { cookie: admin, method: 'POST', body: {
    verificationToken: cleanupVerificationToken, password: 'demo123',
  } });
  assert.equal(missingCleanupMfa.response.status, 401, 'enabled MFA must be freshly verified');
  const badCleanupMfa = await call('/api/production-history-cleanup/authorize', { cookie: admin, method: 'POST', body: {
    verificationToken: cleanupVerificationToken, password: 'demo123', code: 'not-a-valid-code',
  } });
  assert.equal(badCleanupMfa.response.status, 401, 'invalid MFA cannot authorize destructive cleanup');
  const freshCleanupAuthorization = await call('/api/production-history-cleanup/authorize', { cookie: admin, method: 'POST', body: {
    verificationToken: cleanupVerificationToken, password: 'demo123', code: enabledMfa.data.recoveryCodes[1],
  } });
  assert.equal(freshCleanupAuthorization.response.status, 200, freshCleanupAuthorization.text);
  const cleanupAuthorizationToken = freshCleanupAuthorization.data.authorizationToken;
  assert.match(cleanupAuthorizationToken, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal((await call('/api/production-history-cleanup/authorize', { cookie: admin, method: 'POST', body: {
    verificationToken: cleanupVerificationToken, password: 'demo123', code: enabledMfa.data.recoveryCodes[2],
  } })).response.status, 409, 'the backup-verification token is single-use');

  await call('/api/select-site', { cookie: admin, method: 'POST', body: { siteId: newSite.id } });
  const crossSiteCleanupExecute = await call('/api/production-history-cleanup', { cookie: admin, method: 'DELETE', body: {
    authorizationToken: cleanupAuthorizationToken, confirmation: 'DELETE_SITE_PRODUCTION_HISTORY',
  } });
  assert.equal(crossSiteCleanupExecute.response.status, 409, 'fresh authorization is bound to the selected site');
  await call('/api/select-site', { cookie: admin, method: 'POST', body: { siteId: 'site-demo' } });
  const incompleteCleanupConfirmation = await call('/api/production-history-cleanup', { cookie: admin, method: 'DELETE', body: {
    authorizationToken: cleanupAuthorizationToken, confirmation: 'delete it',
  } });
  assert.equal(incompleteCleanupConfirmation.response.status, 400, 'the exact destructive confirmation phrase is mandatory');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shift_runs WHERE organization_id='org-demo' AND site_id='site-demo'").get().n,
    cleanupStatusBefore.data.counts.shiftRunCount, 'failed confirmations leave all production data untouched');

  const cleanupResult = await call('/api/production-history-cleanup', { cookie: admin, method: 'DELETE', body: {
    authorizationToken: cleanupAuthorizationToken, confirmation: 'DELETE_SITE_PRODUCTION_HISTORY',
  } });
  assert.equal(cleanupResult.response.status, 200, cleanupResult.text);
  assert.deepEqual(cleanupResult.data.removed, cleanupStatusBefore.data.counts);
  assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM shift_runs WHERE organization_id='org-demo' AND site_id='site-demo'").get(), { n: 0 });
  assert.deepEqual(db.prepare(`SELECT COUNT(*) AS n FROM production_sections ps JOIN shift_runs sr ON sr.id=ps.shift_run_id
    WHERE sr.organization_id='org-demo' AND sr.site_id='site-demo'`).get(), { n: 0 });
  assert.deepEqual(db.prepare(`SELECT COUNT(*) AS n FROM downtime_events de JOIN production_sections ps ON ps.id=de.production_section_id
    JOIN shift_runs sr ON sr.id=ps.shift_run_id WHERE sr.organization_id='org-demo' AND sr.site_id='site-demo'`).get(), { n: 0 });
  assert.deepEqual({
    machines: db.prepare('SELECT COUNT(*) AS n FROM machines WHERE site_id=?').get('site-demo').n,
    products: db.prepare('SELECT COUNT(*) AS n FROM products WHERE organization_id=?').get('org-demo').n,
    shifts: db.prepare('SELECT COUNT(*) AS n FROM shifts WHERE site_id=?').get('site-demo').n,
    reasons: db.prepare('SELECT COUNT(*) AS n FROM downtime_reasons WHERE site_id=?').get('site-demo').n,
    users: db.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM role_assignments WHERE organization_id=?`).get('org-demo').n,
    roleAssignments: db.prepare('SELECT COUNT(*) AS n FROM role_assignments WHERE organization_id=?').get('org-demo').n,
    mfa: db.prepare("SELECT COUNT(*) AS n FROM user_mfa WHERE user_id='user-admin'").get().n,
  }, definitionsBeforeCleanup, 'definitions, identities, assignments, and MFA survive the site history purge');
  assert.deepEqual({
    runs: db.prepare('SELECT COUNT(*) AS n FROM shift_runs WHERE organization_id=? AND site_id=?').get('org-demo', newSite.id).n,
    sections: db.prepare(`SELECT COUNT(*) AS n FROM production_sections ps JOIN shift_runs sr ON sr.id=ps.shift_run_id
      WHERE sr.organization_id=? AND sr.site_id=?`).get('org-demo', newSite.id).n,
    downtime: db.prepare(`SELECT COUNT(*) AS n FROM downtime_events de JOIN production_sections ps ON ps.id=de.production_section_id
      JOIN shift_runs sr ON sr.id=ps.shift_run_id WHERE sr.organization_id=? AND sr.site_id=?`).get('org-demo', newSite.id).n,
  }, otherSiteHistoryBeforeCleanup, 'other sites in the same tenant are untouched');
  assert.deepEqual({
    runs: db.prepare("SELECT COUNT(*) AS n FROM shift_runs WHERE organization_id='org-foreign' AND site_id='site-foreign'").get().n,
    sections: db.prepare(`SELECT COUNT(*) AS n FROM production_sections ps JOIN shift_runs sr ON sr.id=ps.shift_run_id
      WHERE sr.organization_id='org-foreign' AND sr.site_id='site-foreign'`).get().n,
    downtime: db.prepare(`SELECT COUNT(*) AS n FROM downtime_events de JOIN production_sections ps ON ps.id=de.production_section_id
      JOIN shift_runs sr ON sr.id=ps.shift_run_id WHERE sr.organization_id='org-foreign' AND sr.site_id='site-foreign'`).get().n,
  }, foreignHistoryBeforeCleanup, 'another tenant remains untouched');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE organization_id='org-demo' AND site_id='site-demo'").get().n,
    siteAuditCountBeforeCleanup + 1, 'existing audit history remains and the purge adds a durable audit event');
  const cleanupAudit = db.prepare(`SELECT before_json AS beforeJson,after_json AS afterJson FROM audit_logs
    WHERE organization_id='org-demo' AND site_id='site-demo' AND entity_type='site_production_history'
      AND entity_id='site-demo' AND action='purge'`).get();
  assert.ok(cleanupAudit);
  assert.equal(JSON.parse(cleanupAudit.afterJson).backupId, cleanupBackup.backupId);
  assert.equal(JSON.parse(cleanupAudit.afterJson).backupChecksum, cleanupBackup.checksum);
  assert.equal(JSON.parse(cleanupAudit.beforeJson).shiftRunCount, cleanupStatusBefore.data.counts.shiftRunCount);
  assert.equal((await call('/api/production-history-cleanup/status', { cookie: admin })).data.eligible, false);
  assert.equal((await call('/api/production-history-cleanup/backup', { cookie: admin, method: 'POST', body: {} })).response.status, 409,
    'empty sites cannot create a pointless cleanup backup');

  const futureTotp = totpForTest(mfaSetup.data.secret, Math.floor(Date.now() / 30_000) + 1);
  const disableMfa = await call('/api/mfa/disable', { cookie: admin, method: 'POST', body: { password: 'demo123', code: futureTotp } });
  assert.equal(disableMfa.response.status, 200, disableMfa.text);
  assert.equal((await call('/api/mfa/status', { cookie: admin })).data.enabled, false);
  assert(db.prepare(`SELECT 1 FROM audit_logs WHERE actor_user_id='user-admin' AND entity_type='user_mfa' AND action='enable'`).get());
  assert(db.prepare(`SELECT 1 FROM audit_logs WHERE actor_user_id='user-admin' AND entity_type='user_mfa' AND action='disable'`).get());

  const html = await fetch(base);
  assert.equal(html.status, 200);
  assert.match(await html.text(), /Fabrika Lite/);
});

test('registration bot protection: honeypot creates nothing and an hourly pending cap returns 429', async () => {
  async function register(body) {
    db.prepare('DELETE FROM auth_rate_limits').run();
    const response = await fetch(`${base}/api/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }
  const payload = (email, extra = {}) => ({
    organizationName: 'Bot Koruma A.Ş.', siteName: 'Deneme Tesisi', adminName: 'Deneme Yönetici',
    email, password: 'bot-protection-password', timezone: 'Europe/Istanbul', industryTemplate: 'general',
    machineCode: 'BOT-01', machineName: 'Bot Makinesi', lineName: '', productCode: 'BOT-P1',
    productName: 'Bot Ürünü', unit: 'adet', idealCycleSec: 5, ...extra,
  });
  const orgCount = () => db.prepare('SELECT COUNT(*) AS c FROM organizations').get().c;

  const before = orgCount();
  const trapped = await register(payload('honeypot.bot@example.test', { website: 'http://spam.example' }));
  assert.equal(trapped.status, 202);
  assert.equal(trapped.data.verificationUrl, undefined);
  assert.equal(orgCount(), before);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM users WHERE email=?').get('honeypot.bot@example.test').c, 0);

  const previousLimit = process.env.REGISTRATION_HOURLY_LIMIT;
  try {
    const pending = db.prepare(`SELECT COUNT(*) AS c FROM organizations
      WHERE status='pending' AND created_at >= datetime('now','-1 hour')`).get().c;
    process.env.REGISTRATION_HOURLY_LIMIT = String(pending + 1);
    const allowed = await register(payload('cap.first@example.test'));
    assert.equal(allowed.status, 202, JSON.stringify(allowed.data));
    const blocked = await register(payload('cap.second@example.test'));
    assert.equal(blocked.status, 429);
    assert.match(blocked.data.error, /çok fazla yeni kayıt/);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM users WHERE email=?').get('cap.second@example.test').c, 0);
  } finally {
    if (previousLimit === undefined) delete process.env.REGISTRATION_HOURLY_LIMIT;
    else process.env.REGISTRATION_HOURLY_LIMIT = previousLimit;
  }
});
