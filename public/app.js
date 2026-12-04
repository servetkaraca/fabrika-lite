const root = document.getElementById('root');
let savedPreviewSessionToken = '';
try { savedPreviewSessionToken = sessionStorage.getItem('fabrika-preview-session') || ''; } catch (_) {}
const state = { me: null, refs: null, records: [], archivedRecords: [], users: [], organizationUsers: [], invitations: [], sites: [], definitions: { machines: [], products: [], shifts: [], reasons: [] }, demoData: { enabled: false, hasProductionData: false, batches: [] }, productionCleanupStatus: null, productionCleanupFlow: null, inviteUrl: '', currentInvitation: null, csvImport: null, backupRestore: null, mfaStatus: null, mfaSetup: null, mfaRecoveryCodes: [], previewSessionToken: savedPreviewSessionToken, entryDefaults: null, page: 'dashboard', period: '30', machineFilter: 'all', recordFilters: { view: 'active', query: '', from: '', to: '', machineId: '', productId: '', reviewStatus: '' }, busy: false };
function setPreviewSessionToken(token) {
  state.previewSessionToken = String(token || '');
  try {
    if (state.previewSessionToken) sessionStorage.setItem('fabrika-preview-session', state.previewSessionToken);
    else sessionStorage.removeItem('fabrika-preview-session');
  } catch (_) {}
}
const IDEAL_RUNTIME_TOLERANCE = 1.10;
const ROLE_LABEL = { admin: 'Yönetici', supervisor: 'Vardiya sorumlusu', operator: 'Operatör', viewer: 'Görüntüleyici' };
const NAV = [
  ['dashboard', '▦', 'Pano'],
  ['entry', '＋', 'Vardiya girişi'],
  ['records', '☷', 'Kayıtlar'],
  ['settings', '⚙', 'Ayarlar'],
];
let toastTimer;

const industryNames = { general: 'Genel üretim', mixed_discrete: 'Ayrık üretim (karma)', plastics: 'Plastik', packaging: 'Ambalaj', cnc_metal: 'CNC / metal işleme' };
function industryLabel(key) { return industryNames[key] || key || 'Genel üretim'; }
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function num(value, digits = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString('tr-TR', { maximumFractionDigits: digits, minimumFractionDigits: digits }) : '–';
}
function pct(value, digits = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? `${(n * 100).toLocaleString('tr-TR', { maximumFractionDigits: digits, minimumFractionDigits: digits })}%` : '–';
}
function todayLocal() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: state.me?.timezone || 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function formatDate(value) {
  if (!value) return '–';
  const [y, m, d] = String(value).slice(0, 10).split('-');
  return y && m && d ? `${d}.${m}.${y}` : value;
}
function toast(message, isError = false) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 3200);
}
async function api(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(state.previewSessionToken ? { 'X-Fabrika-Preview-Session': state.previewSessionToken, Authorization: `Bearer ${state.previewSessionToken}` } : {}), ...(options.headers || {}) },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) {
      setPreviewSessionToken('');
      const requestPath = new URL(url, location.href).pathname;
      const handledByAuthFlow = ['/api/login','/api/mfa/login','/api/me','/api/invitations/accept-existing'].includes(requestPath);
      if (!handledByAuthFlow) {
        state.me = null; state.refs = null; state.records = []; state.archivedRecords = []; renderLogin();
      }
    }
    throw new Error(payload.error || 'İstek tamamlanamadı.');
  }
  return payload;
}
function hasRole(minRole) {
  const levels = { viewer: 0, operator: 1, supervisor: 2, admin: 3 };
  return (levels[state.me?.role] ?? -1) >= levels[minRole];
}
function resolveIdeal(machineId, productId) {
  const custom = state.refs?.rates?.find(x => x.machineId === machineId && x.productId === productId);
  if (Number(custom?.idealCycleSec) > 0) return { seconds: Number(custom.idealCycleSec), source: 'makineye özel' };
  const product = state.refs?.products?.find(x => x.id === productId);
  if (Number(product?.defaultIdealCycleSec) > 0) return { seconds: Number(product.defaultIdealCycleSec), source: 'ürün varsayılanı' };
  return { seconds: NaN, source: 'tanımlanmadı' };
}
function calc(records) {
  let planned = 0, down = 0, total = 0, scrap = 0, good = 0, idealTotal = 0, idealGood = 0;
  for (const record of records) {
    const p = Number(record.plannedMinutes) || 0;
    const d = (record.downtime || []).reduce((sum, x) => sum + (Number(x.minutes) || 0), 0);
    const t = Number(record.totalUnits) || 0;
    const s = Number(record.scrapUnits) || 0;
    const ideal = Number(record.idealCycleSecSnapshot);
    planned += p; down += d; total += t; scrap += s; good += t - s;
    if (Number.isFinite(ideal) && ideal > 0) {
      idealTotal += t * ideal / 60;
      idealGood += (t - s) * ideal / 60;
    }
  }
  const run = planned - down;
  const availability = planned > 0 ? run / planned : NaN;
  const performance = run > 0 ? idealTotal / run : NaN;
  const quality = idealTotal > 0 ? idealGood / idealTotal : NaN;
  const oee = planned > 0 ? idealGood / planned : NaN;
  return { n: records.length, planned, down, run, total, scrap, good, idealTotal, idealGood, availability, performance, quality, oee, scrapRate: total > 0 ? scrap / total : NaN };
}
function currentOeeTarget() {
  const value = Number(state.me?.oeeTarget);
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : 0.75;
}
function status(value, target = currentOeeTarget()) {
  const ratio = Number(value);
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1.000001) return 'neutral';
  if (ratio >= target) return 'good';
  if (ratio >= target - 0.10) return 'warn';
  return 'bad';
}
function filterPeriod(records, period) {
  if (period === 'all') return records;
  const end = todayLocal();
  const start = new Date(`${end}T12:00:00`);
  if (period === 'today') start.setDate(start.getDate());
  else if (period === '7') start.setDate(start.getDate() - 6);
  else if (period === '30') start.setDate(start.getDate() - 29);
  else if (period === 'month') start.setDate(1);
  const from = new Intl.DateTimeFormat('sv-SE', { timeZone: state.me?.timezone || 'Europe/Istanbul' }).format(start);
  return records.filter(x => x.workDate >= from && x.workDate <= end);
}
async function loadData() {
  const isAdmin = state.me?.role === 'admin';
  const userRequest = isAdmin ? api('/api/users') : Promise.resolve({ users: [], organizationUsers: [], invitations: [] });
  const siteRequest = isAdmin ? api('/api/sites') : Promise.resolve({ sites: [] });
  const definitionRequest = isAdmin ? api('/api/definitions') : Promise.resolve({ definitions: { machines: [], products: [], shifts: [], reasons: [] } });
  const demoDataRequest = isAdmin ? api('/api/demo-data') : Promise.resolve({ enabled: false, hasProductionData: false, batches: [] });
  const archivedRecordsRequest = isAdmin ? api('/api/records/archived') : Promise.resolve({ records: [] });
  const productionCleanupRequest = isAdmin ? api('/api/production-history-cleanup/status') : Promise.resolve(null);
  const [refs, rows, archivedRows, users, sites, definitions, mfaStatus, demoData, productionCleanupStatus] = await Promise.all([
    api('/api/reference-data'), api('/api/records'), archivedRecordsRequest, userRequest, siteRequest, definitionRequest,
    api('/api/mfa/status'), demoDataRequest, productionCleanupRequest,
  ]);
  state.refs = refs;
  state.records = rows.records || [];
  state.archivedRecords = archivedRows.records || [];
  state.users = users.users || [];
  state.organizationUsers = users.organizationUsers || [];
  state.invitations = users.invitations || [];
  state.sites = sites.sites || [];
  state.definitions = definitions.definitions || { machines: [], products: [], shifts: [], reasons: [] };
  state.mfaStatus = mfaStatus;
  state.demoData = demoData || { enabled: false, hasProductionData: false, batches: [] };
  state.productionCleanupStatus = productionCleanupStatus || null;
}

function renderLogin(message = '') {
  state.me = null;
  state.archivedRecords = [];
  state.recordFilters = { view: 'active', query: '', from: '', to: '', machineId: '', productId: '', reviewStatus: '' };
  root.innerHTML = `
    <div class="auth-page">
      <section class="auth-brand">
        <div class="brand-row"><div class="brand-icon">F</div><div>Fabrika Lite<small>ÜRETİM TAKİBİ</small></div></div>
        <div class="hero-copy">
          <div class="eyebrow">Vardiya verisi, daha anlaşılır</div>
          <h1>Üretimi görün.<br>Kaybı bulun.</h1>
          <p>Ürün, makine ve vardiya bazında üretim verisini ortak bir panoda toplayın. OEE, duruşlar ve fireyi ekibinizle birlikte takip edin.</p>
          <div class="hero-points"><span>Çok kullanıcılı</span><span>Ürün bazında OEE</span><span>Telefon uyumlu</span></div>
        </div>
        <div class="auth-foot">Pilot prototip · Örnek firma verileri</div>
      </section>
      <section class="auth-panel"><form class="auth-card" id="loginForm">
        <h2>Hesabınıza giriş yapın</h2><p class="intro">Örnek tesise erişmek için demo hesaplarından birini seçin.</p>
        ${message ? `<div class="auth-error" id="loginError">${esc(message)}</div>` : ''}
        <div class="field"><label for="email">E-posta</label><input class="input" id="email" type="email" autocomplete="username" value="admin@demo.local" required></div>
        <div class="field"><label for="password">Parola</label><input class="input" id="password" type="password" autocomplete="current-password" value="demo123" required></div>
        <button class="btn btn-primary btn-wide" type="submit">Giriş yap <span aria-hidden="true">→</span></button>
        <div class="demo-logins"><b>DEMO ROLÜ SEÇ</b><div class="login-picks">
          <button class="login-pick" type="button" data-login="admin@demo.local">Yönetici</button>
          <button class="login-pick" type="button" data-login="vardiya@demo.local">Vardiya sorumlusu</button>
          <button class="login-pick" type="button" data-login="operator@demo.local">Operatör</button>
          <button class="login-pick" type="button" data-login="rapor@demo.local">Görüntüleyici</button>
        </div><div class="subtle" style="margin-top:9px">Demo parolası: <b>demo123</b></div></div>
        <div class="auth-switch">Parolanızı mı unuttunuz? <button id="forgotPassword" type="button">Sıfırlama bağlantısı isteyin</button></div>
        <div class="auth-switch">Yeni firma hesabı mı açıyorsunuz? <button id="showRegister" type="button">Firma kaydı oluştur</button></div>
      </form></section>
    </div>`;
  document.getElementById('loginForm').addEventListener('submit', async event => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button[type=submit]');
    button.disabled = true; button.textContent = 'Giriş yapılıyor…';
    try {
      const result = await api('/api/login', { method: 'POST', body: JSON.stringify({ email: document.getElementById('email').value, password: document.getElementById('password').value }) });
      if (result.mfaRequired) {
        setPreviewSessionToken('');
        return renderMfaLogin(result.challengeToken);
      }
      setPreviewSessionToken(result.previewSessionToken);
      state.me = result.user;
      await loadData(); state.page = 'dashboard'; renderShell();
    } catch (err) { renderLogin(err.message); }
  });
  document.querySelectorAll('[data-login]').forEach(button => button.addEventListener('click', () => {
    document.getElementById('email').value = button.dataset.login;
    document.getElementById('password').value = 'demo123';
    document.getElementById('loginForm').requestSubmit();
  }));
  document.getElementById('showRegister')?.addEventListener('click', () => renderRegistration());
  document.getElementById('forgotPassword')?.addEventListener('click', () => renderPasswordResetRequest(document.getElementById('email').value));
}
function invitationSessionExpired(error) {
  return /oturum açmanız gerekiyor/i.test(String(error?.message || ''));
}
async function finishExistingInvitation(sessionResult, invitationToken) {
  if (Object.hasOwn(sessionResult, 'previewSessionToken')) setPreviewSessionToken(sessionResult.previewSessionToken);
  state.me = sessionResult.user;
  const accepted = await api('/api/invitations/accept-existing', { method: 'POST', body: JSON.stringify({ token: invitationToken }) });
  if (Object.hasOwn(accepted, 'previewSessionToken')) setPreviewSessionToken(accepted.previewSessionToken);
  state.me = accepted.user;
  state.currentInvitation = null;
  history.replaceState({}, '', location.pathname);
  await loadData(); state.page = 'dashboard'; renderShell();
  toast(accepted.alreadyMember ? 'Bu tesise erişiminiz zaten vardı; davet kapatıldı.' : 'Mevcut hesabınız davet edilen tesise güvenli biçimde bağlandı.');
}
function renderMfaLogin(challengeToken, message = '', invitationToken = null) {
  state.me = null;
  root.innerHTML = `<div class="auth-page"><section class="auth-brand"><div class="brand-row"><div class="brand-icon">F</div><div>Fabrika Lite<small>ÜRETİM TAKİBİ</small></div></div>
      <div class="hero-copy"><div class="eyebrow">İki aşamalı doğrulama</div><h1>Girişinizi<br>doğrulayın.</h1><p>Authenticator uygulamasındaki altı haneli kodu veya tek kullanımlık kurtarma kodlarından birini girin.</p></div><div class="auth-foot">Fabrika Lite · Hesap güvenliği</div></section>
    <section class="auth-panel"><form class="auth-card" id="mfaLoginForm"><h2>Doğrulama kodu</h2><p class="intro">Bu istek beş dakika içinde tamamlanmalıdır.</p>
      ${message ? `<div class="auth-error">${esc(message)}</div>` : ''}
      <div class="field"><label for="mfaLoginCode">Authenticator veya kurtarma kodu</label><input class="input" id="mfaLoginCode" autocomplete="one-time-code" inputmode="numeric" maxlength="40" required></div>
      <button class="btn btn-primary btn-wide" type="submit">Girişi tamamla →</button><div class="auth-switch"><button id="mfaBackToLogin" type="button">Giriş ekranına dön</button></div>
    </form></section></div>`;
  document.getElementById('mfaBackToLogin').addEventListener('click', () => renderLogin());
  document.getElementById('mfaLoginForm').addEventListener('submit', async event => {
    event.preventDefault();
    const code = document.getElementById('mfaLoginCode').value.trim();
    const submit = event.currentTarget.querySelector('button[type=submit]');
    submit.disabled = true; submit.textContent = 'Doğrulanıyor…';
    try {
      const result = await api('/api/mfa/login', { method: 'POST', body: JSON.stringify({ challengeToken, code }) });
      if (invitationToken) {
        try { await finishExistingInvitation(result, invitationToken); }
        catch (error) { renderInvitationPage(invitationToken, state.currentInvitation, error.message || 'Davet kabul edilemedi.', invitationSessionExpired(error) ? null : result.user); }
        return;
      }
      setPreviewSessionToken(result.previewSessionToken);
      state.me = result.user;
      await loadData(); state.page = 'dashboard'; renderShell();
    } catch (error) { renderMfaLogin(challengeToken, error.message || 'Doğrulama kodu geçersiz.', invitationToken); }
  });
}

function renderPasswordResetRequest(emailValue = '', message = '') {
  state.me = null;
  const email = String(emailValue || '').trim();
  root.innerHTML = `<div class="auth-page"><section class="auth-brand">
      <div class="brand-row"><div class="brand-icon">F</div><div>Fabrika Lite<small>ÜRETİM TAKİBİ</small></div></div>
      <div class="hero-copy"><div class="eyebrow">Hesap kurtarma</div><h1>Hesabınıza<br>yeniden erişin.</h1><p>Hesabınız varsa parola sıfırlama yönergelerini e-posta adresinize göndeririz.</p></div>
      <div class="auth-foot">Fabrika Lite · Hesap güvenliği</div>
    </section><section class="auth-panel"><form class="auth-card" id="passwordResetRequestForm">
      <h2>Parolanızı sıfırlayın</h2><p class="intro">Hesabınızla ilişkili e-posta adresini girin.</p>
      ${message ? `<div class="auth-error">${esc(message)}</div>` : ''}
      <div class="field"><label for="resetEmail">E-posta</label><input class="input" id="resetEmail" type="email" autocomplete="username" maxlength="200" value="${esc(email)}" required></div>
      <button class="btn btn-primary btn-wide" type="submit">Sıfırlama bağlantısı gönder →</button>
      <div class="auth-switch"><button id="backToLogin" type="button">Giriş ekranına dön</button></div>
    </form></section></div>`;
  document.getElementById('backToLogin').addEventListener('click', () => renderLogin());
  document.getElementById('passwordResetRequestForm').addEventListener('submit', async event => {
    event.preventDefault();
    const resetEmail = document.getElementById('resetEmail').value.trim();
    const submit = event.currentTarget.querySelector('button[type=submit]');
    submit.disabled = true; submit.textContent = 'İstek gönderiliyor…';
    try {
      const result = await api('/api/password-reset/request', { method: 'POST', body: JSON.stringify({ email: resetEmail }) });
      renderPasswordResetStatus(resetEmail, result.resetUrl || '', result.message || 'Eğer hesabınız varsa sıfırlama yönergeleri gönderildi.');
    } catch (error) {
      renderPasswordResetRequest(resetEmail, error.message || 'İstek tamamlanamadı.');
    }
  });
}
function renderPasswordResetStatus(email, resetUrl = '', message = '') {
  state.me = null;
  root.innerHTML = `<div class="auth-page"><section class="auth-brand"><div class="brand-row"><div class="brand-icon">F</div><div>Fabrika Lite<small>ÜRETİM TAKİBİ</small></div></div>
      <div class="hero-copy"><div class="eyebrow">Hesap kurtarma</div><h1>E-postanızı<br>kontrol edin.</h1><p>Güvenliğiniz için bu adresteki hesabın var olup olmadığını açıklamıyoruz.</p></div><div class="auth-foot">Fabrika Lite · Hesap güvenliği</div></section>
    <section class="auth-panel"><div class="auth-card registration-status-card"><div class="brand-icon">✓</div><h2>İstek alındı</h2><p class="intro">${esc(email)}</p><div class="notice">${esc(message)}</div>
      ${resetUrl ? `<div class="notice dev-verification-note">Yerel prototip: e-posta gönderimi devre dışı; bağlantı yalnızca geliştirme/test içindir.</div><a class="btn btn-primary btn-wide" href="${esc(resetUrl)}">Yeni parola belirle →</a>` : '<p class="subtle">Bağlantı gelmediyse gereksiz posta klasörünü kontrol edin.</p>'}
      <p class="subtle"><a href="/">Giriş ekranına dön</a></p></div></section></div>`;
}
function renderPasswordResetExpired(error = '') {
  state.me = null;
  root.innerHTML = `<div class="auth-page"><section class="auth-brand"><div class="brand-row"><div class="brand-icon">F</div><div>Fabrika Lite<small>ÜRETİM TAKİBİ</small></div></div>
      <div class="hero-copy"><div class="eyebrow">Hesap kurtarma</div><h1>Yeni bağlantı<br>isteyin.</h1><p>Sıfırlama bağlantısı tek kullanımlıdır ve bir saat sonra geçersiz olur.</p></div><div class="auth-foot">Fabrika Lite · Hesap güvenliği</div></section>
    <section class="auth-panel"><div class="auth-card"><h2>Bağlantı kullanılamıyor</h2><p class="intro">${esc(error || 'Bağlantı geçersiz veya süresi dolmuş.')}</p>
      <button class="btn btn-primary btn-wide" id="requestAnotherReset" type="button">Yeni bağlantı iste →</button><div class="auth-switch"><button id="expiredBackToLogin" type="button">Giriş ekranına dön</button></div></div></section></div>`;
  document.getElementById('requestAnotherReset').addEventListener('click', () => renderPasswordResetRequest());
  document.getElementById('expiredBackToLogin').addEventListener('click', () => renderLogin());
}
function renderPasswordResetConfirm(token, error = '') {
  state.me = null;
  root.innerHTML = `<div class="auth-page"><section class="auth-brand"><div class="brand-row"><div class="brand-icon">F</div><div>Fabrika Lite<small>ÜRETİM TAKİBİ</small></div></div>
      <div class="hero-copy"><div class="eyebrow">Hesap kurtarma</div><h1>Yeni parolanızı<br>belirleyin.</h1><p>Parola sıfırlama bağlantısı tek kullanımlıdır ve bir saat geçerlidir.</p></div><div class="auth-foot">Fabrika Lite · Hesap güvenliği</div></section>
    <section class="auth-panel"><form class="auth-card" id="passwordResetConfirmForm"><h2>Yeni parola</h2><p class="intro">En az 10 karakter kullanın.</p>
      ${error ? `<div class="auth-error">${esc(error)}</div>` : ''}
      <div class="field"><label for="newPassword">Yeni parola</label><input class="input" id="newPassword" type="password" autocomplete="new-password" minlength="10" maxlength="128" required></div>
      <div class="field"><label for="newPasswordConfirm">Parolayı tekrarlayın</label><input class="input" id="newPasswordConfirm" type="password" autocomplete="new-password" minlength="10" maxlength="128" required></div>
      <button class="btn btn-primary btn-wide" type="submit">Parolayı güncelle →</button>
    </form></section></div>`;
  document.getElementById('passwordResetConfirmForm').addEventListener('submit', async event => {
    event.preventDefault();
    const password = document.getElementById('newPassword').value;
    if (password !== document.getElementById('newPasswordConfirm').value) return renderPasswordResetConfirm(token, 'Parolalar eşleşmiyor.');
    const submit = event.currentTarget.querySelector('button[type=submit]');
    submit.disabled = true; submit.textContent = 'Güncelleniyor…';
    try {
      await api('/api/password-reset/confirm', { method: 'POST', body: JSON.stringify({ token, password }) });
      history.replaceState({}, '', location.pathname);
      renderLogin('Parolanız güncellendi. Yeni parolanızla giriş yapın.');
    } catch (error) { renderPasswordResetConfirm(token, error.message || 'Bağlantı kullanılamıyor.'); }
  });
}

function renderRegistration(message = '') {
  state.me = null;
  root.innerHTML = `<div class="auth-page"><section class="auth-brand">
      <div class="brand-row"><div class="brand-icon">F</div><div>Fabrika Lite<small>ÜRETİM TAKİBİ</small></div></div>
      <div class="hero-copy"><div class="eyebrow">Yeni firma hesabı</div><h1>Üretime dair<br>ilk adım.</h1><p>Firma ve tesisinizi oluşturun. E-posta adresinizi doğruladıktan sonra yönetici hesabınızla giriş yapabilirsiniz.</p><div class="hero-points"><span>Firma verisi ayrı</span><span>Üç hazır vardiya</span><span>Mobil uyumlu</span></div></div>
      <div class="auth-foot">Fabrika Lite · Kendi kendine kayıt prototipi</div>
    </section><section class="auth-panel registration-panel"><form class="auth-card registration-card" id="registrationForm">
      <h2>Firmanızı kaydedin</h2><p class="intro">İlk tesis, makine ve ürünü ekleyin. Zorunlu alanları daha sonra değişiklik ekranlarıyla genişletebiliriz.</p>
      ${message ? `<div class="auth-error">${esc(message)}</div>` : ''}
      <div class="registration-grid">
        <label class="field"><span>Firma adı</span><input class="input" name="organizationName" minlength="2" maxlength="160" required placeholder="Örnek Üretim Ltd."></label>
        <label class="field"><span>İlk tesis adı</span><input class="input" name="siteName" minlength="2" maxlength="150" required placeholder="İstanbul Tesisi"></label>
        <label class="field"><span>Üretim profili</span><select class="select" name="industryTemplate"><option value="mixed_discrete">Ayrık üretim (karma)</option><option value="plastics">Plastik</option><option value="packaging">Ambalaj</option><option value="cnc_metal">CNC / metal işleme</option><option value="general">Genel üretim</option></select></label>
        <label class="field"><span>Saat dilimi</span><input class="input" name="timezone" value="Europe/Istanbul" maxlength="80" required></label>
        <label class="field"><span>Yönetici adı</span><input class="input" name="adminName" autocomplete="name" minlength="2" maxlength="150" required></label>
        <label class="field"><span>İş e-postası</span><input class="input" name="email" type="email" autocomplete="email" maxlength="200" required></label>
        <label class="field"><span>Parola</span><input class="input" name="password" type="password" autocomplete="new-password" minlength="10" maxlength="128" required><small class="subtle">En az 10 karakter.</small></label>
        <label class="field"><span>İlk makine kodu</span><input class="input" name="machineCode" minlength="2" maxlength="30" required placeholder="PRES-01"></label>
        <label class="field"><span>İlk makine adı</span><input class="input" name="machineName" minlength="2" maxlength="150" required placeholder="Pres 01"></label>
        <label class="field"><span>Hat / bölüm</span><input class="input" name="lineName" maxlength="100" placeholder="İsteğe bağlı"></label>
        <label class="field"><span>İlk ürün kodu</span><input class="input" name="productCode" minlength="2" maxlength="30" required placeholder="PR-001"></label>
        <label class="field"><span>İlk ürün adı</span><input class="input" name="productName" minlength="2" maxlength="150" required></label>
        <label class="field"><span>Ölçü birimi</span><input class="input" name="unit" maxlength="20" required value="adet" placeholder="adet, kutu…"></label>
        <label class="field"><span>İdeal çevrim (sn/birim)</span><input class="input" name="idealCycleSec" type="number" min="0.1" max="86400" step="0.1" required placeholder="Örn. 4,2"></label>
      </div>
      <div class="hp-field" aria-hidden="true"><label>Web sitesi<input name="website" type="text" tabindex="-1" autocomplete="off"></label></div>
      <button class="btn btn-primary btn-wide" type="submit">Kayıt oluştur ve e-postayı doğrula →</button>
      <p class="subtle registration-foot">E-posta doğrulanana kadar firma, kullanıcı ve ilk tanımlar pasif kalır.</p>
      <p class="subtle"><a href="/">Mevcut hesabımla giriş yap</a></p>
    </form></section></div>`;
  const form = document.getElementById('registrationForm');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(form).entries());
    const submit = form.querySelector('button[type=submit]');
    submit.disabled = true; submit.textContent = 'Kayıt hazırlanıyor…';
    try {
      const result = await api('/api/register', { method: 'POST', body: JSON.stringify(fields) });
      renderRegistrationStatus(result.email || fields.email, result.verificationUrl || '', result.message || 'E-posta kutunuzu kontrol edin.');
    } catch (err) {
      if (err.message.includes('Doğrulama e-postası gönderilemedi')) {
        renderRegistrationStatus(fields.email, '', `${err.message} Firma kaydınız beklemede; yeni bağlantı isteyin.`);
      } else renderRegistration(err.message);
    }
  });
}
function renderRegistrationStatus(email, verificationUrl = '', message = '') {
  state.me = null;
  root.innerHTML = `<div class="auth-page"><section class="auth-brand"><div class="brand-row"><div class="brand-icon">F</div><div>Fabrika Lite<small>ÜRETİM TAKİBİ</small></div></div><div class="hero-copy"><div class="eyebrow">Hesap doğrulama</div><h1>Bir adım<br>daha kaldı.</h1><p>Doğrulama tamamlanınca ilk tesisiniz ve firma yönetici hesabınız etkinleştirilecektir.</p></div><div class="auth-foot">Fabrika Lite · E-posta doğrulaması</div></section>
    <section class="auth-panel"><div class="auth-card registration-status-card"><div class="brand-icon">✓</div><h2>E-postanızı doğrulayın</h2><p class="intro">${esc(email)} adresine gönderilen doğrulama bağlantısını kullanın.</p>
      ${message ? `<div class="notice">${esc(message)}</div>` : ''}
      ${verificationUrl ? `<div class="notice dev-verification-note">Yerel prototip: e-posta gönderimi devre dışı; aşağıdaki bağlantı yalnızca geliştirme/test içindir.</div><a class="btn btn-primary btn-wide" href="${esc(verificationUrl)}">Doğrulama bağlantısını aç →</a>` : '<div class="notice">Bağlantı gelmediyse gereksiz posta klasörünü kontrol edin veya yeniden gönderin.</div>'}
      <form id="resendRegistrationForm" class="resend-form"><input type="hidden" name="email" value="${esc(email)}"><button class="btn btn-quiet btn-wide" type="submit">Yeni doğrulama bağlantısı gönder</button></form>
      <p class="subtle"><a href="/">Giriş ekranına dön</a></p></div></section></div>`;
  document.getElementById('resendRegistrationForm').addEventListener('submit', async event => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button'); button.disabled = true; button.textContent = 'Gönderiliyor…';
    try {
      const result = await api('/api/registration/resend', { method: 'POST', body: JSON.stringify({ email }) });
      renderRegistrationStatus(email, result.verificationUrl || '', result.message || 'Eğer bekleyen bir kayıt varsa bağlantı gönderilecektir.');
    } catch (err) { renderRegistrationStatus(email, '', err.message); }
  });
}
function renderRegistrationVerification(token, registration, error = '') {
  state.me = null;
  const content = registration ? `<div class="invite-site"><span class="brand-icon">F</span><div><b>${esc(registration.organizationName)}</b><small>${esc(registration.siteName)}</small></div></div>
    <h2>Firma e-postasını doğrulayın</h2><p class="intro">${esc(registration.adminName)} · ${esc(registration.email)}</p>
    <div class="notice">Bu adım firma hesabını, ilk tesisi ve yönetici rolünü etkinleştirir. Bağlantı tek kullanımlıdır.</div>
    ${error ? `<div class="auth-error">${esc(error)}</div>` : ''}
    <form id="registrationVerifyForm"><button class="btn btn-primary btn-wide" type="submit">E-postayı doğrula ve giriş yap →</button></form>
    <p class="subtle" style="margin-top:16px"><a href="/">Giriş ekranına dön</a></p>` : `<h2>Doğrulama bağlantısı kullanılamıyor</h2><p class="intro">${esc(error || 'Bağlantı geçersiz veya süresi dolmuş olabilir.')}</p><div class="notice">Kayıt sırasında kullandığınız e-postayla yeni bağlantı isteyin.</div><p class="subtle"><a href="/">Giriş ekranına dön</a></p>`;
  root.innerHTML = `<div class="auth-page"><section class="auth-brand"><div class="brand-row"><div class="brand-icon">F</div><div>Fabrika Lite<small>ÜRETİM TAKİBİ</small></div></div><div class="hero-copy"><div class="eyebrow">Firma hesabı etkinleştirme</div><h1>Güvenli erişim<br>başlıyor.</h1><p>E-posta doğrulaması, bekleyen firma ve kullanıcı kayıtlarını etkinleştirir.</p></div><div class="auth-foot">Fabrika Lite · E-posta doğrulaması</div></section><section class="auth-panel"><div class="auth-card invite-card">${content}</div></section></div>`;
  const form = document.getElementById('registrationVerifyForm');
  if (!form) return;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button'); button.disabled = true; button.textContent = 'Doğrulanıyor…';
    try {
      const result = await api('/api/registration/verify', { method: 'POST', body: JSON.stringify({ token }) });
      setPreviewSessionToken(result.previewSessionToken);
      state.me = result.user; history.replaceState({}, '', location.pathname);
      await loadData(); state.page = 'dashboard'; renderShell(); toast('E-posta doğrulandı; firma hesabınız etkinleştirildi.');
    } catch (err) { renderRegistrationVerification(token, registration, err.message); }
  });
}

function renderInvitationPage(token, invitation, error = '', currentUser = null) {
  state.me = null;
  state.currentInvitation = invitation || null;
  const hasCurrentUser = Boolean(currentUser?.userId);
  const invitedEmail = String(invitation?.email || '').toLowerCase();
  const sameAccount = hasCurrentUser && String(currentUser.email || '').toLowerCase() === invitedEmail;
  let pageContent;
  if (!invitation) {
    pageContent = `<h2>Davet bağlantısı kullanılamıyor</h2><p class="intro">${esc(error || 'Davet geçersiz veya süresi dolmuş olabilir.')}</p>
      <div class="notice">Bağlantının geçerliliğini daveti gönderen yöneticiyle kontrol edin.</div><p class="subtle"><a href="/">Giriş ekranına dön</a></p>`;
  } else {
    const heading = `<div class="invite-site"><span class="brand-icon">F</span><div><b>${esc(invitation.organizationName)}</b><small>${esc(invitation.siteName)}</small></div></div>
      <h2>Davetinizi kabul edin</h2><p class="intro">${esc(ROLE_LABEL[invitation.role] || invitation.role)} rolüyle tesise erişim daveti aldınız.</p>
      <div class="notice"><b>${esc(invitation.email)}</b> adresine gönderilen davet bağlantısı doğrulandı.</div>
      ${error ? `<div class="auth-error">${esc(error)}</div>` : ''}`;
    if (invitation.accountExists && sameAccount) {
      pageContent = `${heading}<p class="subtle">Şu anda davet edilen e-posta adresine ait hesabınızla giriş yaptınız. Daveti kabul etmek bu hesaba yalnızca belirtilen tesis rolünü ekler; parolanız ve diğer firma yetkileriniz değişmez.</p>
        <div class="invite-site"><span class="avatar">${esc((currentUser.userName || currentUser.email).slice(0,1).toLocaleUpperCase('tr-TR'))}</span><div><b>${esc(currentUser.userName)}</b><small>${esc(currentUser.email)}</small></div></div>
        <form id="inviteExistingAcceptForm"><button class="btn btn-primary btn-wide" type="submit">Mevcut hesabımla kabul et →</button></form>`;
    } else if (invitation.accountExists && !invitation.accountActive) {
      pageContent = `${heading}<div class="notice">Bu e-posta için mevcut ancak etkin olmayan bir hesap var. Güvenli biçimde katılmak için önce hesap yöneticinizden hesabı etkinleştirmesini isteyin.</div>`;
    } else if (invitation.accountExists && hasCurrentUser) {
      pageContent = `${heading}<div class="notice">Bu davet <b>${esc(invitation.email)}</b> hesabına özeldir; şu an <b>${esc(currentUser.email)}</b> hesabıyla giriş yapılmış.</div>
        <button class="btn btn-primary btn-wide" id="inviteSwitchAccount" type="button">Çıkış yap ve davet edilen hesapla giriş yap</button>`;
    } else if (invitation.accountExists) {
      pageContent = `${heading}<p class="subtle">Güvenlik için mevcut hesabın parolasını doğrulayın. Yeni hesap veya yeni parola oluşturulmaz.</p>
        <form id="inviteExistingLoginForm"><div class="field"><label for="inviteLoginEmail">Hesap e-postası</label><input class="input" id="inviteLoginEmail" type="email" autocomplete="username" value="${esc(invitation.email)}" readonly></div>
          <div class="field"><label for="inviteLoginPassword">Mevcut parola</label><input class="input" id="inviteLoginPassword" type="password" autocomplete="current-password" required></div>
          <button class="btn btn-primary btn-wide" type="submit">Giriş yap ve daveti kabul et →</button></form>`;
    } else {
      pageContent = `${heading}<p class="subtle">Yeni bir Fabrika Lite hesabı oluşturulur. E-posta davet token’ıyla doğrulanmıştır; mevcut parola veya yetkiler değiştirilmez.</p>
        <form id="inviteAcceptForm">
          <div class="field"><label for="inviteName">Ad soyad</label><input class="input" id="inviteName" autocomplete="name" minlength="2" maxlength="150" required></div>
          <div class="field"><label for="invitePassword">Yeni parola</label><input class="input" id="invitePassword" type="password" autocomplete="new-password" minlength="10" required><small class="subtle">En az 10 karakter.</small></div>
          <div class="field"><label for="invitePasswordConfirm">Parola tekrarı</label><input class="input" id="invitePasswordConfirm" type="password" autocomplete="new-password" minlength="10" required></div>
          <button class="btn btn-primary btn-wide" type="submit">Hesabı oluştur ve giriş yap →</button>
        </form>`;
    }
    pageContent += `<p class="subtle" style="margin:16px 0 0"><a href="/">Giriş ekranına dön</a></p>`;
  }
  root.innerHTML = `<div class="auth-page"><section class="auth-brand">
      <div class="brand-row"><div class="brand-icon">F</div><div>Fabrika Lite<small>ÜRETİM TAKİBİ</small></div></div>
      <div class="hero-copy"><div class="eyebrow">Ekibinize katılın</div><h1>Üretimi birlikte<br>takip edin.</h1><p>Rol ve tesis kapsamı daveti gönderen yönetici tarafından belirlenmiştir. Mevcut hesabınıza erişmek için önce hesabınızla doğrulanın.</p></div>
      <div class="auth-foot">Fabrika Lite · Kullanıcı daveti</div>
    </section><section class="auth-panel"><div class="auth-card invite-card">${pageContent}</div></section></div>`;
  const acceptExisting = document.getElementById('inviteExistingAcceptForm');
  if (acceptExisting) acceptExisting.addEventListener('submit', async event => {
    event.preventDefault();
    const button = acceptExisting.querySelector('button[type=submit]'); button.disabled = true; button.textContent = 'Davet kabul ediliyor…';
    try { await finishExistingInvitation({ user: currentUser }, token); }
    catch (err) { renderInvitationPage(token, invitation, err.message, invitationSessionExpired(err) ? null : currentUser); }
  });
  const switchAccount = document.getElementById('inviteSwitchAccount');
  if (switchAccount) switchAccount.addEventListener('click', async () => {
    switchAccount.disabled = true;
    try { await api('/api/logout', { method: 'POST' }); } catch (_) {}
    setPreviewSessionToken(''); renderInvitationPage(token, invitation, '', null);
  });
  const existingLogin = document.getElementById('inviteExistingLoginForm');
  if (existingLogin) existingLogin.addEventListener('submit', async event => {
    event.preventDefault();
    const button = existingLogin.querySelector('button[type=submit]'); button.disabled = true; button.textContent = 'Giriş yapılıyor…';
    try {
      const result = await api('/api/login', { method: 'POST', body: JSON.stringify({
        email: invitation.email, password: document.getElementById('inviteLoginPassword').value,
      }) });
      if (result.mfaRequired) { setPreviewSessionToken(''); renderMfaLogin(result.challengeToken, '', token); return; }
      try { await finishExistingInvitation(result, token); }
      catch (err) { renderInvitationPage(token, invitation, err.message, invitationSessionExpired(err) ? null : result.user); }
    } catch (err) { renderInvitationPage(token, invitation, err.message); }
  });
  const form = document.getElementById('inviteAcceptForm');
  if (form) form.addEventListener('submit', async event => {
    event.preventDefault();
    const password = document.getElementById('invitePassword').value;
    if (password !== document.getElementById('invitePasswordConfirm').value) return toast('Parolalar eşleşmiyor.', true);
    const submit = form.querySelector('button[type=submit]'); submit.disabled = true; submit.textContent = 'Hesap oluşturuluyor…';
    try {
      const result = await api('/api/invitations/accept', { method: 'POST', body: JSON.stringify({
        token, name: document.getElementById('inviteName').value, password,
      }) });
      setPreviewSessionToken(result.previewSessionToken); state.me = result.user;
      state.currentInvitation = null; history.replaceState({}, '', location.pathname);
      await loadData(); state.page = 'dashboard'; renderShell(); toast('Davet kabul edildi; hesabınız oluşturuldu.');
    } catch (err) { renderInvitationPage(token, invitation, err.message); }
  });
}

function navMarkup(mobile = false) {
  const items = NAV.filter(([key]) => (key !== 'settings' || hasRole('admin')) && (key !== 'entry' || hasRole('operator')));
  return items.map(([key, icon, label]) => `<button class="${mobile ? 'mobile-nav-item' : 'nav-item'} ${state.page === key ? 'active' : ''}" data-page="${key}"><span class="nav-ico">${icon}</span><span>${label}</span></button>`).join('');
}
function renderShell() {
  const initials = (state.me?.userName || 'K').split(/\s+/).map(x => x[0]).slice(0, 2).join('').toLocaleUpperCase('tr-TR');
  const sites = state.me?.accessibleSites || [];
  root.innerHTML = `
    <div class="app-shell">
      <aside class="sidebar">
        <div class="brand-row"><div class="brand-icon">F</div><div>Fabrika Lite<small>ÜRETİM TAKİBİ</small></div></div>
        <div><div class="side-label">Çalışma alanı</div><nav class="nav-list">${navMarkup()}</nav></div>
        <div class="sidebar-bottom">
          <div class="inline-note" style="background:rgba(255,255,255,.05);border-color:rgba(255,255,255,.08);color:#a8bbcf"><span class="status-dot"></span><span>Demo verisi. Pilot ortamında veriler bu sunucuya kaydedilir.</span></div>
          <div class="side-user"><div class="avatar">${esc(initials)}</div><div><b>${esc(state.me?.userName)}</b><small>${esc(ROLE_LABEL[state.me?.role] || state.me?.role)}</small></div></div>
        </div>
      </aside>
      <div class="main-area">
        <header class="topbar">
          <div class="mobile-head"><div class="brand-icon">F</div><span>Fabrika Lite</span></div>
          <div class="top-title"><strong>${esc(state.me?.organizationName)}</strong>${esc(state.me?.siteName)}</div>
          <div class="top-actions">
            ${sites.length > 1 ? `<select class="site-select" id="siteSelect">${sites.map(site => `<option value="${esc(site.id)}" ${site.id === state.me.siteId ? 'selected' : ''}>${esc(site.name)}</option>`).join('')}</select>` : `<span class="site-select">${esc(state.me?.siteName)}</span>`}
            <span class="role-chip">${esc(ROLE_LABEL[state.me?.role] || state.me?.role)}</span>
            <button class="logout-btn" id="logoutBtn">Çıkış</button>
          </div>
        </header>
        <main class="content" id="pageContent"></main>
      </div>
      <nav class="mobile-nav">${navMarkup(true)}</nav>
    </div>`;
  document.querySelectorAll('[data-page]').forEach(button => button.addEventListener('click', () => {
    state.page = button.dataset.page; renderShell(); renderPage();
  }));
  const siteSelect = document.getElementById('siteSelect');
  if (siteSelect) siteSelect.addEventListener('change', async () => {
    try { const result = await api('/api/select-site', { method: 'POST', body: JSON.stringify({ siteId: siteSelect.value }) }); state.inviteUrl = ''; state.entryDefaults = null; state.productionCleanupFlow = null; state.recordFilters = { view: 'active', query: '', from: '', to: '', machineId: '', productId: '', reviewStatus: '' }; state.me = result.user; await loadData(); renderShell(); renderPage(); }
    catch (err) { toast(err.message, true); }
  });
  document.getElementById('logoutBtn').addEventListener('click', async () => {
    try { await api('/api/logout', { method: 'POST' }); } catch (_) {}
    setPreviewSessionToken('');
    state.me = null; state.refs = null; state.records = []; state.archivedRecords = []; state.entryDefaults = null; state.productionCleanupFlow = null; renderLogin();
  });
  renderPage();
}
function renderPage() {
  const target = document.getElementById('pageContent');
  if (!target) return;
  if (state.page === 'dashboard') target.innerHTML = dashboardMarkup();
  else if (state.page === 'entry') target.innerHTML = entryMarkup();
  else if (state.page === 'records') target.innerHTML = recordsMarkup();
  else if (state.page === 'settings') target.innerHTML = settingsMarkup();
  bindPage();
}
function bindPage() {
  document.querySelectorAll('#pageContent [data-page]').forEach(button => button.addEventListener('click', () => {
    state.page = button.dataset.page; renderShell();
  }));
  const period = document.getElementById('periodSelect');
  if (period) period.addEventListener('change', () => { state.period = period.value; renderPage(); });
  const machineFilter = document.getElementById('machineFilter');
  if (machineFilter) machineFilter.addEventListener('change', () => { state.machineFilter = machineFilter.value; renderPage(); });
  const printReport = document.getElementById('printReport');
  if (printReport) printReport.addEventListener('click', () => window.print());
  const organizationNameForm = document.getElementById('organizationNameForm');
  if (organizationNameForm) organizationNameForm.addEventListener('submit', async event => {
    event.preventDefault();
    const input = organizationNameForm.querySelector('[name="name"]');
    const button = organizationNameForm.querySelector('button[type="submit"]');
    const name = input.value.trim();
    if (!button) return;
    if (name.length < 2 || name.length > 160) return toast('Firma adı 2–160 karakter olmalı.', true);
    button.disabled = true; button.textContent = 'Kaydediliyor…';
    try {
      const result = await api('/api/organization-settings', { method: 'PATCH', body: JSON.stringify({ name }) });
      state.me.organizationName = result.organization.name;
      state.me.accessibleSites = (state.me.accessibleSites || []).map(site => ({ ...site, organizationName: result.organization.name }));
      await loadData(); renderShell(); toast('Firma adı tüm tesisler için güncellendi.');
    } catch (error) { button.disabled = false; button.textContent = 'Firma adını kaydet'; toast(error.message, true); }
  });
  const oeeTargetForm = document.getElementById('oeeTargetForm');
  if (oeeTargetForm) oeeTargetForm.addEventListener('submit', async event => {
    event.preventDefault();
    const input = oeeTargetForm.querySelector('[name="oeeTarget"]');
    const button = oeeTargetForm.querySelector('button[type="submit"]');
    const percent = Number(input.value);
    if (!Number.isFinite(percent) || percent < 1 || percent > 100) return toast('OEE hedefi yüzde 1 ile yüzde 100 arasında olmalı.', true);
    button.disabled = true; button.textContent = 'Kaydediliyor…';
    try {
      const result = await api('/api/site-settings', { method: 'PATCH', body: JSON.stringify({ oeeTarget: percent / 100 }) });
      state.me.oeeTarget = result.site.oeeTarget;
      await loadData(); renderPage(); toast(`Tesis OEE hedefi %${num(percent)} olarak kaydedildi.`);
    } catch (error) { button.disabled = false; button.textContent = 'Hedefi kaydet'; toast(error.message, true); }
  });
  const loadDemoData = document.querySelector('[data-load-demo-data]');
  if (loadDemoData) loadDemoData.addEventListener('click', async () => {
    const days = Number(document.getElementById('demoDataDays')?.value || 14);
    if (!window.confirm(`Son ${days} takvim gününe ait kurgusal kayıtlar yalnızca bu boş tesise eklenecek. Devam edilsin mi?`)) return;
    loadDemoData.disabled = true; loadDemoData.textContent = 'Örnek kayıtlar oluşturuluyor…';
    try {
      const result = await api('/api/demo-data', { method: 'POST', body: JSON.stringify({ days }) });
      await loadData(); renderPage(); toast(`${num(result.batch.sectionCount)} kurgusal bölüm eklendi.`);
    } catch (error) { loadDemoData.disabled = false; loadDemoData.textContent = 'Örnek veriyi yükle'; toast(error.message, true); }
  });
  document.querySelectorAll('[data-remove-demo-batch]').forEach(button => button.addEventListener('click', async () => {
    if (!window.confirm('Bu gruptaki yalnızca kurgusal örnek üretim bölümleri kaldırılacak. Gerçek kayıtlar ve diğer tesisler korunacak. Devam edilsin mi?')) return;
    const batchId = button.dataset.removeDemoBatch;
    button.disabled = true; button.textContent = 'Örnek veriler kaldırılıyor…';
    try {
      const result = await api(`/api/demo-data/${encodeURIComponent(batchId)}`, {
        method: 'DELETE', body: JSON.stringify({ confirmation: 'REMOVE_SITE_DEMO_DATA' }),
      });
      await loadData(); renderPage(); toast(`${num(result.removed.sectionCount)} örnek bölüm kaldırıldı; gerçek kayıtlar korundu.`);
    } catch (error) { button.disabled = false; button.textContent = 'Bu örnek veriyi kaldır'; toast(error.message, true); }
  }));
  const recordFilterBindings = [
    ['recordSearch', 'query', 'input'], ['recordFrom', 'from', 'change'], ['recordTo', 'to', 'change'],
    ['recordMachine', 'machineId', 'change'], ['recordProduct', 'productId', 'change'],
    ['recordReviewStatus', 'reviewStatus', 'change'], ['recordView', 'view', 'change'],
  ];
  for (const [elementId, key, eventName] of recordFilterBindings) {
    const input = document.getElementById(elementId);
    if (input) input.addEventListener(eventName, () => {
      state.recordFilters[key] = input.value;
      if (key === 'view') renderPage(); else applyRecordFilters();
    });
  }
  const resetRecordFilters = document.getElementById('resetRecordFilters');
  if (resetRecordFilters) resetRecordFilters.addEventListener('click', () => {
    state.recordFilters = { view: 'active', query: '', from: '', to: '', machineId: '', productId: '', reviewStatus: '' };
    renderPage();
  });
  bindRecordTableInteractions(document.getElementById('recordTable'));
  const exportBtn = document.getElementById('exportCsv');
  if (exportBtn) exportBtn.addEventListener('click', exportCSV);
  const importInput = document.getElementById('importCsvInput');
  if (importInput) importInput.addEventListener('change', () => beginCsvImport(importInput));
  document.querySelectorAll('[data-csv-import-cancel]').forEach(button => button.addEventListener('click', () => {
    state.csvImport = null; renderPage();
  }));
  const importCommit = document.querySelector('[data-csv-import-commit]');
  if (importCommit) importCommit.addEventListener('click', commitCsvImport);
  const skipInvalid = document.getElementById('csvImportSkipInvalid');
  if (skipInvalid) skipInvalid.addEventListener('change', () => {
    const button = document.querySelector('[data-csv-import-commit]');
    if (button) button.disabled = !skipInvalid.checked || !state.csvImport?.preview?.importedRows;
  });
  const entryForm = document.getElementById('entryForm');
  if (entryForm) bindEntry(entryForm);
  const rateInputs = document.querySelectorAll('[data-rate-machine]');
  rateInputs.forEach(input => input.addEventListener('change', async () => {
    if (!hasRole('admin')) return;
    input.disabled = true;
    try {
      await api('/api/rates', { method: 'POST', body: JSON.stringify({ machineId: input.dataset.rateMachine, productId: input.dataset.rateProduct, idealCycleSec: input.value.trim() }) });
      await loadData(); renderPage(); toast('Makine–ürün hızı kaydedildi. Eski kayıtların hızı değişmedi.');
    } catch (err) { input.disabled = false; toast(err.message, true); }
  }));
  bindDefinitionManagement();
  bindBackupManagement();
  bindProductionHistoryCleanup();
  bindMfaManagement();
  const inviteForm = document.getElementById('inviteForm');
  if (inviteForm) inviteForm.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = new FormData(inviteForm);
    const submit = inviteForm.querySelector('button[type=submit]');
    submit.disabled = true; submit.textContent = 'Davet oluşturuluyor…';
    state.inviteUrl = '';
    try {
      const result = await api('/api/invitations', { method: 'POST', body: JSON.stringify({
        email: fields.get('email'), role: fields.get('role'), machineId: fields.get('machineId'),
      }) });
      state.inviteUrl = result.invitation.inviteUrl || '';
      await loadData(); renderPage();
      toast(result.delivery === 'email' ? 'Davet e-postası gönderildi.' : 'Davet bağlantısı oluşturuldu; bağlantıyı davet edilen kişiyle güvenli kanaldan paylaşın.');
    } catch (err) {
      state.inviteUrl = '';
      submit.disabled = false; submit.textContent = 'Davet oluştur ve e-postayla gönder';
      try { await loadData(); renderPage(); } catch (_) {}
      toast(err.message, true);
    }
  });
  const siteForm = document.getElementById('siteForm');
  if (siteForm) siteForm.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = new FormData(siteForm);
    const submit = siteForm.querySelector('button[type=submit]');
    submit.disabled = true; submit.textContent = 'Tesis oluşturuluyor…';
    try {
      const created = await api('/api/sites', { method: 'POST', body: JSON.stringify({
        name: fields.get('name'), timezone: fields.get('timezone'), industryTemplate: fields.get('industryTemplate'),
        machineCode: fields.get('machineCode'), machineName: fields.get('machineName'), lineName: fields.get('lineName'),
      }) });
      const switched = await api('/api/select-site', { method: 'POST', body: JSON.stringify({ siteId: created.site.id }) });
      state.inviteUrl = ''; state.entryDefaults = null; state.me = switched.user;
      await loadData(); renderShell(); toast('Tesis oluşturuldu; ilk makine ve varsayılan vardiyalar eklendi.');
    } catch (err) { submit.disabled = false; submit.textContent = 'Tesis oluştur →'; toast(err.message, true); }
  });
  const membershipForm = document.getElementById('membershipForm');
  if (membershipForm) {
    const roleSelect = membershipForm.querySelector('[name="role"]');
    const machineSelect = membershipForm.querySelector('[name="machineId"]');
    const syncMachineScope = () => { machineSelect.disabled = roleSelect.value === 'admin'; if (machineSelect.disabled) machineSelect.value = ''; };
    roleSelect.addEventListener('change', syncMachineScope); syncMachineScope();
    membershipForm.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = new FormData(membershipForm);
    const submit = membershipForm.querySelector('button[type=submit]');
    submit.disabled = true; submit.textContent = 'Atanıyor…';
    try {
      await api('/api/site-members', { method: 'POST', body: JSON.stringify({
        userId: fields.get('userId'), role: fields.get('role'), machineId: fields.get('machineId'),
      }) });
      await loadData(); renderPage(); toast('Kullanıcı tesis rolüne eklendi.');
    } catch (err) { submit.disabled = false; submit.textContent = 'Tesise ata'; toast(err.message, true); }
    });
  }
  document.querySelectorAll('[data-revoke-membership]').forEach(button => button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await api(`/api/site-members/${encodeURIComponent(button.dataset.revokeMembership)}`, { method: 'DELETE' });
      await loadData(); renderPage(); toast('Tesis erişimi kaldırıldı.');
    } catch (err) { button.disabled = false; toast(err.message, true); }
  }));
  const copyInvite = document.getElementById('copyInvite');
  if (copyInvite) copyInvite.addEventListener('click', async () => {
    const input = document.getElementById('inviteLink');
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(input.value);
      else { input.focus(); input.select(); document.execCommand('copy'); }
      toast('Davet bağlantısı kopyalandı.');
    } catch (_) { input.focus(); input.select(); toast('Bağlantıyı seçip kopyalayın.'); }
  });
  document.querySelectorAll('[data-resend-invite]').forEach(button => button.addEventListener('click', async () => {
    button.disabled = true; button.textContent = 'Gönderiliyor…';
    try {
      const result = await api(`/api/invitations/${encodeURIComponent(button.dataset.resendInvite)}/resend`, { method: 'POST', body: '{}' });
      state.inviteUrl = result.invitation.inviteUrl || '';
      await loadData(); renderPage();
      toast(result.delivery === 'email' ? 'Davet e-postası yeniden gönderildi.' : 'Yeni davet bağlantısı hazır; süresi 72 saat olarak yenilendi.');
    } catch (err) {
      state.inviteUrl = ''; button.disabled = false; button.textContent = 'Yeniden gönder';
      try { await loadData(); renderPage(); } catch (_) {}
      toast(err.message, true);
    }
  }));
  document.querySelectorAll('[data-revoke-invite]').forEach(button => button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await api(`/api/invitations/${encodeURIComponent(button.dataset.revokeInvite)}`, { method: 'DELETE' });
      state.inviteUrl = ''; await loadData(); renderPage(); toast('Davet iptal edildi.');
    } catch (err) { button.disabled = false; toast(err.message, true); }
  }));
}

function dashboardDateOffset(days) {
  const date = new Date(`${todayLocal()}T12:00:00`);
  date.setDate(date.getDate() + days);
  return new Intl.DateTimeFormat('sv-SE', { timeZone: state.me?.timezone || 'Europe/Istanbul' }).format(date);
}
function lossBreakdownMarkup(values) {
  if (!(values.planned > 0)) return '<div class="empty">Süre dağılımı için kayıt yok.</div>';
  const pieces = [
    { label: 'İyi ürünün ideal süresi', value: values.idealGood, color: '#24845d' },
    { label: 'Duruş', value: values.down, color: '#d9480f' },
    { label: 'Hız kaybı', value: Math.max(0, values.run - values.idealTotal), color: '#e8a33d' },
    { label: 'Kalite kaybı', value: Math.max(0, values.idealTotal - values.idealGood), color: '#9b59b6' },
  ];
  const sum = pieces.reduce((total, piece) => total + piece.value, 0);
  const inconsistent = values.idealTotal > values.run + 0.01 || values.idealGood > values.idealTotal + 0.01 || Math.abs(sum - values.planned) > 0.05;
  const legend = `<div class="loss-legend">${pieces.map(piece => `<div><i style="background:${piece.color}"></i><span>${esc(piece.label)}</span><b>${num(piece.value,1)} dk</b><small>${pct(piece.value / values.planned,1)} planlı süreden</small></div>`).join('')}</div>`;
  if (inconsistent) return `<div class="notice">İdeal süre, net çalışma süresini aşıyor veya kayıt süreleri birbiriyle uyuşmuyor. Değerler korunmuştur; toplamı yanıltıcı olacağı için süre çubuğu çizilmedi. Çevrim, adet ve duruş tanımlarını kontrol edin.</div>${legend}`;
  return `<div class="loss-stack" role="img" aria-label="Planlı sürenin iyi ürün, duruş, hız kaybı ve kalite kaybına dağılımı">${pieces.map(piece => piece.value > 0 ? `<div class="loss-segment" style="width:${piece.value / values.planned * 100}%;background:${piece.color}" title="${esc(piece.label)}: ${num(piece.value,1)} dk">${piece.value / values.planned >= 0.12 ? esc(piece.label) : ''}</div>` : '').join('')}</div>${legend}`;
}
function oeeTrendMarkup(records, target) {
  const byDay = new Map();
  records.forEach(record => byDay.set(record.workDate, [...(byDay.get(record.workDate) || []), record]));
  const days = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, rows]) => ({ date, value: calc(rows).oee })).filter(item => Number.isFinite(item.value)).slice(-30);
  if (days.length < 2) return '<div class="empty">Günlük eğilim için seçili dönemde en az iki farklı güne ait kayıt gerekir.</div>';
  const finiteValues = days.map(item => item.value).filter(Number.isFinite);
  const max = Math.max(1, Math.ceil(Math.max(target, ...finiteValues) * 10) / 10);
  const width = 620, height = 230, left = 42, right = 14, top = 16, bottom = 30;
  const x = index => left + (width - left - right) * index / Math.max(1, days.length - 1);
  const y = value => top + (height - top - bottom) * (1 - Math.max(0, Math.min(max, value)) / max);
  const grid = [0,1,2,3,4].map(i => {
    const value = max * i / 4, yy = y(value);
    return `<line x1="${left}" x2="${width-right}" y1="${yy}" y2="${yy}" stroke="#e9eef5"/><text x="${left-7}" y="${yy+4}" text-anchor="end" font-size="10" fill="#7c8ba0">${pct(value)}</text>`;
  }).join('');
  const line = days.map((item, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)} ${y(item.value).toFixed(1)}`).join(' ');
  const labelStep = Math.max(1, Math.ceil(days.length / 6));
  const labels = days.map((item, index) => index % labelStep === 0 || index === days.length - 1
    ? `<text x="${x(index)}" y="${height-8}" text-anchor="middle" font-size="10" fill="#7c8ba0">${formatDate(item.date).slice(0,5)}</text>` : '').join('');
  const points = days.map((item, index) => `<circle cx="${x(index)}" cy="${y(item.value)}" r="3.5" fill="${status(item.value,target)==='good'?'#16834b':status(item.value,target)==='warn'?'#d28b16':status(item.value,target)==='bad'?'#c24136':'#6b7280'}"><title>${formatDate(item.date)} · OEE ${pct(item.value,1)}</title></circle>`).join('');
  return `<svg class="oee-trend-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Günlük OEE eğilimi, son ${days.length} kayıtlı gün">
    ${grid}<line x1="${left}" x2="${width-right}" y1="${y(target)}" y2="${y(target)}" stroke="#24354d" stroke-dasharray="5 4" opacity=".65"/><text x="${width-right}" y="${y(target)-6}" text-anchor="end" font-size="10" fill="#24354d">Hedef ${pct(target)}</text>
    <path d="${line}" fill="none" stroke="#3274ed" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>${points}${labels}
  </svg><div class="subtle">Her nokta, o günün ürün çevrim süreleriyle ağırlıklandırılmış OEE değeridir. Yatay çizgi tesis hedefidir.</div>`;
}
function dashboardInsightsMarkup(records, total, target) {
  const insights = [];
  const machineRows = state.refs.machines.map(machine => ({ machine, values: calc(records.filter(row => row.machineId === machine.id)) }))
    .filter(item => item.values.n).sort((a, b) => (a.values.oee ?? Infinity) - (b.values.oee ?? Infinity));
  if (machineRows.length > 1) {
    const item = machineRows[0];
    insights.push({ tone: status(item.values.oee, target), icon: '↘', title: `${item.machine.name} en düşük OEE’ye sahip`,
      text: `${pct(item.values.oee,1)} · Bu makinenin duruş ve ürün ideal hızlarını inceleyin.` });
  }
  const reasons = new Map();
  records.forEach(record => (record.downtime || []).forEach(event => {
    const name = event.reasonName || 'Diğer';
    reasons.set(name, (reasons.get(name) || 0) + Number(event.minutes || 0));
  }));
  const topReason = [...reasons.entries()].sort((a,b) => b[1] - a[1])[0];
  if (topReason && total.down > 0) insights.push({ tone:'warn', icon:'⏱', title:`En büyük duruş nedeni: ${topReason[0]}`,
    text:`${num(topReason[1],1)} dk · toplam duruşun ${pct(topReason[1] / total.down,1)}’i.` });
  const scrapRows = state.refs.machines.map(machine => ({ machine, values: calc(records.filter(row => row.machineId === machine.id)) }))
    .filter(item => Number.isFinite(item.values.quality)).sort((a,b) => a.values.quality - b.values.quality);
  if (scrapRows[0] && 1 - scrapRows[0].values.quality > 0.02) insights.push({ tone:'warn', icon:'◇', title:`Kalite kaybı yüksek: ${scrapRows[0].machine.name}`,
    text:`İdeal çevrim süreleriyle ağırlıklandırılmış kayıp ${pct(1 - scrapRows[0].values.quality,1)}.` });
  if (Number.isFinite(total.oee)) {
    if (total.oee >= target) insights.push({ tone:'good', icon:'✓', title:'Tesis OEE hedefi karşılandı', text:`Hedef ${pct(target)} · gerçekleşen ${pct(total.oee,1)}.` });
    else {
      const points = (target - total.oee) * 100;
      const idealMinutesNeeded = Math.max(0, target * total.planned - total.idealGood);
      insights.push({ tone:'neutral', icon:'◎', title:`Hedefe ${num(points,1)} puan var`,
        text:`Yaklaşık ${num(idealMinutesNeeded,1)} dk ek iyi üretim ideal süresi gerekir.` });
    }
  }
  const latest = records.map(record => record.workDate).sort().at(-1);
  if (latest && latest < dashboardDateOffset(-2)) insights.push({ tone:'warn', icon:'⌁', title:'Üretim kayıtları güncel değil', text:`Son kayıt ${formatDate(latest)} tarihli.` });
  if (hasRole('supervisor')) {
    const pending = records.filter(record => record.reviewStatus === 'pending').length;
    if (pending) insights.push({ tone:'neutral', icon:'✓', title:`${pending} bölüm inceleme bekliyor`, text:'İşlem tamamlandıktan sonra kayıtlar listesinde onaylayın.' });
  }
  return insights.length ? `<div class="dashboard-insights">${insights.slice(0,4).map(item => `<article class="insight-item ${esc(item.tone)}"><span class="insight-icon">${esc(item.icon)}</span><div><b>${esc(item.title)}</b><span>${esc(item.text)}</span></div></article>`).join('')}</div>`
    : '<div class="empty">Bu dönem için dikkat çeken bir durum yok.</div>';
}
function shiftComparisonMarkup(records, target) {
  const rows = state.refs.shifts.map(shift => ({ shift, values: calc(records.filter(record => record.shiftId === shift.id)) })).filter(item => item.values.n);
  if (!rows.length) return '<div class="empty">Karşılaştırılacak vardiya kaydı yok.</div>';
  return `<div class="table-wrap"><table class="data-table"><thead><tr><th>Vardiya</th><th class="num">OEE</th><th class="num">Kullanılabilirlik</th><th class="num">Performans</th><th class="num">Kalite</th><th class="num">İyi ürün ideal dk</th><th class="num">Duruş dk</th></tr></thead><tbody>${rows.map(({shift,values}) => `<tr><td><b>${esc(shift.name)}</b><div class="subtle">${num(values.n)} ürün bölümü</div></td><td class="num"><span class="badge ${status(values.oee,target)}">${pct(values.oee,1)}</span></td><td class="num">${pct(values.availability,1)}</td><td class="num">${pct(values.performance,1)}</td><td class="num">${pct(values.quality,1)}</td><td class="num">${num(values.idealGood,1)}</td><td class="num">${num(values.down,1)}</td></tr>`).join('')}</tbody></table></div>`;
}

function dashboardMarkup() {
  const target = currentOeeTarget();
  const selected = filterPeriod(state.records, state.period).filter(r => state.machineFilter === 'all' || r.machineId === state.machineFilter);
  const total = calc(selected);
  const machines = state.refs.machines.filter(m => selected.some(r => r.machineId === m.id)).map(machine => ({ machine, values: calc(selected.filter(r => r.machineId === machine.id)) })).sort((a, b) => (b.values.oee || 0) - (a.values.oee || 0));
  const reasons = new Map();
  selected.forEach(record => (record.downtime || []).forEach(event => {
    const minutes = Number(event.minutes) || 0, name = event.reasonName || 'Diğer';
    if (minutes > 0) reasons.set(name, (reasons.get(name) || 0) + minutes);
  }));
  const reasonRows = [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const reasonTotal = [...reasons.values()].reduce((sum, minutes) => sum + minutes, 0);
  const maxReason = Math.max(1, ...reasonRows.map(x => x[1]));
  const machineOptions = state.refs.machines.map(m => `<option value="${esc(m.id)}" ${state.machineFilter === m.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('');
  const periodOptions = [['today','Bugün'],['7','7 gün'],['30','30 gün'],['month','Bu ay'],['all','Tümü']].map(([v,l]) => `<option value="${v}" ${state.period === v ? 'selected' : ''}>${l}</option>`).join('');
  const noRecords = total.n === 0;
  const hasAnyRecords = state.records.length > 0;
  const canEnter = hasRole('operator');
  return `
    <div class="page-head"><div><h1>Üretim panosu</h1><p>${esc(state.me.siteName)} · ${total.n} ürün bölümü · hedef OEE ${pct(target)} · ${esc(industryLabel(state.me.industryTemplate))}</p></div>
      <div class="head-actions"><select class="select" id="machineFilter"><option value="all">Tüm makineler</option>${machineOptions}</select><select class="select" id="periodSelect">${periodOptions}</select><button class="btn btn-quiet" id="printReport" type="button">⎙ Raporu yazdır</button>${canEnter ? '<button class="btn btn-primary" data-page="entry">＋ Vardiya girişi</button>' : ''}</div>
    </div>
    ${noRecords ? `<div class="card empty" style="margin-bottom:16px"><b>${hasAnyRecords ? 'Bu filtrede kayıt yok' : 'Henüz vardiya kaydı yok'}</b>${hasAnyRecords ? 'Seçili dönem veya makine için üretim kaydı bulunamadı. Dönem filtresini ya da makine seçimini değiştirin.' : (canEnter ? 'Bir makine ve vardiya seçip ürün bölümlerinizi girin. İlk kayıtla birlikte pano dolmaya başlar.<div style="margin-top:14px"><button class="btn btn-primary" data-page="entry">İlk kaydı gir</button></div>' : 'Henüz üretim kaydı girilmemiş.')}</div>` : ''}
    ${selected.some(record => record.isDemoData) ? '<div class="notice demo-data-notice">Seçili görünümde kurgusal örnek üretim kayıtları var. Bunlar gerçek saha verisi değildir; ayarlardan yalnızca örnek veri grubunu kaldırabilirsiniz.</div>' : ''}
    <div class="grid kpi-grid">
      ${kpiCard('OEE', total.oee, 'blue', `İyi ürün / planlı süre · hedef ${pct(target)}`)}
      ${kpiCard('Kullanılabilirlik', total.availability, 'green', `${num(total.down / 60, 1)} saat toplam duruş`)}
      ${kpiCard('Performans', total.performance, 'amber', 'Ürün ideal hızlarına göre')}
      ${kpiCard('Kalite', total.quality, 'purple', 'İdeal çevrimle ağırlıklandırılmış sağlam ürün oranı')}
    </div>
    <details class="card oee-guide" id="oeeGuide"><summary><span><b>OEE nasıl hesaplanır?</b><small>Formüller ve bu panonun kapsamı</small></span><span class="badge neutral">Aç / kapat</span></summary>
      <div class="oee-guide-grid">
        <article><b>Kullanılabilirlik</b><code>(planlı süre − duruş) ÷ planlı süre</code><p>Girilen duruşlar planlı üretim süresinden çıkarılır.</p></article>
        <article><b>Performans</b><code>Σ(toplam adet × ideal sn ÷ 60) ÷ net çalışma dk</code><p>Ürünlerin ideal süreleriyle bulunan teorik süre, duruş sonrası çalışılan süreye oranlanır.</p></article>
        <article><b>Kalite</b><code>Σ(iyi adet × ideal sn) ÷ Σ(toplam adet × ideal sn)</code><p>İyi adet = toplam adet − fire. Farklı ürünler çevrim süresiyle ağırlıklandırılır.</p></article>
        <article><b>OEE</b><code>Σ(iyi adet × ideal sn ÷ 60) ÷ planlı dk</code><p>Kullanılabilirlik × performans × kalite ile aynı sonucu verir; geçmiş kayıtlar kendi ideal süre snapshot’ını kullanır.</p></article>
        <div class="oee-guide-note">Bu pano manuel girilen kayıtları gösterir; PLC/ERP canlı telemetrisi bağlı değildir. Formüllerde Σ, seçili dönemdeki tüm ürün bölümlerinin toplamını gösterir. Renkler tesis hedefinize göre belirlenir: hedef ve üzeri yeşil, hedefin 10 puan altına kadar sarı, daha altı kırmızı; bu bantlar sektör kıyaslaması değildir. Kayıt doğrulaması, her ürün bölümünün net süresine %10 ideal-hız toleransı tanır; %100 üzeri performans yine uyarı verir. Bir oranı otomatik olarak %100’e kırpmayız; yüksek değerlerde ideal çevrim ve adet tanımlarını kontrol edin.</div>
      </div>
    </details>
    <div class="grid detail-grid">
      <section class="card"><div class="detail-card-head"><div><h2 class="section-title">Planlı süre nereye gitti?</h2><p class="subtle">İyi ürünün ideal süresi ve kayıplar, seçili dönem için dakika olarak.</p></div><span class="badge neutral">${num(total.planned / 60,1)} planlı saat</span></div>${lossBreakdownMarkup(total)}</section>
      <section class="card"><div class="detail-card-head"><div><h2 class="section-title">Günlük OEE eğilimi</h2><p class="subtle">Son 30 kayıtlı gün; nokta başına bir günlük ortalama.</p></div></div>${oeeTrendMarkup(selected,target)}</section>
    </div>
    <div class="grid dash-grid">
      <section class="card chart-card"><h2 class="section-title">Makine bazında OEE</h2>
        ${machines.length ? `<div class="chart-list">${machines.map(({machine, values}) => `<div class="chart-row"><div class="chart-label" title="${esc(machine.name)}">${esc(machine.name)}</div><div class="track-line"><div class="track-fill" style="width:${Math.max(0,Math.min(100,(values.oee || 0)*100))}%"></div><span class="target-marker" style="left:${target*100}%" title="Hedef ${pct(target)}"></span></div><div class="chart-value">${pct(values.oee)}</div></div>`).join('')}</div>` : `<div class="empty">Seçilen dönemde makine kaydı yok.</div>`}
        <div class="chart-legend"><span><i class="legend-dot"></i>Ürün çevrim süreleriyle ağırlıklandırılmış verim</span><span><i class="legend-target"></i>Tesis hedefi ${pct(target)}</span></div>
      </section>
      <section class="card chart-card"><h2 class="section-title">En çok zaman kaybettiren duruşlar</h2>
        ${reasonRows.length ? `<div class="chart-list">${reasonRows.map(([name, minutes]) => `<div class="chart-row"><div class="chart-label" title="${esc(name)}">${esc(name)}</div><div class="track"><div class="fill" style="width:${Math.min(100,minutes/maxReason*100)}%;background:linear-gradient(90deg,#ffb36b,#ef6c4d)"></div></div><div class="chart-value">${num(minutes)} dk</div></div>`).join('')}</div><p class="subtle reason-share">İlk ${Math.min(5,reasons.size)} neden toplam duruşun ${pct(reasonRows.reduce((sum,row)=>sum+row[1],0)/reasonTotal,1)}’ini oluşturuyor.</p>` : `<div class="empty">Bu dönemde duruş kaydı yok.</div>`}
      </section>
    </div>
    <div class="grid insight-shift-grid">
      <section class="card"><h2 class="section-title">Önce bunlara bakın</h2>${dashboardInsightsMarkup(selected,total,target)}</section>
      <section class="card"><div class="detail-card-head"><div><h2 class="section-title">Vardiya karşılaştırması</h2><p class="subtle">Aynı seçili dönem ve makine filtresi üzerinden.</p></div></div>${shiftComparisonMarkup(selected,target)}</section>
    </div>
    <section class="card"><div class="record-head"><div><h2 class="section-title" style="margin-bottom:3px">Son üretim bölümleri</h2><div class="subtle">Her satır, bir makine-vardiya içindeki tek bir ürün bölümüdür.</div></div><button class="btn btn-quiet btn-small" data-page="records">Tüm kayıtlar →</button></div>
      ${selected.length ? recordsTable(selected.slice(0,6), false) : `<div class="empty">Gösterilecek üretim bölümü yok.</div>`}
    </section>
    <div class="footer-note">OEE ölçümü, girilen üretim adetleri ve ideal çevrim süresi tanımlarının doğruluğuna bağlıdır.</div>`;
}
function kpiCard(label, value, color, foot) {
  const display = Number.isFinite(value) ? pct(value, 1) : '–';
  return `<article class="card kpi-card ${color}"><div class="kpi-label"><i class="kpi-dot"></i>${label}</div><div class="kpi-value">${display}</div><div class="kpi-foot">${esc(foot)}</div></article>`;
}

function entryMarkup() {
  const machines = state.refs.machines;
  const shifts = state.refs.shifts;
  if (!machines.length || !shifts.length || !state.refs.products.length) return `<div class="page-head"><div><h1>Vardiya girişi</h1><p>Önce ayarlardan makine, ürün ve vardiya tanımlayın.</p></div></div><div class="card empty"><b>Tanımlar eksik</b>Bu demo hesabında temel tanımlar hazır olmalıdır.</div>`;
  const defaults = state.entryDefaults;
  const machineId = defaults?.machineId === '' ? '' : (machines.find(machine => machine.id === defaults?.machineId)?.id || machines[0].id);
  const shiftId = shifts.find(shift => shift.id === defaults?.shiftId)?.id || shifts[0].id;
  const workDate = /^\d{4}-\d{2}-\d{2}$/.test(defaults?.workDate || '') ? defaults.workDate : todayLocal();
  const selectedProductId = state.refs.products.find(product => product.id === defaults?.productId)?.id || '';
  const plannedDefault = Number(defaults?.plannedMinutes) > 0 ? String(defaults.plannedMinutes) : '';
  const productOptions = state.refs.products.map(p => `<option value="${esc(p.id)}" ${p.id === selectedProductId ? 'selected' : ''}>${esc(p.code)} · ${esc(p.name)}</option>`).join('');
  const machineOptions = `<option value="" ${machineId === '' ? 'selected' : ''}>Makine seçin…</option>${machines.map(machine => `<option value="${esc(machine.id)}" ${machine.id === machineId ? 'selected' : ''}>${esc(machine.code)} · ${esc(machine.name)}</option>`).join('')}`;
  const shiftOptions = shifts.map(shift => `<option value="${esc(shift.id)}" ${shift.id === shiftId ? 'selected' : ''}>${esc(shift.name)} · ${num(shift.plannedMinutes)} dk</option>`).join('');
  const reasonOptions = `<option value="">Neden seçin</option>${state.refs.reasons.map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('')}`;
  const continuationNotice = defaults ? `<div class="notice entry-next-machine" id="entryContinuationNotice">Önceki giriş kaydedildi. ${machineId ? `Sıradaki makine: ${esc(machines.find(machine => machine.id === machineId)?.name || '')}; tarih ve vardiya korundu.` : 'Tüm makineler işlendi; yeni bir makine seçin.'}</div>` : '';
  return `
    <div class="page-head"><div><h1>Vardiya girişi</h1><p>Aynı vardiyada birden fazla ürün varsa süreyi ürün bölümlerine ayırın.</p></div><span class="badge">${esc(ROLE_LABEL[state.me.role] || state.me.role)} olarak giriş yaptınız</span></div>
    ${continuationNotice}
    <form id="entryForm" class="grid entry-layout" autocomplete="off">
      <section class="card">
        <h2 class="section-title">Vardiya</h2>
        <div class="settings-grid">
          <div class="field"><label for="runDate">Üretim tarihi</label><input class="input" type="date" id="runDate" max="${todayLocal()}" value="${workDate}" required></div>
          <div class="field"><label for="runMachine">Makine</label><select class="select" id="runMachine" required>${machineOptions}</select></div>
          <div class="field"><label for="runShift">Vardiya</label><select class="select" id="runShift">${shiftOptions}</select></div>
          <div class="field"><label>Giriş yetkisi</label><div class="inline-note"><span class="status-dot"></span><span>Operatörler ve vardiya sorumluları üretim bölümü girebilir. Yönetici tanımları yönetir.</span></div></div>
        </div>
        <div class="capacity-box" id="capacityBox"><div><b id="capacityText">Vardiya kapasitesi hesaplanıyor…</b><div class="capacity-bar"><i id="capacityFill" style="width:0%"></i></div></div><div id="capacityMeta">Kayıtlı: 0 dk · Yeni: 0 dk</div></div>
      </section>
      <aside class="card entry-preview-card" id="entryPreview"><h2 class="section-title">Bu vardiya</h2><div class="empty">Bilgileri girdikçe OEE ve süre dağılımı burada hesaplanır.</div></aside>
      <section class="card span-2">
        <div class="record-head"><div><h2 class="section-title" style="margin-bottom:4px">Ürün bölümleri</h2><div class="subtle">Her ürün için adet, fire, planlı süre ve duruşları girin. İdeal hız ayarı otomatik uygulanır.</div></div><button class="btn btn-quiet btn-small" type="button" id="addSection">＋ Ürün bölümü</button></div>
        <div id="sectionsWrap" class="section-grid">${sectionMarkup(productOptions, reasonOptions, selectedProductId, plannedDefault)}</div>
        <div id="entryError"></div>
        <div style="display:flex;justify-content:flex-end;margin-top:16px"><button class="btn btn-primary" type="submit" id="saveRun">Vardiyayı kaydet <span>→</span></button></div>
      </section>
    </form>
    <div class="footer-note">Kaydetme sırasında vardiya kapasitesi ve ideal çevrim süresi sunucuda yeniden doğrulanır. Her ürün bölümünde net sürenin %110’una kadar tolerans vardır; %100 üzeri performans uyarı verir ve kırpılmaz.</div>`;
}
function sectionMarkup(productOptions, reasonOptions, defaultProductId = '', defaultPlannedMinutes = '') {
  const defaultUnit = state.refs.products.find(product => product.id === defaultProductId)?.unit || state.refs.products[0]?.unit || 'adet';
  return `<article class="section-form" data-section>
    <div class="section-form-head"><b>Ürün bölümü</b><button type="button" class="icon-button" data-remove-section title="Bölümü kaldır">×</button></div>
    <div class="field"><label>Ürün</label><select class="select" data-product required><option value="" ${defaultProductId ? '' : 'selected'}>Ürün seçin</option>${productOptions}</select><div class="rate-hint" data-rate-hint>Makine seçildiğinde ideal hız gösterilir.</div></div>
    <div class="section-fields">
      <div class="field"><label>Planlı dakika</label><input class="input" data-planned type="number" min="0.1" step="0.1" value="${esc(defaultPlannedMinutes)}" placeholder="Örn. 240" required><small class="field-hint">Bu ürüne ayrılan üretim süresi.</small></div>
      <div class="field"><label>Toplam ${esc(defaultUnit)}</label><input class="input" data-total type="number" min="0" step="1" placeholder="0" required><small class="field-hint">İyi ürün + fire toplamı.</small></div>
      <div class="field"><label>Fire / hatalı</label><input class="input" data-scrap type="number" min="0" step="1" value="0" required><small class="field-hint">Toplam adedin içinden.</small></div>
    </div>
    <div class="field" style="margin-top:7px"><label>Not (isteğe bağlı)</label><input class="input" data-note maxlength="1000" placeholder="Kısa açıklama"></div>
    <div class="downtime-block"><div class="downtime-head"><span>DURUŞ NEDENLERİ</span><button class="btn btn-quiet btn-small" type="button" data-add-downtime>＋ Duruş ekle</button></div><div class="downtime-list">${downtimeMarkup(reasonOptions)}</div></div>
  </article>`;
}
function downtimeMarkup(reasonOptions) {
  return `<div class="downtime-row"><select class="select" data-reason>${reasonOptions}</select><input class="input" data-down-min type="number" min="0" step="0.1" placeholder="dk"><button class="icon-button" type="button" data-remove-down title="Duruşu kaldır">×</button></div>`;
}
function currentSlotRecords() {
  const date = document.getElementById('runDate')?.value;
  const machineId = document.getElementById('runMachine')?.value;
  const shiftId = document.getElementById('runShift')?.value;
  return state.records.filter(r => r.workDate === date && r.machineId === machineId && r.shiftId === shiftId);
}
function updateEntryHints() {
  const form = document.getElementById('entryForm');
  if (!form) return;
  const machineId = form.querySelector('#runMachine').value;
  form.querySelectorAll('[data-section]').forEach(section => {
    const productId = section.querySelector('[data-product]').value;
    const info = resolveIdeal(machineId, productId);
    const hint = section.querySelector('[data-rate-hint]');
    if (hint) hint.textContent = Number.isFinite(info.seconds) ? `${num(info.seconds,1)} sn/${state.refs.products.find(p=>p.id===productId)?.unit || 'adet'} · ${info.source}` : 'Bu makine–ürün için ideal süre tanımlı değil.';
    const product = state.refs.products.find(p => p.id === productId);
    const totalLabel = section.querySelector('.section-fields .field:nth-child(2) label');
    if (totalLabel) totalLabel.textContent = `Toplam ${product?.unit || 'adet'}`;
  });
  updateCapacity();
}
function entryOeeRing(value, target) {
  const colors = { good:'#16834b', warn:'#d28b16', bad:'#c24136', neutral:'#6b7280' };
  const ratio = Number(value), fill = Number.isFinite(ratio) ? Math.max(0,Math.min(1,ratio)) : 0;
  const radius = 39, circumference = 2 * Math.PI * radius;
  return `<div class="entry-oee-ring" role="img" aria-label="Tahmini OEE ${pct(value,1)}"><svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="${radius}" fill="none" stroke="#edf1f6" stroke-width="8"/><circle cx="50" cy="50" r="${radius}" fill="none" stroke="${colors[status(value,target)]}" stroke-width="8" stroke-linecap="round" stroke-dasharray="${circumference*fill} ${circumference}" transform="rotate(-90 50 50)"/></svg><div><b>${pct(value,1)}</b><small>Tahmini OEE</small></div></div>`;
}
function updateEntryPreview() {
  const form = document.getElementById('entryForm');
  const target = document.getElementById('entryPreview');
  if (!form || !target) return;
  const machineId = form.querySelector('#runMachine').value;
  const sections = [...form.querySelectorAll('[data-section]')].map(section => {
    const productId = section.querySelector('[data-product]').value;
    const plannedText = section.querySelector('[data-planned]').value;
    const plannedMinutes = Number(plannedText) || 0;
    const totalText = section.querySelector('[data-total]').value;
    const scrapText = section.querySelector('[data-scrap]').value;
    const totalUnits = Number(totalText) || 0;
    const scrapUnits = Number(scrapText) || 0;
    const idealCycleSecSnapshot = resolveIdeal(machineId, productId).seconds;
    const downtime = [...section.querySelectorAll('.downtime-row')].map(row => ({
      reasonId: row.querySelector('[data-reason]').value,
      minutes: Number(row.querySelector('[data-down-min]').value) || 0,
    }));
    return { productId, plannedText, plannedMinutes, totalText, totalUnits, scrapText, scrapUnits, idealCycleSecSnapshot, downtime };
  });
  const slotRows = currentSlotRecords();
  const complete = sections.filter(section => section.productId && section.plannedMinutes > 0 && section.totalText !== '' && Number.isFinite(section.idealCycleSecSnapshot));
  const previewRows = [...slotRows, ...complete.map(section => ({
    plannedMinutes: section.plannedMinutes, totalUnits: section.totalUnits, scrapUnits: section.scrapUnits,
    idealCycleSecSnapshot: section.idealCycleSecSnapshot, downtime: section.downtime.map(event => ({ minutes: event.minutes })),
  }))];
  if (!previewRows.length) {
    target.innerHTML = `<h2 class="section-title">Bu vardiya</h2><div class="empty">Ürün, süre ve adet girdikçe OEE ile kullanılabilirlik, performans ve kalite burada canlı hesaplanır.</div>`;
    return;
  }
  const values = calc(previewRows);
  const shift = state.refs.shifts.find(item => item.id === form.querySelector('#runShift').value);
  const capacity = Number(slotRows[0]?.capacityMinutesSnapshot || shift?.plannedMinutes || 0);
  const used = slotRows.reduce((sum,row) => sum + Number(row.plannedMinutes || 0),0);
  const newPlanned = sections.reduce((sum,section) => sum + section.plannedMinutes,0);
  const overCapacity = capacity > 0 && used + newPlanned > capacity + 0.01;
  const duplicateProducts = new Set();
  sections.forEach(section => { if (section.productId) duplicateProducts.add(section.productId); });
  const duplicateInForm = duplicateProducts.size !== sections.filter(section => section.productId).length;
  const existingProducts = new Set(slotRows.map(row => row.productId));
  const messages = [];
  if (duplicateInForm) messages.push(['error','Aynı ürünü iki bölüme yazmayın; aynı vardiyada tek bölümde birleştirin.']);
  if (sections.some(section => section.productId && existingProducts.has(section.productId))) messages.push(['error','Bu ürün için bu makine-vardiyada zaten kayıt var.']);
  if (sections.some(section => section.plannedText !== '' && section.plannedMinutes <= 0)) messages.push(['error','Planlı süre sıfırdan büyük olmalı.']);
  if (sections.some(section => section.totalText !== '' && (!Number.isSafeInteger(section.totalUnits) || section.totalUnits < 0))) messages.push(['error','Toplam üretim negatif olmayan tam sayı olmalı.']);
  if (sections.some(section => section.scrapText !== '' && (!Number.isSafeInteger(section.scrapUnits) || section.scrapUnits < 0))) messages.push(['error','Fire negatif olmayan tam sayı olmalı.']);
  if (sections.some(section => section.totalText !== '' && section.scrapUnits > section.totalUnits)) messages.push(['error','Fire adedi toplam üretim adedini aşamaz.']);
  if (sections.some(section => section.downtime.some(event => event.minutes < 0))) messages.push(['error','Duruş süresi negatif olamaz.']);
  if (sections.some(section => section.downtime.some(event => event.minutes > 0 && !event.reasonId))) messages.push(['error','Süre girilen her duruş için bir neden seçin.']);
  if (sections.some(section => section.plannedMinutes > 0 && section.downtime.reduce((sum,event) => sum + event.minutes,0) >= section.plannedMinutes)) messages.push(['error','Bir bölümde toplam duruş, o bölümün planlı süresinden kısa olmalı.']);
  if (sections.some(section => section.productId && section.idealCycleSecSnapshot > 0
    && section.totalUnits * section.idealCycleSecSnapshot / 60 > (section.plannedMinutes - section.downtime.reduce((sum,event) => sum + event.minutes,0)) * IDEAL_RUNTIME_TOLERANCE + 1e-9)) {
    messages.push(['error','İdeal süre, bölümün net çalışma süresinin %110’unu aşıyor. Adet, süre veya ideal çevrim hızını kontrol edin.']);
  }
  if (overCapacity) messages.push(['error',`Mevcut ve yeni bölümler vardiya kapasitesini ${num(used + newPlanned - capacity,1)} dk aşıyor.`]);
  if (sections.some(section => section.productId && !Number.isFinite(section.idealCycleSecSnapshot))) messages.push(['warn','Seçili makine–ürün için ideal çevrim süresi tanımlı değil; bu kayıt kaydedilemez.']);
  if (values.performance > 1.000001 || values.oee > 1.000001) messages.push(['warn','OEE veya performans %100’ü aşıyor. Kayıt sınırında %10 tolerans vardır; ölçü birimi, adet ve ideal çevrim tanımlarını kontrol edin. Oran otomatik kırpılmaz.']);
  const allComplete = sections.length > 0 && complete.length === sections.length;
  if (!allComplete) messages.unshift(['hint','Tüm bölümlere ürün, planlı süre ve toplam üretim girildiğinde önizleme tamamlanır.']);
  target.innerHTML = `<div class="entry-preview-head"><div><h2 class="section-title">Bu vardiya</h2><p class="subtle">${slotRows.length ? 'Mevcut kayıtlar ve tamamlanan bölümlerin toplamı' : 'Kaydetmeden önce canlı hesaplama'}</p></div><span class="badge ${status(values.oee)}">Hedef ${pct(currentOeeTarget())}</span></div>
    <div class="entry-preview-main">${entryOeeRing(values.oee,currentOeeTarget())}<div class="entry-preview-summary"><b>${num(values.good)} iyi ürün</b><span>${num(values.planned,1)} dk planlı · ${num(values.down,1)} dk duruş</span><small>${allComplete ? 'Tamamlanan girişin tahmini sonucu' : 'Kısmi önizleme; eksik alanlar hesaba katılmaz'}</small></div></div>
    <div class="entry-apq">${[['Kullanılabilirlik',values.availability,'#16834b'],['Performans',values.performance,'#d28b16'],['Kalite',values.quality,'#7c54be']].map(([label,value,color]) => `<div class="entry-apq-row"><span>${label}</span><div class="entry-apq-track"><i style="width:${Math.max(0,Math.min(100,(Number(value)||0)*100))}%;background:${color}"></i></div><b>${pct(value,1)}</b></div>`).join('')}</div>
    <div class="entry-preview-foot"><div><b>${num(values.total)}</b><span>Toplam üretim</span></div><div><b>${num(values.scrap)}</b><span>Fire toplamı</span></div><div><b>${num(values.idealGood,1)} dk</b><span>İyi ürün ideal süresi</span></div></div>
    <div class="entry-preview-messages">${messages.map(([tone,text]) => `<div class="entry-preview-message ${tone}">${esc(text)}</div>`).join('') || '<div class="entry-preview-message ok">Giriş tutarlı görünüyor. Kaydetmeden önce sunucu kapasite ve hız kurallarını yeniden doğrular.</div>'}</div>`;
}
function updateCapacity() {
  const form = document.getElementById('entryForm');
  if (!form) return;
  const slotRows = currentSlotRecords();
  const shift = state.refs.shifts.find(x => x.id === form.querySelector('#runShift').value);
  const capacity = Number(slotRows[0]?.capacityMinutesSnapshot || shift?.plannedMinutes || 0);
  const used = slotRows.reduce((sum, r) => sum + Number(r.plannedMinutes || 0), 0);
  const proposed = [...form.querySelectorAll('[data-planned]')].reduce((sum, input) => sum + (Number(input.value) || 0), 0);
  const total = used + proposed;
  const over = capacity > 0 && total > capacity + 0.01;
  const box = form.querySelector('#capacityBox');
  box.classList.toggle('over', over);
  form.querySelector('#capacityText').textContent = `Vardiya kapasitesi: ${num(capacity)} dk · kalan ${num(Math.max(0, capacity-total),1)} dk`;
  form.querySelector('#capacityMeta').textContent = `Kayıtlı: ${num(used,1)} dk · Yeni: ${num(proposed,1)} dk`;
  form.querySelector('#capacityFill').style.width = `${capacity > 0 ? Math.min(100, total/capacity*100) : 0}%`;
  updateEntryPreview();
}
function bindEntry(form) {
  const runFields = [form.querySelector('#runDate'), form.querySelector('#runMachine'), form.querySelector('#runShift')];
  runFields.forEach(field => field.addEventListener('change', updateEntryHints));
  form.querySelector('#sectionsWrap').addEventListener('input', updateCapacity);
  form.querySelector('#sectionsWrap').addEventListener('change', event => {
    if (event.target.matches('[data-product]')) updateEntryHints();
    else updateCapacity();
  });
  form.querySelector('#sectionsWrap').addEventListener('click', event => {
    const section = event.target.closest('[data-section]');
    if (event.target.closest('[data-add-downtime]') && section) {
      section.querySelector('.downtime-list').insertAdjacentHTML('beforeend', downtimeMarkup(`<option value="">Neden seçin</option>${state.refs.reasons.map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('')}`));
    }
    if (event.target.closest('[data-remove-down]')) event.target.closest('.downtime-row')?.remove();
    if (event.target.closest('[data-remove-section]')) {
      if (form.querySelectorAll('[data-section]').length <= 1) return toast('En az bir ürün bölümü kalmalı.', true);
      section?.remove();
    }
    updateEntryHints();
  });
  form.querySelector('#addSection').addEventListener('click', () => {
    if (form.querySelectorAll('[data-section]').length >= 30) return toast('Bir vardiyaya en fazla 30 bölüm eklenebilir.', true);
    const products = state.refs.products.map(p => `<option value="${esc(p.id)}">${esc(p.code)} · ${esc(p.name)}</option>`).join('');
    const reasons = `<option value="">Neden seçin</option>${state.refs.reasons.map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('')}`;
    form.querySelector('#sectionsWrap').insertAdjacentHTML('beforeend', sectionMarkup(products, reasons, ''));
    updateEntryHints();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.busy) return;
    const sectionEls = [...form.querySelectorAll('[data-section]')];
    const sections = sectionEls.map(section => ({
      productId: section.querySelector('[data-product]').value,
      plannedMinutes: section.querySelector('[data-planned]').value,
      totalUnits: section.querySelector('[data-total]').value,
      scrapUnits: section.querySelector('[data-scrap]').value,
      note: section.querySelector('[data-note]').value,
      downtime: [...section.querySelectorAll('.downtime-row')].map(row => ({ reasonId: row.querySelector('[data-reason]').value, minutes: row.querySelector('[data-down-min]').value })),
    }));
    const chosen = sections.map(x => x.productId).filter(Boolean);
    if (!form.querySelector('#runMachine').value) return showEntryError('Makine seçin.');
    if (new Set(chosen).size !== chosen.length) return showEntryError('Aynı ürünü bir vardiyada tek bölümde birleştirin.');
    if (sections.some(x => !x.productId || !(Number(x.plannedMinutes) > 0) || x.totalUnits === '')) return showEntryError('Her bölüm için ürün, planlı süre ve üretim adedini doldurun.');
    if (sections.some(x => Number(x.scrapUnits) > Number(x.totalUnits))) return showEntryError('Fire adedi toplam üretim adedini aşamaz.');
    const slotRows = currentSlotRecords();
    const existingProductIds = new Set(slotRows.map(r => r.productId));
    if (sections.some(x => existingProductIds.has(x.productId))) return showEntryError('Bu ürün için bu vardiyada zaten kayıt var.');
    state.busy = true;
    const saveButton = form.querySelector('#saveRun'); saveButton.disabled = true; saveButton.textContent = 'Kaydediliyor…';
    showEntryError('');
    const workDate = form.querySelector('#runDate').value;
    const machineId = form.querySelector('#runMachine').value;
    const shiftId = form.querySelector('#runShift').value;
    const currentMachineIndex = state.refs.machines.findIndex(machine => machine.id === machineId);
    const nextMachine = state.refs.machines[currentMachineIndex + 1] || null;
    const singleSection = sections.length === 1 ? sections[0] : null;
    try {
      const result = await api('/api/shift-runs', { method: 'POST', body: JSON.stringify({ workDate, machineId, shiftId, sections }) });
      await loadData();
      state.entryDefaults = { workDate, machineId: nextMachine?.id || '', shiftId,
        productId: singleSection?.productId || '', plannedMinutes: singleSection?.plannedMinutes || '' };
      state.busy = false;
      const nextPrompt = nextMachine ? ` Sıradaki makine: ${nextMachine.name}.` : ' Başka makine için seçimi yapın.';
      toast(`${result.sectionIds.length} ürün bölümü kaydedildi.${nextPrompt}`);
      renderPage();
    } catch (err) {
      state.busy = false;
      saveButton.disabled = false; saveButton.textContent = 'Vardiyayı kaydet →';
      showEntryError(err.message);
    }
  });
  updateEntryHints();
}
function showEntryError(message) {
  const el = document.getElementById('entryError');
  if (el) el.innerHTML = message ? `<div class="auth-error">${esc(message)}</div>` : '';
}

function editDowntimeMarkup(event = {}) {
  const reasons = `<option value="">Neden seçin</option>${state.refs.reasons.map(reason => `<option value="${esc(reason.id)}" ${reason.id === event.reasonId ? 'selected' : ''}>${esc(reason.name)}</option>`).join('')}`;
  return `<div class="review-down-row"><select class="select" data-edit-reason required>${reasons}</select><input class="input" type="number" min="0" step="0.1" data-edit-down-min value="${event.minutes == null ? '' : esc(event.minutes)}" placeholder="dk"><input class="input" maxlength="500" data-edit-down-note value="${esc(event.note || '')}" placeholder="Duruş notu"><button class="icon-button" type="button" data-remove-edit-down aria-label="Duruşu kaldır">×</button></div>`;
}
function reviewEditorMarkup(record) {
  const approved = record.reviewStatus === 'approved';
  const downtime = (record.downtime || []).map(editDowntimeMarkup).join('');
  return `<tr class="review-editor-row" id="reviewRow-${esc(record.id)}" hidden><td colspan="13"><form class="review-editor" data-review-form="${esc(record.id)}">
    <div class="review-editor-head"><div><b>${esc(record.productCode)} · ${esc(record.productName)}</b><div class="subtle">${formatDate(record.workDate)} · ${esc(record.machineName)} · ${esc(record.shiftName)} · kayıt sahibi: ${esc(record.createdByName)}</div></div><span class="badge neutral">İdeal snapshot: ${num(record.idealCycleSecSnapshot,1)} sn/${esc(record.unit)}</span></div>
    <div class="notice">Tarih, makine, vardiya, ürün ve ideal hız anlık görüntüsü sabittir. Düzenleme kaydedilince kayıt yeniden onay bekler.</div>
    <div class="review-fields"><label class="field"><span>Planlı süre (dk)</span><input class="input" type="number" min="0.1" max="1440" step="0.1" name="plannedMinutes" value="${esc(record.plannedMinutes)}" required></label>
      <label class="field"><span>Toplam üretim (${esc(record.unit)})</span><input class="input" type="number" min="0" step="1" name="totalUnits" value="${esc(record.totalUnits)}" required></label>
      <label class="field"><span>Fire (${esc(record.unit)})</span><input class="input" type="number" min="0" step="1" name="scrapUnits" value="${esc(record.scrapUnits)}" required></label>
      <label class="field review-note"><span>Üretim notu</span><input class="input" maxlength="1000" name="note" value="${esc(record.note || '')}" placeholder="İsteğe bağlı"></label></div>
    <div class="review-downtime"><div class="review-downtime-head"><b>Duruş nedenleri</b><button class="btn btn-quiet btn-small" type="button" data-add-edit-down>＋ Duruş ekle</button></div>
      <div class="review-down-list">${downtime || '<div class="subtle" data-no-downtime>Bu kayıtta duruş yok.</div>'}</div></div>
    <div class="review-actions"><button class="btn btn-primary" type="submit">Düzeltmeyi kaydet</button>${approved ? '<button class="btn btn-quiet" type="button" disabled>✓ Onaylandı</button>' : `<button class="btn btn-quiet" type="button" data-approve-record="${esc(record.id)}">Kaydı onayla</button>`}</div>
  </form></td></tr>`;
}
function recordArchiveMarkup(record) {
  return `<tr class="record-state-row" id="archiveRecordRow-${esc(record.id)}" hidden><td colspan="13"><form class="record-state-form" data-archive-record-form="${esc(record.id)}">
    <div class="inline-note"><span class="status-dot"></span><span>Arşivleme kaydı fiziksel olarak silmez: kaydı etkin listeden ve OEE hesaplarından çıkarır, bağlı duruşları ve tüm veriyi saklar. Yönetici daha sonra aynı kapasite içinde geri yükleyebilir.</span></div>
    <div class="record-state-fields"><label class="field"><span>Arşivleme nedeni (audit kaydına yazılır)</span><input class="input" name="reason" minlength="5" maxlength="500" required placeholder="Örn. mükerrer giriş, hatalı vardiya"></label>
      <label class="field"><span>Onay için <code>ARCHIVE_PRODUCTION_SECTION</code> yazın</span><input class="input" name="confirmation" autocomplete="off" spellcheck="false" required></label></div>
    <div class="record-state-actions"><button class="btn btn-quiet btn-small" type="button" data-close-record-state>Vazgeç</button><button class="btn btn-danger btn-small" type="submit" data-record-state-submit disabled>Arşivle</button></div>
  </form></td></tr>`;
}
function recordRestoreMarkup(record) {
  return `<tr class="record-state-row" id="restoreRecordRow-${esc(record.id)}" hidden><td colspan="13"><form class="record-state-form" data-restore-record-form="${esc(record.id)}">
    <div class="inline-note"><span class="status-dot"></span><span>${formatDate(record.archivedAt)} tarihinde arşivlendi · ${esc(record.archiveReason || 'Neden belirtilmemiş')}. Geri yükleme kaydı yeniden etkin listelere/OEE’ye alır ve vardiya kapasitesini tekrar kullanır.</span></div>
    <div class="record-state-fields"><label class="field"><span>Geri yükleme nedeni (audit kaydına yazılır)</span><input class="input" name="reason" minlength="5" maxlength="500" required placeholder="Geri yükleme gerekçesi"></label>
      <label class="field"><span>Onay için <code>RESTORE_PRODUCTION_SECTION</code> yazın</span><input class="input" name="confirmation" autocomplete="off" spellcheck="false" required></label></div>
    <div class="record-state-actions"><button class="btn btn-quiet btn-small" type="button" data-close-record-state>Vazgeç</button><button class="btn btn-primary btn-small" type="submit" data-record-state-submit disabled>Geri yükle</button></div>
  </form></td></tr>`;
}
function recordsTable(records, actions = true) {
  const canReview = hasRole('supervisor');
  const canManageArchives = hasRole('admin');
  return `<div class="table-wrap"><table class="data-table"><thead><tr><th>Tarih</th><th>Makine / hat</th><th>Vardiya</th><th>Ürün</th><th class="num">İdeal sn/birim</th><th class="num">Planlı dk</th><th class="num">Duruş dk</th><th>Duruş nedenleri</th><th class="num">Toplam</th><th class="num">Fire</th><th class="num">OEE</th><th>İnceleme</th><th>İşlem</th></tr></thead><tbody>
    ${records.map(record => {
      const values = calc([record]);
      const reasons = (record.downtime || []).map(x => `${x.reasonName} (${num(x.minutes,1)} dk)`).join(', ') || '–';
      const approved = record.reviewStatus === 'approved';
      const reviewState = record.isArchived
        ? `<span class="badge neutral">Arşivde</span><div class="subtle">${esc(record.archiveReason || '')}</div>`
        : `<span class="badge ${approved ? 'good' : 'warn'}">${approved ? 'Onaylandı' : 'Bekliyor'}</span>${approved ? `<div class="subtle">${esc(record.reviewedByName || '')}</div>` : ''}`;
      let action = '<span class="subtle">—</span>';
      if (actions && record.isArchived) action = canManageArchives
        ? `<button class="btn btn-primary btn-small" type="button" data-toggle-restore="${esc(record.id)}">Geri yükle</button>` : '<span class="subtle">Arşivde</span>';
      else if (actions) action = `${canReview ? `<button class="btn btn-quiet btn-small" type="button" data-toggle-review="${esc(record.id)}">İncele / düzelt</button>` : ''}${canManageArchives ? ` <button class="btn btn-danger btn-small" type="button" data-toggle-archive="${esc(record.id)}">Arşivle</button>` : ''}` || '<span class="subtle">Salt okunur</span>';
      const row = `<tr class="production-record-row"><td>${formatDate(record.workDate)}</td><td><b>${esc(record.machineCode)} · ${esc(record.machineName)}</b><div class="subtle">${esc(record.lineName || '')}</div></td><td>${esc(record.shiftName)}</td><td><b>${esc(record.productCode)}</b><div class="subtle">${esc(record.productName)}${record.isDemoData ? ' · <span class="badge neutral demo-row-badge">Örnek veri</span>' : ''}</div></td><td class="num">${num(record.idealCycleSecSnapshot,1)}</td><td class="num">${num(record.plannedMinutes,1)}</td><td class="num">${num(values.down,1)}</td><td style="max-width:230px;white-space:normal">${esc(reasons)}</td><td class="num">${num(record.totalUnits)}</td><td class="num">${num(record.scrapUnits)}</td><td class="num"><span class="badge ${status(values.oee)}">${pct(values.oee,1)}</span></td><td>${reviewState}</td><td>${action}</td></tr>`;
      return `${row}${canReview && actions && !record.isArchived ? reviewEditorMarkup(record) : ''}${canManageArchives && actions ? record.isArchived ? recordRestoreMarkup(record) : recordArchiveMarkup(record) : ''}`;
    }).join('')}
  </tbody></table></div>`;
}
function bindRecordTableInteractions(container) {
  if (!container) return;
  for (const [selector, rowPrefix] of [['[data-toggle-archive]', 'archiveRecordRow-'], ['[data-toggle-restore]', 'restoreRecordRow-']]) {
    container.querySelectorAll(selector).forEach(button => button.addEventListener('click', () => {
      const row = document.getElementById(`${rowPrefix}${button.dataset.toggleArchive || button.dataset.toggleRestore}`);
      if (row) row.hidden = !row.hidden;
    }));
  }
  container.querySelectorAll('[data-close-record-state]').forEach(button => button.addEventListener('click', () => {
    button.closest('.record-state-row')?.setAttribute('hidden', '');
  }));
  for (const [selector, action] of [['[data-archive-record-form]', 'archive'], ['[data-restore-record-form]', 'restore']]) {
    container.querySelectorAll(selector).forEach(form => {
      const button = form.querySelector('[data-record-state-submit]');
      const updateButton = () => {
        const fields = new FormData(form);
        button.disabled = String(fields.get('reason') || '').trim().length < 5
          || fields.get('confirmation') !== (action === 'archive' ? 'ARCHIVE_PRODUCTION_SECTION' : 'RESTORE_PRODUCTION_SECTION');
      };
      form.addEventListener('input', updateButton); form.addEventListener('change', updateButton);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        const fields = new FormData(form);
        const reason = String(fields.get('reason') || '').trim();
        const confirmation = fields.get('confirmation');
        if (reason.length < 5 || button.disabled) return;
        const recordId = form.dataset[ action === 'archive' ? 'archiveRecordForm' : 'restoreRecordForm' ];
        button.disabled = true; button.textContent = action === 'archive' ? 'Arşivleniyor…' : 'Geri yükleniyor…';
        try {
          await api(`/api/records/${encodeURIComponent(recordId)}/${action}`, {
            method: 'POST', body: JSON.stringify({ reason, confirmation }),
          });
          await loadData(); renderPage();
          toast(action === 'archive' ? 'Kayıt arşivlendi; üretim verisi korunuyor.' : 'Kayıt geri yüklendi ve etkin listelere alındı.');
        } catch (error) {
          button.disabled = false; button.textContent = action === 'archive' ? 'Arşivle' : 'Geri yükle';
          toast(error.message, true);
        }
      });
    });
  }
  container.querySelectorAll('[data-toggle-review]').forEach(button => button.addEventListener('click', () => {
    const row = document.getElementById(`reviewRow-${button.dataset.toggleReview}`);
    if (row) row.hidden = !row.hidden;
  }));
  container.querySelectorAll('[data-review-form]').forEach(form => {
    form.addEventListener('input', () => { form.dataset.dirty = 'true'; });
    form.addEventListener('change', () => { form.dataset.dirty = 'true'; });
    form.addEventListener('click', event => {
      if (event.target.closest('[data-add-edit-down]')) {
        form.querySelector('[data-no-downtime]')?.remove();
        form.querySelector('.review-down-list').insertAdjacentHTML('beforeend', editDowntimeMarkup());
        form.dataset.dirty = 'true';
      }
      if (event.target.closest('[data-remove-edit-down]')) {
        event.target.closest('.review-down-row')?.remove();
        const list = form.querySelector('.review-down-list');
        if (!list.querySelector('.review-down-row')) list.innerHTML = '<div class="subtle" data-no-downtime>Bu kayıtta duruş yok.</div>';
        form.dataset.dirty = 'true';
      }
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const downtime = [...form.querySelectorAll('.review-down-row')].map(row => ({
        reasonId: row.querySelector('[data-edit-reason]').value,
        minutes: row.querySelector('[data-edit-down-min]').value,
        note: row.querySelector('[data-edit-down-note]').value,
      }));
      const fields = new FormData(form);
      const payload = {
        plannedMinutes: fields.get('plannedMinutes'), totalUnits: fields.get('totalUnits'),
        scrapUnits: fields.get('scrapUnits'), note: fields.get('note'), downtime,
      };
      const save = form.querySelector('button[type=submit]'); save.disabled = true; save.textContent = 'Kaydediliyor…';
      try {
        await api(`/api/records/${encodeURIComponent(form.dataset.reviewForm)}`, { method: 'PATCH', body: JSON.stringify(payload) });
        await loadData(); renderPage(); toast('Düzeltme kaydedildi; kayıt yeniden onay bekliyor.');
      } catch (err) { save.disabled = false; save.textContent = 'Düzeltmeyi kaydet'; toast(err.message, true); }
    });
  });
  container.querySelectorAll('[data-approve-record]').forEach(button => button.addEventListener('click', async () => {
    const form = document.getElementById(`reviewRow-${button.dataset.approveRecord}`)?.querySelector('[data-review-form]');
    if (form?.dataset.dirty === 'true') return toast('Önce değişiklikleri kaydedin; sonra kaydı onaylayın.', true);
    button.disabled = true; button.textContent = 'Onaylanıyor…';
    try {
      await api(`/api/records/${encodeURIComponent(button.dataset.approveRecord)}/review`, { method: 'POST', body: JSON.stringify({}) });
      await loadData(); renderPage(); toast('Kayıt onaylandı.');
    } catch (err) { button.disabled = false; button.textContent = 'Kaydı onayla'; toast(err.message, true); }
  }));
}
function currentRecordSource() {
  return state.recordFilters.view === 'archived' && hasRole('admin') ? state.archivedRecords : state.records;
}
function recordFilterOptions() {
  const machines = new Map(), products = new Map();
  for (const record of currentRecordSource()) {
    if (record.machineId) machines.set(record.machineId, `${record.machineCode || ''} · ${record.machineName || ''}${record.lineName ? ` · ${record.lineName}` : ''}`.trim());
    if (record.productId) products.set(record.productId, `${record.productCode || ''} · ${record.productName || ''}`.trim());
  }
  if (!machines.size) for (const machine of state.refs?.machines || []) machines.set(machine.id, `${machine.code} · ${machine.name}${machine.lineName ? ` · ${machine.lineName}` : ''}`);
  if (!products.size) for (const product of state.refs?.products || []) products.set(product.id, `${product.code} · ${product.name}`);
  return {
    machines: [...machines].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label, 'tr')),
    products: [...products].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label, 'tr')),
  };
}
function recordFilterRows() {
  const filters = state.recordFilters;
  const from = filters.from, to = filters.to;
  if (from && to && from > to) return [];
  const query = filters.query.trim().toLocaleLowerCase('tr');
  return currentRecordSource().filter(record => {
    if (from && record.workDate < from) return false;
    if (to && record.workDate > to) return false;
    if (filters.machineId && record.machineId !== filters.machineId) return false;
    if (filters.productId && record.productId !== filters.productId) return false;
    if (filters.reviewStatus === 'pending' && record.reviewStatus === 'approved') return false;
    if (filters.reviewStatus === 'approved' && record.reviewStatus !== 'approved') return false;
    if (!query) return true;
    const searchable = [record.workDate, formatDate(record.workDate), record.machineCode, record.machineName,
      record.lineName, record.shiftName, record.productCode, record.productName, record.note,
      record.reviewStatus === 'approved' ? 'onaylandı approved' : 'bekliyor pending',
      ...(record.downtime || []).flatMap(item => [item.reasonName, item.note])].join(' ').toLocaleLowerCase('tr');
    return searchable.includes(query);
  });
}
function recordTableMarkup(rows) {
  if (rows.length) return recordsTable(rows);
  const sourceCount = currentRecordSource().length;
  const invalidRange = state.recordFilters.from && state.recordFilters.to && state.recordFilters.from > state.recordFilters.to;
  const archivedView = state.recordFilters.view === 'archived';
  const title = invalidRange ? 'Tarih aralığını kontrol edin' : sourceCount ? 'Eşleşen kayıt yok' : archivedView ? 'Arşivde kayıt yok' : 'Henüz kayıt yok';
  const detail = invalidRange ? 'Başlangıç tarihi bitiş tarihinden sonra olamaz.' : sourceCount ? 'Arama veya filtreleri değiştirin.'
    : archivedView ? 'Arşivlenen kayıtlar burada görünür; yöneticiler gerekçeyi inceleyip geri yükleyebilir.'
      : 'Vardiya girişi sekmesinden ilk üretim bölümünü ekleyin.';
  return `<div class="empty"><b>${title}</b>${detail}</div>`;
}
function applyRecordFilters() {
  const table = document.getElementById('recordTable');
  if (!table) return;
  const rows = recordFilterRows();
  table.innerHTML = recordTableMarkup(rows);
  const count = document.getElementById('recordVisibleCount');
  if (count) count.textContent = `${num(rows.length)} / ${num(currentRecordSource().length)} kayıt gösteriliyor`;
  bindRecordTableInteractions(table);
}
function recordsMarkup() {
  const pendingReviews = state.records.filter(record => record.reviewStatus !== 'approved').length;
  const importButton = hasRole('admin') ? `<label class="btn btn-quiet" for="importCsvInput">CSV içe aktar</label><input id="importCsvInput" type="file" accept=".csv,.txt,text/csv,text/plain" hidden>` : '';
  const filters = state.recordFilters;
  const options = recordFilterOptions();
  const visibleRecords = recordFilterRows();
  const visibleSourceCount = currentRecordSource().length;
  const archiveViewFilter = hasRole('admin') ? `<label class="field"><span>Kayıt görünümü</span><select class="select" id="recordView"><option value="active" ${filters.view !== 'archived' ? 'selected' : ''}>Etkin kayıtlar</option><option value="archived" ${filters.view === 'archived' ? 'selected' : ''}>Arşivlenmiş kayıtlar</option></select></label>` : '';
  return `<div class="page-head"><div><h1>Kayıtlar</h1><p>${state.records.length} etkin üretim bölümü · ${pendingReviews} kayıt inceleme bekliyor · arşivlenenler OEE hesaplarından çıkarılır.</p></div><div class="head-actions">${importButton}<button class="btn btn-primary" id="exportCsv">CSV dışa aktar</button></div></div>
    ${csvImportMarkup()}
    <section class="card records-card"><div class="records-filters">
      <label class="field"><span>Metin ara</span><input class="input" id="recordSearch" value="${esc(filters.query)}" placeholder="Makine, ürün, tarih, not…" autocomplete="off"></label>
      <label class="field"><span>Tarih başlangıç</span><input class="input" id="recordFrom" type="date" value="${esc(filters.from)}"></label>
      <label class="field"><span>Tarih bitiş</span><input class="input" id="recordTo" type="date" value="${esc(filters.to)}"></label>
      <label class="field"><span>Makine</span><select class="select" id="recordMachine"><option value="">Tüm makineler</option>${options.machines.map(option => `<option value="${esc(option.id)}" ${filters.machineId === option.id ? 'selected' : ''}>${esc(option.label)}</option>`).join('')}</select></label>
      <label class="field"><span>Ürün</span><select class="select" id="recordProduct"><option value="">Tüm ürünler</option>${options.products.map(option => `<option value="${esc(option.id)}" ${filters.productId === option.id ? 'selected' : ''}>${esc(option.label)}</option>`).join('')}</select></label>
      <label class="field"><span>İnceleme durumu</span><select class="select" id="recordReviewStatus"><option value="" ${!filters.reviewStatus ? 'selected' : ''}>Tümü</option><option value="pending" ${filters.reviewStatus === 'pending' ? 'selected' : ''}>İnceleme bekliyor</option><option value="approved" ${filters.reviewStatus === 'approved' ? 'selected' : ''}>Onaylandı</option></select></label>
      ${archiveViewFilter}
    </div><div class="record-filter-actions"><button class="btn btn-quiet btn-small" id="resetRecordFilters" type="button">Filtreleri temizle</button><span class="badge">${esc(state.me.siteName)}</span><span class="subtle" id="recordVisibleCount" aria-live="polite">${num(visibleRecords.length)} / ${num(visibleSourceCount)} kayıt gösteriliyor</span></div>
    <div id="recordTable">${recordTableMarkup(visibleRecords)}</div></section>`;
}
function csvCell(value) {
  let text = String(value ?? '');
  if (/^[\u0000-\u001F\u007F]/u.test(text) || /^[\u0000-\u0020\u007F\uFEFF]*[=+\-@]/u.test(text)) text = `'${text}`;
  return /[;"\r\n]/.test(text) ? `"${text.replace(/"/g,'""')}"` : text;
}
function exportCSV() {
  const headers = ['Tarih','Makine kodu','Makine','Hat','Vardiya','Vardiya kapasitesi dk','Ürün kodu','Ürün adı','Birim','İdeal sn/birim','Planlı dk','Duruş dk','Duruş detayları JSON','Toplam','Fire','Not','İnceleme durumu','Onaylayan','Onay zamanı'];
  const rows = state.records.map(r => [r.workDate,r.machineCode,r.machineName,r.lineName,r.shiftName,r.capacityMinutesSnapshot,r.productCode,r.productName,r.unit,r.idealCycleSecSnapshot,r.plannedMinutes,calc([r]).down,JSON.stringify((r.downtime||[]).map(d=>({reason:d.reasonName,minutes:d.minutes,note:d.note||''}))),r.totalUnits,r.scrapUnits,r.note,r.reviewStatus === 'approved' ? 'Onaylandı' : 'Bekliyor',r.reviewedByName || '',r.reviewedAt || '']);
  const cell = csvCell;
  const csv = '\ufeff' + [headers, ...rows].map(row => row.map(cell).join(';')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = `fabrika-lite-${todayLocal()}.csv`;
  document.body.appendChild(link); link.click(); setTimeout(() => { URL.revokeObjectURL(link.href); link.remove(); }, 1000);
  toast('CSV indiriliyor.');
}
function csvImportMarkup() {
  const job = state.csvImport;
  if (!job) return '';
  if (job.status === 'previewing' || job.status === 'committing') {
    return `<section class="card csv-import-panel"><div class="csv-import-head"><div><h2 class="section-title">${job.status === 'previewing' ? 'CSV önizlemesi hazırlanıyor' : 'CSV içe aktarılıyor'}</h2><p class="subtle">${esc(job.name)} · dosya doğrulanıyor; kayıtlar henüz değiştirilmedi.</p></div><span class="badge">${job.status === 'previewing' ? 'Önizleme' : 'Kaydediliyor…'}</span></div><div class="inline-note"><span class="status-dot"></span><span>Önizleme veritabanına yazılmaz. Önizleme tamamlanınca aktarılacak satırları ve olası hataları inceleyebilirsiniz.</span></div></section>`;
  }
  if (job.error) {
    return `<section class="card csv-import-panel"><div class="csv-import-head"><div><h2 class="section-title">CSV içe aktarılamadı</h2><p class="subtle">${esc(job.name || 'Dosya')}</p></div><button class="btn btn-quiet btn-small" type="button" data-csv-import-cancel>Kapat</button></div><div class="auth-error">${esc(job.error)}</div></section>`;
  }
  const result = job.status === 'complete' ? job.result : job.preview;
  if (!result) return '';
  const created = result.newDefinitions || {};
  const errors = result.errors || [];
  const title = job.status === 'complete' ? 'CSV içe aktarma tamamlandı' : 'CSV içe aktarma önizlemesi';
  const details = errors.length ? `<details class="csv-import-errors"><summary>${num(result.invalidRows)} hatalı satır · örnekleri göster</summary><ul>${errors.map(item => `<li><b>Satır ${num(item.row)}:</b> ${esc(item.message)}</li>`).join('')}</ul>${result.errorsTruncated ? `<p class="subtle">${num(result.errorsTruncated)} ek hata bu listede gösterilmiyor.</p>` : ''}</details>` : '';
  const partial = result.invalidRows > 0 && job.status !== 'complete'
    ? `<label class="csv-import-partial"><input id="csvImportSkipInvalid" type="checkbox"> Hatalı satırları atla; geçerli ${num(result.importedRows)} satırı ve yeni tanımları içe aktar.</label>` : '';
  const controls = job.status === 'complete'
    ? `<button class="btn btn-primary" type="button" data-csv-import-cancel>Kapat</button>`
    : `<div class="csv-import-actions"><button class="btn btn-quiet" type="button" data-csv-import-cancel>Vazgeç</button><button class="btn btn-primary" type="button" data-csv-import-commit ${result.importedRows < 1 || result.invalidRows > 0 ? 'disabled' : ''}>${result.importedRows > 0 ? `${num(result.importedRows)} satırı içe aktar` : 'Aktarılacak yeni satır yok'}</button></div>`;
  const message = job.status === 'complete'
    ? `<div class="notice">${num(result.importedRows)} satır içe aktarıldı · ${num(result.duplicateRows)} yinelenen satır atlandı · ${num(result.invalidRows)} geçersiz satır atlandı.</div>`
    : `<div class="notice">Önizleme veritabanına yazılmadı. ${num(result.importedRows)} satır eklenebilir · ${num(result.duplicateRows)} yinelenen satır zaten mevcut · ${num(result.invalidRows)} geçersiz satır.</div>`;
  return `<section class="card csv-import-panel"><div class="csv-import-head"><div><h2 class="section-title">${title}</h2><p class="subtle">${esc(job.name)} · yalnızca bu tesise ait tanım ve üretim kayıtları değerlendirilir.</p></div><span class="badge ${result.invalidRows ? 'warn' : 'good'}">${job.status === 'complete' ? 'Tamamlandı' : 'Önizleme'}</span></div>
    ${message}<div class="csv-import-stats"><div><b>${num(result.totalRows)}</b><span>CSV satırı</span></div><div><b>${num(result.importedRows)}</b><span>${job.status === 'complete' ? 'eklendi' : 'eklenebilir'}</span></div><div><b>${num(result.duplicateRows)}</b><span>yinelenen</span></div><div><b>${num(result.invalidRows)}</b><span>geçersiz</span></div></div>
    <p class="subtle csv-import-definitions">Yeni tanımlar (makine / ürün / vardiya / duruş nedeni): <b>${num(created.machines)} / ${num(created.products)} / ${num(created.shifts)} / ${num(created.reasons)}</b>. Bu içe aktarma mevcut geçmiş tanımları veya ideal hız snapshot’larını değiştirmez.</p>
    ${details}${partial}${controls}</section>`;
}
async function beginCsvImport(input) {
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (file.size > 900_000) {
    state.csvImport = { name: file.name, error: 'CSV dosyası en fazla 900 KB olabilir.' };
    return renderPage();
  }
  state.csvImport = { name: file.name, status: 'previewing', csv: '' };
  renderPage();
  try {
    const csv = await file.text();
    if (!csv.trim()) throw new Error('CSV dosyası boş.');
    state.csvImport.csv = csv;
    const preview = await api('/api/import/csv', { method: 'POST', body: JSON.stringify({ csv, dryRun: true }) });
    state.csvImport.preview = preview;
    state.csvImport.status = 'ready';
  } catch (error) {
    state.csvImport.error = error.message || 'CSV önizlemesi başarısız oldu.';
    state.csvImport.status = 'error';
  }
  renderPage();
}
async function commitCsvImport() {
  const job = state.csvImport;
  if (!job?.csv || !job.preview?.importedRows) return;
  if (job.preview.invalidRows > 0 && !document.getElementById('csvImportSkipInvalid')?.checked) {
    return toast('Devam etmeden önce geçersiz satırları atlamayı onaylayın.', true);
  }
  job.status = 'committing'; renderPage();
  try {
    const result = await api('/api/import/csv', { method: 'POST', body: JSON.stringify({ csv: job.csv, dryRun: false }) });
    job.result = result; job.status = 'complete'; job.csv = '';
    await loadData();
    renderPage();
    toast(`${num(result.importedRows)} CSV satırı içe aktarıldı; ${num(result.invalidRows + result.duplicateRows)} satır atlandı.`);
  } catch (error) {
    job.error = error.message || 'CSV içe aktarma başarısız oldu.';
    job.status = 'error'; renderPage();
  }
}

function siteManagementMarkup(editable) {
  if (!editable) return '';
  const rows = state.sites.map(site => `<tr><td><b>${esc(site.name)}</b>${site.id === state.me.siteId ? '<div class="subtle">Şu anki tesis</div>' : ''}</td><td>${esc(industryLabel(site.industryTemplate))}</td><td class="num">${num(site.machineCount)}</td><td class="num">${num(site.userCount)}</td><td>${site.active ? '<span class="badge good">Etkin</span>' : '<span class="badge neutral">Pasif</span>'}</td></tr>`).join('');
  return `<section class="card span-2 site-admin-card"><div class="user-admin-head"><div><h2 class="section-title">Firma tesisleri</h2><p class="subtle">Yeni tesis, başlangıç makinesi, üç vardiya ve standart duruş nedenleriyle oluşturulur.</p></div><span class="badge">${state.sites.length} tesis</span></div>
    <div class="table-wrap"><table class="data-table"><thead><tr><th>Tesis</th><th>Profil</th><th class="num">Makine</th><th class="num">Kullanıcı</th><th>Durum</th></tr></thead><tbody>${rows || '<tr><td colspan="5">Tesis bulunamadı.</td></tr>'}</tbody></table></div>
    <form id="siteForm" class="site-form"><h3>Firma için tesis ekle</h3><div class="site-form-grid">
      <label class="field"><span>Tesis adı</span><input class="input" name="name" required minlength="2" maxlength="150" placeholder="Örn. Ankara Tesisi"></label>
      <label class="field"><span>Üretim profili</span><select class="select" name="industryTemplate"><option value="mixed_discrete">Ayrık üretim (karma)</option><option value="plastics">Plastik</option><option value="packaging">Ambalaj</option><option value="cnc_metal">CNC / metal işleme</option><option value="general">Genel üretim</option></select></label>
      <label class="field"><span>Saat dilimi</span><input class="input" name="timezone" value="${esc(state.me.timezone || 'Europe/Istanbul')}" required maxlength="80"></label>
      <label class="field"><span>İlk makine kodu</span><input class="input" name="machineCode" required minlength="2" maxlength="30" placeholder="PRES-01"></label>
      <label class="field"><span>İlk makine adı</span><input class="input" name="machineName" required minlength="2" maxlength="150" placeholder="Pres 01"></label>
      <label class="field"><span>Hat / bölüm (isteğe bağlı)</span><input class="input" name="lineName" maxlength="100" placeholder="Şekillendirme"></label>
    </div><button class="btn btn-primary" type="submit">Tesis oluştur →</button><p class="subtle">Sizi yeni tesise yönetici olarak atar; ürün kataloğu firma genelinde paylaşılır.</p></form>
  </section>`;
}

function userManagementMarkup(editable) {
  if (!editable) return `<section class="card span-2"><h2 class="section-title">Kullanıcı yönetimi</h2><p class="subtle">Kullanıcıları ve davetleri yalnızca firma yöneticisi yönetebilir.</p></section>`;
  const userRows = state.users.map(user => `<tr><td><b>${esc(user.name)}</b><div class="subtle">${esc(user.email)}</div></td><td><span class="badge">${esc(ROLE_LABEL[user.role] || user.role)}</span></td><td>${esc(user.machineName || 'Tüm makineler')}</td><td><span class="badge ${user.active ? 'good' : 'neutral'}">${user.active ? 'Etkin' : 'Pasif'}</span></td><td><button class="btn btn-danger btn-small" type="button" data-revoke-membership="${esc(user.assignmentId)}">Erişimi kaldır</button></td></tr>`).join('');
  const inviteRows = state.invitations.map(invite => `<tr><td>${esc(invite.email)}</td><td>${esc(ROLE_LABEL[invite.role] || invite.role)}</td><td>${esc(state.refs.machines.find(machine => machine.id === invite.machineId)?.name || (invite.machineId ? 'Makine kapsamı' : 'Tüm makineler'))}</td><td>${formatDate(String(invite.expiresAt).slice(0,10))}</td><td><button class="btn btn-quiet btn-small" type="button" data-resend-invite="${esc(invite.id)}">Yeniden gönder</button> <button class="btn btn-danger btn-small" type="button" data-revoke-invite="${esc(invite.id)}">İptal et</button></td></tr>`).join('');
  const machineOptions = `<option value="">Tüm makineler</option>${state.refs.machines.map(machine => `<option value="${esc(machine.id)}">${esc(machine.code)} · ${esc(machine.name)}</option>`).join('')}`;
  const organizationUserOptions = `<option value="">Firma kullanıcısı seçin</option>${state.organizationUsers.map(user => `<option value="${esc(user.id)}">${esc(user.name)} · ${esc(user.email)}</option>`).join('')}`;
  return `<section class="card span-2 user-admin-card"><div class="user-admin-head"><div><h2 class="section-title">Kullanıcılar ve davetler</h2><p class="subtle">Bu tesis için erişimleri yönetin. Yeni kişiler için davet bağlantısı oluşturun.</p></div><span class="badge">${state.users.length} rol ataması</span></div>
    <div class="grid user-admin-grid"><div class="user-admin-left"><form id="inviteForm" class="invite-form"><h3>Yeni kullanıcı davet et</h3>
      <label class="field"><span>E-posta</span><input class="input" type="email" name="email" maxlength="200" required placeholder="kisi@firma.com"></label>
      <div class="invite-form-row"><label class="field"><span>Rol</span><select class="select" name="role" required><option value="operator">Operatör</option><option value="supervisor">Vardiya sorumlusu</option><option value="viewer">Görüntüleyici</option></select></label>
      <label class="field"><span>Makine erişimi</span><select class="select" name="machineId">${machineOptions}</select></label></div>
      <button class="btn btn-primary" type="submit">Davet oluştur ve e-postayla gönder</button>
      <p class="subtle">Davet 72 saat geçerlidir. E-posta gönderimi yapılandırılmışsa otomatik iletilir; yerel prototipte bağlantıyı güvenli kanaldan paylaşın. Davet edilen kişi mevcut hesabını güvenli biçimde bağlayabilir.</p>
      ${state.inviteUrl ? `<div class="invite-link-box"><label for="inviteLink">Yeni davet bağlantısı</label><div><input class="input" id="inviteLink" value="${esc(state.inviteUrl)}" readonly><button class="btn btn-quiet" type="button" id="copyInvite">Kopyala</button></div></div>` : ''}
    </form><form id="membershipForm" class="invite-form"><h3>Mevcut firma kullanıcısını ekle</h3>
      <label class="field"><span>Kullanıcı</span><select class="select" name="userId" required>${organizationUserOptions}</select></label>
      <div class="invite-form-row"><label class="field"><span>Rol</span><select class="select" name="role" required><option value="operator">Operatör</option><option value="supervisor">Vardiya sorumlusu</option><option value="viewer">Görüntüleyici</option><option value="admin">Yönetici</option></select></label>
      <label class="field"><span>Makine erişimi</span><select class="select" name="machineId">${machineOptions}</select></label></div>
      <button class="btn btn-quiet" type="submit">Tesise ata</button><p class="subtle">Yalnızca aynı firma hesabı olan kullanıcılar eklenebilir.</p>
    </form></div><div class="user-lists"><h3>Mevcut tesis erişimleri</h3>
      <div class="table-wrap"><table class="data-table"><thead><tr><th>Kullanıcı</th><th>Rol</th><th>Makine kapsamı</th><th>Durum</th><th></th></tr></thead><tbody>${userRows || '<tr><td colspan="5">Kullanıcı bulunamadı.</td></tr>'}</tbody></table></div>
      <h3 style="margin-top:20px">Bekleyen davetler</h3><div class="table-wrap"><table class="data-table"><thead><tr><th>E-posta</th><th>Rol</th><th>Makine kapsamı</th><th>Son tarih</th><th></th></tr></thead><tbody>${inviteRows || '<tr><td colspan="5">Bekleyen davet yok.</td></tr>'}</tbody></table></div>
    </div></div></section>`;
}

function definitionStatusBadge(active) {
  return `<span class="badge ${active ? 'good' : 'neutral'}">${active ? 'Etkin' : 'Pasif'}</span>`;
}
function definitionActions(type, item) {
  return `<div class="definition-actions"><button class="btn btn-quiet btn-small" type="button" data-definition-edit="${type}" data-definition-id="${esc(item.id)}">Düzenle</button>
    <button class="btn ${item.active ? 'btn-danger' : 'btn-quiet'} btn-small" type="button" data-definition-toggle="${type}" data-definition-id="${esc(item.id)}">${item.active ? 'Pasifleştir' : 'Etkinleştir'}</button></div>`;
}
function definitionPanel(type) {
  const items = state.definitions?.[type] || [];
  let title = '', description = '', fields = '', headings = '', rows = '';
  if (type === 'machines') {
    title = 'Makineler'; description = 'Makine kodu üretim kaydı oluştuktan sonra sabitlenir; makine pasifleştirilse bile geçmiş kayıtlar korunur.';
    fields = `<label class="field"><span>Kod</span><input class="input" name="code" required minlength="2" maxlength="30" pattern="[A-Za-z0-9_-]+" placeholder="PRES-02"></label>
      <label class="field"><span>Makine adı</span><input class="input" name="name" required minlength="2" maxlength="150" placeholder="Pres 02"></label>
      <label class="field"><span>Hat / bölüm</span><input class="input" name="lineName" maxlength="100" placeholder="Şekillendirme"></label>`;
    headings = '<th>Makine</th><th>Hat</th><th class="num">Kayıt</th><th>Durum</th><th></th>';
    rows = items.map(item => `<tr><td><b>${esc(item.code)}</b><div class="subtle">${esc(item.name)}</div></td><td>${esc(item.lineName || '—')}</td><td class="num">${num(item.usageCount)}</td><td>${definitionStatusBadge(item.active)}</td><td>${definitionActions(type,item)}</td></tr>`).join('');
  } else if (type === 'products') {
    title = 'Ürün kataloğu'; description = 'Ürünler firma genelinde ortaktır. Kayıtlı ürünün kodu ve ölçü birimi kilitlenir; ideal süre değişikliği geçmiş OEE’yi etkilemez.';
    fields = `<label class="field"><span>Kod</span><input class="input" name="code" required minlength="2" maxlength="30" pattern="[A-Za-z0-9_-]+" placeholder="PR-002"></label>
      <label class="field"><span>Ürün adı</span><input class="input" name="name" required minlength="2" maxlength="150" placeholder="Yeni ürün"></label>
      <label class="field"><span>Ölçü birimi</span><input class="input" name="unit" required maxlength="20" placeholder="adet, kutu, kg"></label>
      <label class="field"><span>Varsayılan ideal çevrim (sn/birim)</span><input class="input" name="defaultIdealCycleSec" type="number" min="0.1" max="86400" step="0.1" required placeholder="Örn. 4,2"></label>`;
    headings = '<th>Ürün</th><th>Birim</th><th class="num">İdeal sn/birim</th><th class="num">Kayıt</th><th>Durum</th><th></th>';
    rows = items.map(item => `<tr><td><b>${esc(item.code)}</b><div class="subtle">${esc(item.name)}</div></td><td>${esc(item.unit)}</td><td class="num">${num(item.defaultIdealCycleSec,1)}</td><td class="num">${num(item.usageCount)}</td><td>${definitionStatusBadge(item.active)}</td><td>${definitionActions(type,item)}</td></tr>`).join('');
  } else if (type === 'shifts') {
    title = 'Vardiyalar'; description = 'Süre değişikliği yalnızca yeni kayıtların kapasitesini etkiler; eski vardiya kapasitesi snapshot’ı korunur.';
    fields = `<label class="field"><span>Vardiya adı</span><input class="input" name="name" required minlength="2" maxlength="100" placeholder="Hafta sonu"></label>
      <label class="field"><span>Planlı süre (dakika)</span><input class="input" name="plannedMinutes" type="number" min="0.1" max="1440" step="0.1" required value="450"></label>
      <label class="field"><span>Başlangıç saati (isteğe bağlı)</span><input class="input" name="startTime" type="time"></label>
      <label class="field"><span>Bitiş saati (isteğe bağlı)</span><input class="input" name="endTime" type="time"></label>
      <label class="field definition-checkbox"><input type="checkbox" name="crossesMidnight"><span>Gece yarısını geçer</span></label>`;
    headings = '<th>Vardiya</th><th class="num">Planlı dk</th><th>Saatler</th><th class="num">Kayıt</th><th>Durum</th><th></th>';
    rows = items.map(item => `<tr><td><b>${esc(item.name)}</b></td><td class="num">${num(item.plannedMinutes,1)}</td><td>${item.startTime && item.endTime ? `${esc(item.startTime)}–${esc(item.endTime)}${item.crossesMidnight ? ' (+1 gün)' : ''}` : '—'}</td><td class="num">${num(item.usageCount)}</td><td>${definitionStatusBadge(item.active)}</td><td>${definitionActions(type,item)}</td></tr>`).join('');
  } else {
    title = 'Duruş nedenleri'; description = 'Kullanılmış nedenler silinmez; pasifleştirme yalnızca yeni giriş seçeneklerinden kaldırır.';
    fields = '<label class="field"><span>Neden adı</span><input class="input" name="name" required minlength="2" maxlength="100" placeholder="Malzeme bekleme"></label>';
    headings = '<th>Duruş nedeni</th><th class="num">Kullanım</th><th>Durum</th><th></th>';
    rows = items.map(item => `<tr><td><b>${esc(item.name)}</b></td><td class="num">${num(item.usageCount)}</td><td>${definitionStatusBadge(item.active)}</td><td>${definitionActions(type,item)}</td></tr>`).join('');
  }
  const colspan = type === 'machines' ? 5 : (type === 'reasons' ? 4 : 6);
  return `<section class="definition-panel"><div class="definition-panel-head"><div><h3>${title}</h3><p class="subtle">${description}</p></div><span class="badge">${items.length} tanım</span></div>
    <form class="definition-form" data-definition-form="${type}"><div class="definition-form-fields">${fields}</div>
      <div class="definition-form-actions"><button class="btn btn-primary btn-small" type="submit" data-definition-submit>Tanım ekle</button><button class="btn btn-quiet btn-small" type="button" data-definition-cancel hidden>Vazgeç</button></div>
    </form>
    <div class="table-wrap definition-table"><table class="data-table"><thead><tr>${headings}</tr></thead><tbody>${rows || `<tr><td colspan="${colspan}">Henüz tanım yok.</td></tr>`}</tbody></table></div>
  </section>`;
}
function definitionsManagementMarkup(editable) {
  if (!editable) return '';
  return `<section class="card span-2 definitions-admin-card"><div class="user-admin-head"><div><h2 class="section-title">Ürün, makine ve vardiya tanımları</h2><p class="subtle">Tanımlar sunucu tarafında doğrulanır. Silme yerine pasifleştirme kullanılır; geçmiş üretim kayıtları ve audit izi korunur.</p></div></div>
    <div class="definition-grid">${definitionPanel('machines')}${definitionPanel('products')}${definitionPanel('shifts')}${definitionPanel('reasons')}</div>
  </section>`;
}

function resetDefinitionForm(form) {
  form.dataset.editId = '';
  form.reset();
  form.querySelectorAll('input').forEach(input => { input.disabled = false; });
  const submit = form.querySelector('[data-definition-submit]');
  const cancel = form.querySelector('[data-definition-cancel]');
  if (submit) { submit.disabled = false; submit.textContent = 'Tanım ekle'; }
  if (cancel) cancel.hidden = true;
}
function bindDefinitionManagement() {
  document.querySelectorAll('[data-definition-form]').forEach(form => {
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const type = form.dataset.definitionForm;
      const definitionId = form.dataset.editId;
      const payload = Object.fromEntries(new FormData(form).entries());
      if (type === 'shifts') payload.crossesMidnight = Boolean(form.querySelector('[name="crossesMidnight"]').checked);
      const submit = form.querySelector('[data-definition-submit]');
      submit.disabled = true; submit.textContent = definitionId ? 'Kaydediliyor…' : 'Ekleniyor…';
      try {
        const url = definitionId ? `/api/definitions/${type}/${encodeURIComponent(definitionId)}` : `/api/definitions/${type}`;
        await api(url, { method: definitionId ? 'PATCH' : 'POST', body: JSON.stringify(payload) });
        await loadData(); renderPage(); toast(definitionId ? 'Tanım güncellendi.' : 'Yeni tanım eklendi.');
      } catch (err) {
        submit.disabled = false; submit.textContent = definitionId ? 'Değişiklikleri kaydet' : 'Tanım ekle';
        toast(err.message, true);
      }
    });
    form.querySelector('[data-definition-cancel]')?.addEventListener('click', () => resetDefinitionForm(form));
  });
  document.querySelectorAll('[data-definition-edit]').forEach(button => button.addEventListener('click', () => {
    const type = button.dataset.definitionEdit;
    const item = (state.definitions?.[type] || []).find(row => row.id === button.dataset.definitionId);
    const form = [...document.querySelectorAll('[data-definition-form]')].find(row => row.dataset.definitionForm === type);
    if (!item || !form) return;
    form.dataset.editId = item.id;
    form.querySelectorAll('[name]').forEach(input => {
      const value = item[input.name];
      if (input.type === 'checkbox') input.checked = Boolean(Number(value));
      else input.value = value ?? '';
    });
    form.querySelectorAll('input').forEach(input => { input.disabled = false; });
    if (Number(item.usageCount) > 0 && type === 'machines') form.querySelector('[name="code"]').disabled = true;
    if (Number(item.usageCount) > 0 && type === 'products') {
      form.querySelector('[name="code"]').disabled = true;
      form.querySelector('[name="unit"]').disabled = true;
    }
    const submit = form.querySelector('[data-definition-submit]');
    const cancel = form.querySelector('[data-definition-cancel]');
    submit.textContent = 'Değişiklikleri kaydet'; cancel.hidden = false;
    form.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    form.querySelector('[name="name"]')?.focus({ preventScroll: true });
  }));
  document.querySelectorAll('[data-definition-toggle]').forEach(button => button.addEventListener('click', async () => {
    const type = button.dataset.definitionToggle;
    const item = (state.definitions?.[type] || []).find(row => row.id === button.dataset.definitionId);
    if (!item) return;
    const originalLabel = button.textContent;
    button.disabled = true; button.textContent = 'Güncelleniyor…';
    try {
      await api(`/api/definitions/${type}/${encodeURIComponent(item.id)}`, { method: 'PATCH', body: JSON.stringify({ active: !item.active }) });
      await loadData(); renderPage(); toast(item.active ? 'Tanım pasifleştirildi; geçmiş kayıtlar korundu.' : 'Tanım yeniden etkinleştirildi.');
    } catch (err) { button.disabled = false; button.textContent = originalLabel; toast(err.message, true); }
  }));
}
function mfaManagementMarkup() {
  const status = state.mfaStatus || { enabled: false, remainingRecoveryCodes: 0 };
  let content = '';
  if (state.mfaRecoveryCodes?.length) {
    content = `<div class="notice">Bu kurtarma kodları yalnızca şimdi gösterilir. Her kod bir kez kullanılabilir; güvenli bir yere kaydedin.</div>
      <div class="mfa-recovery-codes">${state.mfaRecoveryCodes.map(code => `<code>${esc(code)}</code>`).join('')}</div>
      <button class="btn btn-primary" type="button" data-mfa-recovery-close>Kodları kaydettim</button>`;
  } else if (status.enabled) {
    content = `<div class="mfa-enabled"><span class="badge good">Etkin</span><span>${num(status.remainingRecoveryCodes)} kullanılmamış kurtarma kodu kaldı.</span></div>
      <form id="mfaDisableForm" class="mfa-form"><label class="field"><span>Mevcut parola</span><input class="input" name="password" type="password" autocomplete="current-password" required></label>
      <label class="field"><span>Authenticator veya kullanılmamış kurtarma kodu</span><input class="input" name="code" autocomplete="one-time-code" maxlength="40" required></label>
      <button class="btn btn-danger" type="submit">İki aşamalı doğrulamayı kapat</button></form>`;
  } else if (state.mfaSetup) {
    content = `<div class="notice">Authenticator uygulamasına bu anahtarı elle ekleyin. Kurulum kodu 10 dakika geçerlidir; etkinleştirme kodu istemeden MFA açılmaz.</div>
      <div class="mfa-secret"><small>Gizli kurulum anahtarı</small><code>${esc(state.mfaSetup.secret)}</code></div>
      <details class="mfa-uri"><summary>Authenticator bağlantı metnini göster</summary><code>${esc(state.mfaSetup.otpauthUrl)}</code></details>
      <form id="mfaEnableForm" class="mfa-form"><label class="field"><span>Uygulamadaki 6 haneli kod</span><input class="input" name="code" inputmode="numeric" autocomplete="one-time-code" minlength="6" maxlength="6" required></label>
      <button class="btn btn-primary" type="submit">Kodu doğrula ve MFA’yı etkinleştir</button></form>`;
  } else {
    content = `<p class="subtle">Girişte parolaya ek olarak authenticator kodu istenir. Cihazınıza erişemezseniz tek kullanımlık kurtarma kodlarını kullanabilirsiniz.</p>
      <form id="mfaSetupForm" class="mfa-form"><label class="field"><span>Mevcut parolanız</span><input class="input" name="password" type="password" autocomplete="current-password" required></label>
      <button class="btn btn-quiet" type="submit">İki aşamalı doğrulamayı kur</button></form>`;
  }
  return `<section class="card span-2 mfa-card"><div class="mfa-card-head"><div><h2 class="section-title">İki aşamalı doğrulama</h2><p class="subtle">Authenticator uygulaması ve tek kullanımlık kurtarma kodlarıyla hesabı koruyun.</p></div><span class="badge ${status.enabled ? 'good' : 'neutral'}">${status.enabled ? 'Etkin' : 'Kapalı'}</span></div>${content}</section>`;
}
const BACKUP_DATA_LABELS = {
  machines: 'Makineler', products: 'Ürünler', shifts: 'Vardiya tanımları', downtimeReasons: 'Duruş nedenleri',
  rates: 'Makine–ürün hızları', shiftRuns: 'Vardiya kayıtları', sections: 'Üretim bölümleri',
  downtimeEvents: 'Duruş detayları', auditLogs: 'Audit kayıtları',
};
function backupRestorePanelMarkup() {
  const job = state.backupRestore;
  if (!job) return '';
  if (job.status === 'checking' || job.status === 'restoring') {
    return `<div class="backup-progress"><b>${job.status === 'checking' ? 'Yedek doğrulanıyor…' : 'Eksik kayıtlar geri yükleniyor…'}</b><span class="subtle">${esc(job.name)} · mevcut veriler değiştirilmiyor veya silinmiyor.</span></div>`;
  }
  if (job.error) {
    return `<div class="backup-result backup-error"><div><b>Yedek işlenemedi</b><span>${esc(job.name || '')}</span></div><p class="auth-error">${esc(job.error)}</p><button class="btn btn-quiet btn-small" type="button" data-backup-cancel>Kapat</button></div>`;
  }
  const result = job.status === 'complete' ? job.result : job.preview;
  if (!result) return '';
  const labels = Object.entries(BACKUP_DATA_LABELS).map(([key, label]) => {
    const sourceCount = result.counts?.[key] || 0;
    const inserted = result.inserted?.[key] || 0;
    const duplicates = result.duplicates?.[key] || 0;
    return `<div class="backup-count-row"><span>${label}</span><b>${num(sourceCount)}</b><small>${job.status === 'complete' ? `${num(inserted)} eklendi · ${num(duplicates)} zaten vardı` : `${num(inserted)} eklenecek · ${num(duplicates)} aynı`}</small></div>`;
  }).join('');
  const completed = job.status === 'complete';
  const controls = completed
    ? `<button class="btn btn-primary" type="button" data-backup-cancel>Kapat</button>`
    : `<div class="backup-confirm"><label><input id="backupRestoreConfirm" type="checkbox"> Aynı firmaya ait bu yedeğin yalnızca eksik kayıtları ekleyeceğini; mevcut kayıtları, kullanıcı yetkilerini ve parolaları değiştirmeyeceğini anladım.</label><div class="backup-actions"><button class="btn btn-quiet" type="button" data-backup-cancel>Vazgeç</button><button class="btn btn-primary" type="button" data-backup-restore-apply disabled>${result.totalInserted > 0 ? `${num(result.totalInserted)} eksik kaydı geri yükle` : 'Geri yüklenecek eksik kayıt yok'}</button></div></div>`;
  const notice = completed
    ? `<div class="notice">Geri yükleme tamamlandı: ${num(result.totalInserted)} eksik kayıt eklendi, ${num(result.totalDuplicates)} kayıt zaten aynıydı.</div>`
    : `<div class="notice">Önizleme yalnızca doğrulama yaptı; henüz hiçbir kayıt değiştirilmedi. Firma ve tesis kimlikleri eşleşiyor.</div>`;
  return `<div class="backup-result"><div class="backup-result-head"><div><b>${completed ? 'Geri yükleme tamamlandı' : 'Yedek doğrulandı'}</b><span>${esc(job.name)} · ${esc(result.backup?.organizationName || '')} · ${esc(result.backup?.createdAt || '')}</span></div><span class="badge ${result.totalInserted ? 'warn' : 'good'}">${num(result.totalInserted)} eksik</span></div>
    ${notice}<div class="backup-counts">${labels}</div>${controls}</div>`;
}
function backupRestoreMarkup(editable) {
  if (!editable) return '';
  return `<section class="card span-2 backup-card"><div class="backup-card-head"><div><h2 class="section-title">Firma yedeği</h2><p class="subtle">İndirin, güvenli bir yerde saklayın veya aynı firmaya ait bir yedeği doğrulayıp geri yükleyin.</p></div><span class="badge">${esc(state.me.organizationName)}</span></div>
    <div class="backup-actions"><button class="btn btn-primary" id="downloadBackup" type="button">Yedek indir ↓</button><label class="btn btn-quiet" for="restoreBackupInput">Yedeği doğrula / geri yükle</label><input id="restoreBackupInput" type="file" accept=".json,application/json" hidden></div>
    <div class="inline-note backup-warning"><span class="status-dot"></span><span>Bu firma kapsamlı yedek parola hash’leri, oturumlar ve kullanıcı yetki atamalarını içermez. Geri yükleme yalnızca aynı firma kimliğinde eksik kayıtları ekler; var olanları değiştirmez/silmez ve kullanıcı erişimlerini geri vermez. Dosya verileri ve audit geçmişini içerdiğinden güvenli saklayın. Bu, sunucu/SQLite dosyası için zamanlanmış yedeğin yerine geçmez.</span></div>
    ${backupRestorePanelMarkup()}</section>`;
}
async function downloadOrganizationBackup() {
  const button = document.getElementById('downloadBackup');
  if (button) { button.disabled = true; button.textContent = 'Yedek hazırlanıyor…'; }
  try {
    const backup = await api('/api/backup/export');
    const blob = new Blob([JSON.stringify(backup)], { type: 'application/json;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `fabrika-lite-yedek-${todayLocal()}.json`;
    document.body.appendChild(link); link.click();
    setTimeout(() => { URL.revokeObjectURL(link.href); link.remove(); }, 1000);
    toast('Firma yedeği indirildi. Dosyayı güvenli bir yerde saklayın.');
  } catch (error) { toast(error.message || 'Yedek indirilemedi.', true); }
  finally {
    const current = document.getElementById('downloadBackup');
    if (current) { current.disabled = false; current.textContent = 'Yedek indir ↓'; }
  }
}
async function beginBackupRestore(input) {
  const file = input.files?.[0]; input.value = '';
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) {
    state.backupRestore = { name: file.name, error: 'Yedek dosyası en fazla 20 MB olabilir.' };
    return renderPage();
  }
  state.backupRestore = { name: file.name, status: 'checking', text: '' };
  renderPage();
  try {
    const text = await file.text();
    const preview = await api('/api/backup/restore/preview', { method: 'POST', body: text,
      headers: { 'Content-Type': 'application/vnd.fabrika-lite.backup' } });
    state.backupRestore.text = text;
    state.backupRestore.preview = preview;
    state.backupRestore.status = 'ready';
  } catch (error) {
    state.backupRestore.error = error.message || 'Yedek doğrulanamadı.';
    state.backupRestore.status = 'error';
  }
  renderPage();
}
async function applyBackupRestore() {
  const job = state.backupRestore;
  if (!job?.text || !job.preview?.totalInserted) return;
  if (!document.getElementById('backupRestoreConfirm')?.checked) return toast('Geri yüklemeden önce eksik kayıtları eklemeyi onaylayın.', true);
  job.status = 'restoring'; renderPage();
  try {
    const result = await api('/api/backup/restore', { method: 'POST', body: job.text,
      headers: { 'Content-Type': 'application/vnd.fabrika-lite.backup' } });
    job.result = result; job.status = 'complete'; job.text = '';
    renderPage();
    toast(`${num(result.totalInserted)} eksik kayıt güvenli biçimde geri yüklendi.`);
    try { await loadData(); renderPage(); }
    catch (refreshError) { toast(`Geri yükleme tamamlandı ancak görünüm yenilenemedi: ${refreshError.message}`, true); }
  } catch (error) {
    job.error = error.message || 'Yedek geri yüklenemedi.';
    job.status = 'error'; renderPage();
  }
}
function bindBackupManagement() {
  const download = document.getElementById('downloadBackup');
  if (download) download.addEventListener('click', downloadOrganizationBackup);
  const input = document.getElementById('restoreBackupInput');
  if (input) input.addEventListener('change', () => beginBackupRestore(input));
  document.querySelectorAll('[data-backup-cancel]').forEach(button => button.addEventListener('click', () => {
    state.backupRestore = null; renderPage();
  }));
  const confirm = document.getElementById('backupRestoreConfirm');
  if (confirm) confirm.addEventListener('change', () => {
    const button = document.querySelector('[data-backup-restore-apply]');
    if (button) button.disabled = !confirm.checked || !state.backupRestore?.preview?.totalInserted;
  });
  const apply = document.querySelector('[data-backup-restore-apply]');
  if (apply) apply.addEventListener('click', applyBackupRestore);
}
async function createProductionCleanupBackup(button) {
  button.disabled = true; button.textContent = 'Firma yedeği hazırlanıyor…';
  state.productionCleanupFlow = { busy: true };
  try {
    const result = await api('/api/production-history-cleanup/backup', { method: 'POST', body: JSON.stringify({}) });
    const blob = new Blob([JSON.stringify(result.backup)], { type: 'application/json;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `fabrika-lite-temizlik-oncesi-${todayLocal()}.json`;
    document.body.appendChild(link); link.click();
    setTimeout(() => { URL.revokeObjectURL(link.href); link.remove(); }, 1000);
    state.productionCleanupFlow = {
      backupTicket: result.backupTicket, backupName: link.download, backupId: result.backup.backupId,
      backupExpiresAt: result.expiresAt, counts: result.counts,
    };
    renderPage(); toast('Firma yedeği indirildi. Aynı dosyayı seçerek checksum ve kapsam doğrulamasına geçin.');
  } catch (error) {
    state.productionCleanupFlow = { error: error.message || 'Ön yedek oluşturulamadı.' };
    renderPage(); toast(error.message, true);
  }
}
async function verifyProductionCleanupBackup(input) {
  const file = input.files?.[0]; input.value = '';
  if (!file) return;
  const flow = state.productionCleanupFlow;
  if (!flow?.backupTicket) return toast('Önce temizleme yedeği oluşturun.', true);
  if (file.size > 20 * 1024 * 1024) {
    flow.error = 'Yedek dosyası en fazla 20 MB olabilir.'; renderPage(); return;
  }
  flow.busy = true; flow.error = ''; flow.backupName = file.name; renderPage();
  try {
    const text = await file.text();
    const result = await api('/api/production-history-cleanup/verify-backup', {
      method: 'POST', body: text,
      headers: { 'Content-Type': 'application/vnd.fabrika-lite.backup', 'X-Production-Cleanup-Backup-Ticket': flow.backupTicket },
    });
    flow.busy = false; flow.verificationToken = result.verificationToken;
    flow.verificationExpiresAt = result.verificationExpiresAt; flow.backupId = result.backup.id;
    flow.siteCounts = result.siteCounts; flow.restorePreview = result.restorePreview; flow.error = '';
    renderPage(); toast('Firma yedeği checksum, tesis kapsamı ve geri yükleme önizlemesinden geçti.');
  } catch (error) {
    flow.busy = false; flow.error = error.message || 'Yedek doğrulanamadı.';
    renderPage(); toast(flow.error, true);
  }
}
function bindProductionHistoryCleanup() {
  const create = document.querySelector('[data-cleanup-create-backup]');
  if (create) create.addEventListener('click', () => createProductionCleanupBackup(create));
  const upload = document.getElementById('productionCleanupBackupInput');
  if (upload) upload.addEventListener('change', () => verifyProductionCleanupBackup(upload));
  document.querySelectorAll('[data-cleanup-cancel]').forEach(button => button.addEventListener('click', () => {
    state.productionCleanupFlow = null; renderPage();
  }));
  const authorizeForm = document.getElementById('productionHistoryCleanupAuthorizeForm');
  if (authorizeForm) authorizeForm.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = new FormData(authorizeForm);
    const submit = authorizeForm.querySelector('button[type=submit]');
    submit.disabled = true; submit.textContent = 'Parola ve MFA doğrulanıyor…';
    try {
      const result = await api('/api/production-history-cleanup/authorize', { method: 'POST', body: JSON.stringify({
        verificationToken: state.productionCleanupFlow?.verificationToken,
        password: fields.get('password'), code: fields.get('code') || '',
      }) });
      state.productionCleanupFlow = {
        ...state.productionCleanupFlow, verificationToken: null,
        authorizationToken: result.authorizationToken, authorizationExpiresAt: result.authorizationExpiresAt, error: '',
      };
      renderPage(); toast('Taze yönetici doğrulaması başarılı. Son onay 5 dakika geçerli.');
    } catch (error) {
      if (submit.isConnected) { submit.disabled = false; submit.textContent = 'Yedeği ve kimliğimi doğrula'; }
      if (state.productionCleanupFlow) state.productionCleanupFlow.error = error.message || 'Taze doğrulama başarısız.';
      renderPage(); toast(error.message, true);
    }
  });
  const confirmForm = document.getElementById('productionHistoryCleanupConfirmForm');
  if (confirmForm) {
    const phraseInput = confirmForm.querySelector('[name="confirmation"]');
    const execute = confirmForm.querySelector('[data-cleanup-execute]');
    const refreshConfirmation = () => { execute.disabled = phraseInput.value !== CLEANUP_CONFIRMATION_PHRASE; };
    phraseInput.addEventListener('input', refreshConfirmation);
    confirmForm.addEventListener('submit', async event => {
      event.preventDefault();
      if (phraseInput.value !== CLEANUP_CONFIRMATION_PHRASE) return toast('Onay ifadesini tam ve doğru girin.', true);
      execute.disabled = true; execute.textContent = 'Seçili tesisin geçmişi siliniyor…';
      try {
        const result = await api('/api/production-history-cleanup', { method: 'DELETE', body: JSON.stringify({
          authorizationToken: state.productionCleanupFlow?.authorizationToken,
          confirmation: phraseInput.value,
        }) });
        state.productionCleanupFlow = null;
        await loadData(); renderPage();
        toast(`${num(result.removed.shiftRunCount)} vardiya, ${num(result.removed.productionSectionCount)} üretim bölümü ve ${num(result.removed.downtimeEventCount)} duruş silindi. Tanımlar ve audit geçmişi korundu.`);
      } catch (error) {
        state.productionCleanupFlow = { error: error.message || 'Temizleme tamamlanamadı; kayıtlar silinmedi.' };
        renderPage(); toast(error.message, true);
      }
    });
  }
}
function bindMfaManagement() {
  document.querySelectorAll('[data-mfa-recovery-close]').forEach(button => button.addEventListener('click', () => {
    state.mfaRecoveryCodes = []; renderPage();
  }));
  const setupForm = document.getElementById('mfaSetupForm');
  if (setupForm) setupForm.addEventListener('submit', async event => {
    event.preventDefault();
    const submit = setupForm.querySelector('button[type=submit]');
    submit.disabled = true; submit.textContent = 'Kurulum hazırlanıyor…';
    try {
      state.mfaSetup = await api('/api/mfa/setup', { method: 'POST', body: JSON.stringify({ password: new FormData(setupForm).get('password') }) });
      renderPage(); toast('Anahtarı authenticator uygulamasına ekleyin, sonra kodu doğrulayın.');
    } catch (error) { submit.disabled = false; submit.textContent = 'İki aşamalı doğrulamayı kur'; toast(error.message, true); }
  });
  const enableForm = document.getElementById('mfaEnableForm');
  if (enableForm) enableForm.addEventListener('submit', async event => {
    event.preventDefault();
    const submit = enableForm.querySelector('button[type=submit]');
    submit.disabled = true; submit.textContent = 'Kod doğrulanıyor…';
    try {
      const result = await api('/api/mfa/enable', { method: 'POST', body: JSON.stringify({ code: new FormData(enableForm).get('code') }) });
      state.mfaRecoveryCodes = result.recoveryCodes || []; state.mfaSetup = null;
      await loadData(); renderPage(); toast('MFA etkinleştirildi. Kurtarma kodlarını şimdi kaydedin.');
    } catch (error) { submit.disabled = false; submit.textContent = 'Kodu doğrula ve MFA’yı etkinleştir'; toast(error.message, true); }
  });
  const disableForm = document.getElementById('mfaDisableForm');
  if (disableForm) disableForm.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = new FormData(disableForm);
    const submit = disableForm.querySelector('button[type=submit]');
    submit.disabled = true; submit.textContent = 'Kapatılıyor…';
    try {
      await api('/api/mfa/disable', { method: 'POST', body: JSON.stringify({ password: fields.get('password'), code: fields.get('code') }) });
      state.mfaSetup = null; state.mfaRecoveryCodes = [];
      await loadData(); renderPage(); toast('İki aşamalı doğrulama kapatıldı.');
    } catch (error) { submit.disabled = false; submit.textContent = 'İki aşamalı doğrulamayı kapat'; toast(error.message, true); }
  });
}
function demoDataMarkup(editable) {
  const demo = state.demoData || { enabled: false, hasProductionData: false, batches: [] };
  if (!editable || !demo.enabled) return '';
  const batches = demo.batches || [];
  const batchRows = batches.length ? `<div class="demo-batch-list">${batches.map(batch => `<div class="demo-batch-row"><div><b>${num(batch.sectionCount)} örnek bölüm kaldı</b><span>${formatDate(batch.fromDate)}–${formatDate(batch.toDate)} · ${num(batch.runCount)} vardiya · ${num(batch.days || 0)} gün</span></div><button class="btn btn-danger btn-small" type="button" data-remove-demo-batch="${esc(batch.id)}">Bu örnek veriyi kaldır</button></div>`).join('')}</div>` : '';
  const loadControls = !demo.hasProductionData && !batches.length
    ? `<div class="demo-load-row"><label class="field"><span>Örnek veri aralığı</span><select class="select" id="demoDataDays"><option value="14" selected>Son 14 gün</option><option value="30">Son 30 gün</option><option value="60">Son 60 gün</option></select></label><button class="btn btn-primary" type="button" data-load-demo-data>Örnek veriyi yükle</button></div>`
    : (!batches.length ? '<div class="notice">Örnek veri yalnızca üretim kaydı olmayan boş tesise eklenebilir. Gerçek kayıtlar korunuyor; yükleme seçeneği bu tesis için kapalı.</div>' : '');
  return `<section class="card span-2 demo-data-card" id="demoDataPanel"><div class="user-admin-head"><div><h2 class="section-title">Örnek veri araçları</h2><p class="subtle">Yalnızca yerel/önizleme ortamında görünür. Kayıtlar kurgusaldır; üretim ortamında bu araç kapalıdır.</p></div><span class="badge neutral">Bu tesisle sınırlı</span></div>
    <div class="inline-note"><span class="status-dot"></span><span>Örnek veri yükleme boş tesiste çalışır. Kaldırma işlemi yalnızca işaretli örnek bölümleri siler; aynı vardiyadaki gerçek bölümler ve diğer tesisler etkilenmez.</span></div>
    ${batchRows}${loadControls}</section>`;
}
const CLEANUP_CONFIRMATION_PHRASE = 'DELETE_SITE_PRODUCTION_HISTORY';
function productionHistoryCleanupMarkup(editable) {
  if (!editable) return '';
  const cleanup = state.productionCleanupStatus || { eligible: false, counts: {}, scope: {} };
  const counts = cleanup.counts || {};
  const flow = state.productionCleanupFlow || {};
  const mfaEnabled = Boolean(state.mfaStatus?.enabled);
  const badge = cleanup.eligible ? '<span class="badge warn">Yönetici onayı gerekli</span>' : '<span class="badge neutral">Silinecek kayıt yok</span>';
  let workflow = '';
  if (!cleanup.eligible) {
    workflow = '<div class="notice">Bu tesiste silinecek vardiya/üretim geçmişi bulunmuyor. Temizleme işlemi başlatılamaz.</div>';
  } else if (flow.authorizationToken) {
    workflow = `<div class="cleanup-final-step"><b>Son onay — yetki 5 dakika geçerli</b><p>İşlem geri alınamaz. Devam etmek için aşağıdaki ifadeyi aynen yazın.</p>
      <form id="productionHistoryCleanupConfirmForm"><label class="field"><span>Onay ifadesi: <code>${CLEANUP_CONFIRMATION_PHRASE}</code></span><input class="input" name="confirmation" autocomplete="off" spellcheck="false" required></label>
        <div class="cleanup-actions"><button class="btn btn-quiet btn-small" type="button" data-cleanup-cancel>Vazgeç</button><button class="btn btn-danger" type="submit" data-cleanup-execute disabled>Bu tesisin üretim geçmişini kalıcı olarak sil</button></div></form>
      <div class="inline-note"><span class="status-dot"></span><span>Silinecek olan: vardiya kayıtları, üretim bölümleri ve onlara bağlı duruşlar. Korunacak olan: tanımlar, kullanıcılar, roller, MFA, tesis/firma kimliği, diğer tesisler ve audit geçmişi.</span></div>
    </div>`;
  } else if (flow.verificationToken) {
    workflow = `<div class="cleanup-step-box"><b>3. Taze yönetici doğrulaması</b><p>Sunucu yedeği ve mevcut üretim geçmişini karşılaştırdı. ${mfaEnabled ? 'Mevcut parolanızı ve authenticator kodunuzu veya kullanılmamış kurtarma kodunuzu girin.' : 'Mevcut yönetici parolanızı yeniden girin.'}</p>
      <form id="productionHistoryCleanupAuthorizeForm" class="cleanup-form"><label class="field"><span>Mevcut yönetici parolası</span><input class="input" name="password" type="password" autocomplete="current-password" required></label>
        ${mfaEnabled ? '<label class="field"><span>Authenticator veya tek kullanımlık kurtarma kodu</span><input class="input" name="code" autocomplete="one-time-code" maxlength="40" required></label>' : ''}
        <div class="cleanup-actions"><button class="btn btn-quiet btn-small" type="button" data-cleanup-cancel>Vazgeç</button><button class="btn btn-primary" type="submit">Yedeği ve kimliğimi doğrula</button></div></form>
    </div>`;
  } else if (flow.backupTicket) {
    workflow = `<div class="cleanup-step-box"><b>2. İndirilen yedeğin aynısını yükleyin</b><p><b>${esc(flow.backupName || 'Fabrika Lite firma yedeği')}</b> dosyasını yeniden seçin. Sunucu checksum, firma/tesis kapsamı ve geri yükleme önizlemesini kontrol eder. Yedek doğrulaması ${esc(flow.backupExpiresAt || 'süreli')} geçerlidir.</p>
      <label class="btn btn-quiet cleanup-file-label" for="productionCleanupBackupInput">Yedek dosyasını seç</label><input id="productionCleanupBackupInput" type="file" accept=".json,application/json" hidden>
      ${flow.busy ? '<div class="backup-progress"><b>Yedek güvenli biçimde doğrulanıyor…</b><span class="subtle">Henüz hiçbir kayıt silinmedi.</span></div>' : ''}
      <div class="cleanup-actions"><button class="btn btn-quiet btn-small" type="button" data-cleanup-cancel>İptal</button></div>
    </div>`;
  } else {
    workflow = `<div class="cleanup-step-box"><b>1. Silme öncesi firma yedeği</b><p>Sunucu önce mevcut firmanın JSON yedeğini üretir ve indirir. Dosyayı güvenli bir konuma kaydedin; sonraki adımda aynı dosyayı geri yükleyip checksum ve kapsam doğrulamasından geçirin. Yedek 20 MB sınırını aşarsa işlem kapalı kalır.</p>
      <button class="btn btn-primary" type="button" data-cleanup-create-backup ${flow.busy ? 'disabled' : ''}>${flow.busy ? 'Firma yedeği hazırlanıyor…' : 'Yedek oluştur ve indir ↓'}</button>
    </div>`;
  }
  const error = flow.error ? `<div class="auth-error cleanup-error" role="alert">${esc(flow.error)}</div>` : '';
  return `<section class="card span-2 production-cleanup-card" id="productionHistoryCleanupPanel">
    <div class="user-admin-head"><div><h2 class="section-title">Üretim geçmişini temizle</h2><p class="subtle">Kalıcı silme aracı. Yalnızca seçili tesis ve bu firmanın kayıtlarına uygulanır.</p></div>${badge}</div>
    <div class="inline-note cleanup-scope-note"><span class="status-dot"></span><span>Seçili kapsam: <b>${esc(cleanup.scope?.siteName || state.me?.siteName || 'Bu tesis')}</b>. Tanımlar, kullanıcı/rol/MFA, firma ve tesis kimliği, diğer tesisler ve audit geçmişi silinmez veya değiştirilmez.</span></div>
    <div class="backup-counts cleanup-counts"><div class="backup-count-row"><span>Vardiya kayıtları</span><b>${num(counts.shiftRunCount || 0)}</b><small>Seçili tesiste</small></div>
      <div class="backup-count-row"><span>Üretim bölümleri</span><b>${num(counts.productionSectionCount || 0)}</b><small>Vardiya kayıtlarına bağlı</small></div>
      <div class="backup-count-row"><span>Duruş detayları</span><b>${num(counts.downtimeEventCount || 0)}</b><small>Üretim bölümlerine bağlı</small></div></div>
    <div class="inline-note cleanup-warning"><span class="status-dot"></span><span>Silme geri alınamaz. Her adımda aynı kullanıcı, firma ve tesis doğrulanır; yedek en fazla 30 dakika, parola/MFA doğrulaması 10 dakika ve son silme yetkisi 5 dakika geçerlidir. Son adımda ayrıca tam onay ifadesi gerekir.</span></div>
    ${error}${workflow}
  </section>`;
}
function settingsMarkup() {
  const editable = hasRole('admin');
  const rows = state.refs.machines.flatMap(machine => state.refs.products.map(product => {
    const custom = state.refs.rates.find(rate => rate.machineId === machine.id && rate.productId === product.id);
    const effective = resolveIdeal(machine.id, product.id);
    return `<tr><td><b>${esc(machine.code)}</b><div class="subtle">${esc(machine.name)}</div></td><td><b>${esc(product.code)}</b><div class="subtle">${esc(product.name)} · ${esc(product.unit)}</div></td><td><input class="input" type="number" min="0" step="0.1" data-rate-machine="${esc(machine.id)}" data-rate-product="${esc(product.id)}" value="${custom ? esc(custom.idealCycleSec) : ''}" placeholder="Varsayılanı kullan" ${editable ? '' : 'disabled'}></td><td><b>${Number.isFinite(effective.seconds) ? `${num(effective.seconds,1)} sn/${esc(product.unit)}` : 'Tanımlı değil'}</b><div class="subtle">${esc(effective.source)}</div></td></tr>`;
  })).join('');
  return `<div class="page-head"><div><h1>Ayarlar</h1><p>Firma, tesis, kullanıcı yetkileri ve makine–ürün hızları.</p></div><span class="badge ${editable ? 'good' : 'neutral'}">${editable ? 'Yönetici erişimi' : 'Salt okunur'}</span></div>
    <div class="grid settings-grid">
      <section class="card"><h2 class="section-title">Firma profili</h2><p class="subtle">Firma adı bu firmaya bağlı tüm tesislerde ve yedeklerde ortak kullanılır.</p>
        <form id="organizationNameForm" class="oee-target-form"><label class="field"><span>Firma adı</span><input class="input" name="name" type="text" minlength="2" maxlength="160" value="${esc(state.me.organizationName)}" required ${editable ? '' : 'disabled'}></label>${editable ? '<button class="btn btn-primary" type="submit">Firma adını kaydet</button>' : '<span class="badge neutral">Salt okunur</span>'}</form>
        <div class="settings-meta" style="margin-top:13px"><span class="badge">${esc(state.me.siteName)}</span><span class="badge">${esc(industryLabel(state.me.industryTemplate))}</span></div>
        <div class="inline-note"><span class="status-dot"></span><span>Ortak ürün modeli adet, kutu gibi birimlerle çalışır. İdeal hız ürün varsayılanından veya makine–ürün özel ayarından gelir.</span></div></section>
      <section class="card"><h2 class="section-title">OEE hedefi</h2><p class="subtle">Bu tesisin hedefi panoda karşılaştırma çizgisi, renkler ve iyileştirme notları için kullanılır; gerçek OEE hesabını değiştirmez.</p>
        <form id="oeeTargetForm" class="oee-target-form"><label class="field"><span>Tesis hedefi (%)</span><div class="oee-target-input"><input class="input" name="oeeTarget" type="number" min="1" max="100" step="0.1" value="${(currentOeeTarget() * 100).toFixed(1)}" ${editable ? '' : 'disabled'}><span>%</span></div></label>${editable ? '<button class="btn btn-primary" type="submit">Hedefi kaydet</button>' : '<span class="badge neutral">Salt okunur</span>'}</form>
        <p class="subtle target-copy">Renkler: hedef ve üzeri yeşil, hedefin 10 puan altına kadar sarı, daha altı kırmızı. Hedefi tesisinizin proses ve ürün yapısına göre belirleyin.</p>
      </section>
      ${siteManagementMarkup(editable)}
      ${definitionsManagementMarkup(editable)}
      ${backupRestoreMarkup(editable)}
      ${demoDataMarkup(editable)}
      ${productionHistoryCleanupMarkup(editable)}
      ${mfaManagementMarkup()}
      <section class="card"><h2 class="section-title">Rolünüz ve veri erişimi</h2><p class="subtle">${esc(ROLE_LABEL[state.me.role] || state.me.role)} · ${esc(state.me.email)}</p><div class="inline-note"><span class="status-dot"></span><span>Operatör ve vardiya sorumlusu üretim kaydı girebilir. Firma yöneticisi tüm tesislerde yetkilidir; diğer roller tesis/makine kapsamına göre çalışır. Yalnızca yönetici ideal hız ayarını değiştirebilir.</span></div></section>
      <section class="card span-2"><h2 class="section-title">Makine–ürün ideal çevrim süreleri</h2><p class="subtle">Boş değer ürün varsayılanını kullanır. Değişiklikler yalnızca yeni kayıtlara uygulanır; geçmiş bölümün hız anlık görüntüsü korunur.</p>
        <div class="table-wrap"><table class="data-table"><thead><tr><th>Makine</th><th>Ürün</th><th>Makineye özel sn/birim</th><th>Etkin değer</th></tr></thead><tbody>${rows}</tbody></table></div>
      </section>
      ${userManagementMarkup(editable)}
      <section class="card span-2 readiness-card"><div class="user-admin-head"><div><h2 class="section-title">Üretime hazırlık kontrol listesi</h2><p class="subtle">Bu prototipin kod durumu ile bu ortamda gerçekten kurulmuş servisleri birbirinden ayırır.</p></div><span class="badge warn">Üretime hazır değil</span></div>
        <div class="readiness-list">
          <div><span class="badge good">Kod testli</span><span>Oturum açma, MFA, davet, firma/tesis rol yetkileri ve şifreli SQLite yedekleme–geri yükleme akışları yerel testlerden geçer.</span></div>
          <div><span class="badge warn">SQLite pilotu</span><span>Çalışan API tek süreçte ve SQLite ile çalışır. PostgreSQL geçişi ile oturum/veri erişimi taslakları uygulamaya bağlı değildir; gerçek PostgreSQL sunucusu ve çoklu bağlantı testleri yapılmamıştır.</span></div>
          <div><span class="badge warn">Kurulmadı</span><span>E-posta alan adı ve gönderim sağlayıcısı, gizli anahtar yönetimi, otomatik yedekleme zamanlayıcısı ve kurum dışı yedek konumu bu ortamda kurulmamıştır.</span></div>
          <div><span class="badge neutral">Tatbikat gerekli</span><span>MFA anahtarı rotasyonu için komut satırı aracı ve rotasyon öncesi yedeği doğrulama testi vardır; canlı ortam anahtarlarıyla çalıştırılmamıştır. Bağımsız güvenlik ve KVKK incelemesi de bekler.</span></div>
        </div>
        <p class="subtle readiness-foot">Saha makinelerinden canlı PLC/ERP telemetrisi ve alarm bildirimi bağlı değildir; panodaki değerler girilmiş üretim kayıtlarından hesaplanır.</p>
      </section>
    </div>`;
}

async function boot() {
  const params = new URLSearchParams(location.search);
  const verifyToken = params.get('verify');
  if (verifyToken) {
    try {
      const result = await api(`/api/registration/validate?token=${encodeURIComponent(verifyToken)}`);
      renderRegistrationVerification(verifyToken, result.registration);
    } catch (err) { renderRegistrationVerification(verifyToken, null, err.message); }
    return;
  }
  const resetToken = params.get('reset');
  if (resetToken) {
    try {
      await api(`/api/password-reset/validate?token=${encodeURIComponent(resetToken)}`);
      renderPasswordResetConfirm(resetToken);
    } catch (error) { renderPasswordResetExpired(error.message); }
    return;
  }
  const inviteToken = params.get('invite');
  if (inviteToken) {
    try {
      const result = await api(`/api/invitations/validate?token=${encodeURIComponent(inviteToken)}`);
      let currentUser = null;
      try { currentUser = (await api('/api/me')).user; } catch (_) {}
      renderInvitationPage(inviteToken, result.invitation, '', currentUser);
    } catch (err) { renderInvitationPage(inviteToken, null, err.message); }
    return;
  }
  try {
    const result = await api('/api/me');
    state.me = result.user;
    await loadData();
    renderShell();
  } catch (_) {
    renderLogin();
  }
}
boot();
