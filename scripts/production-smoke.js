'use strict';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
const APP_ID = 'fabrika-lite-web';
const TIMEOUT_MS = 8_000;

function parsePublicOrigin(value) {
  let url;
  try { url = new URL(String(value || '').trim()); }
  catch (_) { throw new Error('PUBLIC_APP_URL must be a valid HTTPS origin.'); }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || ['example.com','example.net','example.org','example.test','localhost','127.0.0.1','0.0.0.0','::1'].includes(hostname)
      || ['.example.com','.example.net','.example.org','.example.test','.test','.invalid','.localhost','.local']
        .some(suffix => hostname.endsWith(suffix))) {
    throw new Error('PUBLIC_APP_URL must be a real HTTPS origin without credentials, path, query or fragment.');
  }
  return url.origin;
}

function assertProductionHealth(payload, label) {
  if (!payload || payload.ok !== true || payload.ready !== true || payload.app !== APP_ID
      || payload.mode !== 'production' || payload.database !== 'sqlite') {
    throw new Error(`${label}: health response is not a ready production SQLite instance.`);
  }
}

async function fetchHealth(url, label, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (_) {
    throw new Error(`${label}: request failed, TLS validation failed, or timed out.`);
  }
  if (response.status !== 200) throw new Error(`${label}: expected HTTP 200, got ${response.status}.`);
  let payload;
  try { payload = await response.json(); }
  catch (_) { throw new Error(`${label}: response was not valid JSON.`); }
  assertProductionHealth(payload, label);
  return response;
}

function assertPublicSecurityHeaders(response) {
  const headers = response.headers;
  const hsts = String(headers.get('strict-transport-security') || '');
  const maxAge = Number(/(?:^|;)\s*max-age=(\d+)/i.exec(hsts)?.[1] || 0);
  if (maxAge < 31_536_000) throw new Error('Public HTTPS endpoint is missing a one-year HSTS policy.');
  if (String(headers.get('x-content-type-options') || '').toLowerCase() !== 'nosniff') {
    throw new Error('Public HTTPS endpoint is missing X-Content-Type-Options: nosniff.');
  }
  if (!String(headers.get('content-security-policy') || '').includes("default-src 'self'")) {
    throw new Error('Public HTTPS endpoint is missing the expected Content-Security-Policy.');
  }
  if (!String(headers.get('cache-control') || '').toLowerCase().includes('no-store')) {
    throw new Error('Public HTTPS endpoint is missing Cache-Control: no-store on health.');
  }
  const requestId = String(headers.get('x-request-id') || '');
  if (!/^[A-Za-z0-9-]{16,128}$/.test(requestId)) {
    throw new Error('Public HTTPS endpoint did not return a valid X-Request-ID.');
  }
}

async function runProductionSmoke({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (String(env.NODE_ENV || '').trim() !== 'production') throw new Error('NODE_ENV must be production.');
  const host = String(env.HOST || '127.0.0.1').trim();
  if (!LOOPBACK_HOSTS.has(host)) throw new Error('HOST must remain loopback-only.');
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer between 1 and 65535.');
  if (typeof fetchImpl !== 'function') throw new Error('A Fetch-compatible runtime is required.');
  const publicOrigin = parsePublicOrigin(env.PUBLIC_APP_URL);
  const localHost = host === '::1' ? '[::1]' : host;
  await fetchHealth(`http://${localHost}:${port}/api/health`, 'Local health', fetchImpl);
  const publicResponse = await fetchHealth(new URL('/api/health', publicOrigin).toString(), 'Public health', fetchImpl);
  assertPublicSecurityHeaders(publicResponse);
  return {
    ok: true,
    checks: [
      'loopback application health is ready in production mode',
      'public HTTPS health is ready and certificate validation succeeded',
      'public response includes expected security and cache headers',
    ],
  };
}

if (require.main === module) {
  runProductionSmoke()
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => {
      console.error(JSON.stringify({ ok: false, error: error.message }));
      process.exitCode = 1;
    });
}

module.exports = { runProductionSmoke, parsePublicOrigin, assertProductionHealth, assertPublicSecurityHeaders };
