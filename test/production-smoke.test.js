'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runProductionSmoke } = require('../scripts/production-smoke');

const READY = { ok: true, ready: true, app: 'fabrika-lite-web', mode: 'production', database: 'sqlite' };
const SECURE_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; object-src 'none'",
  'Cache-Control': 'no-store',
  'X-Request-ID': '6ce0d876-8a1a-4f80-9f2c-a3a1078d1e4b',
};

function validEnvironment() {
  return {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: '3000',
    PUBLIC_APP_URL: 'https://app.fabrikalite.com',
    SESSION_SECRET: 'NEVER_PRINT_THIS_TEST_SECRET_0123456789',
  };
}

function fakeFetch({ publicStatus = 200, publicHeaders = SECURE_HEADERS, localPayload = READY, publicPayload = READY } = {}) {
  const calls = [];
  const fetchImpl = async url => {
    const isPublic = String(url).startsWith('https://');
    calls.push(String(url));
    const payload = isPublic ? publicPayload : localPayload;
    const headers = isPublic ? publicHeaders : { 'Content-Type': 'application/json' };
    return new Response(JSON.stringify(payload), {
      status: isPublic ? publicStatus : 200,
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  };
  return { fetchImpl, calls };
}

test('production smoke accepts a ready loopback service and public HTTPS endpoint without printing configuration', async () => {
  const env = validEnvironment();
  const { fetchImpl, calls } = fakeFetch();
  const result = await runProductionSmoke({ env, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.checks.length, 3);
  assert.equal(calls.length, 2);
  assert.equal(calls[0], 'http://127.0.0.1:3000/api/health');
  assert.equal(calls[1], 'https://app.fabrikalite.com/api/health');
  const output = JSON.stringify(result);
  assert.equal(output.includes(env.SESSION_SECRET), false);
  assert.equal(output.includes(env.PUBLIC_APP_URL), false);
});

test('production smoke fails closed for a public bind, placeholder origin, unhealthy payload or weak public headers', async () => {
  const publicBind = fakeFetch();
  await assert.rejects(runProductionSmoke({ env: { ...validEnvironment(), HOST: '0.0.0.0' }, fetchImpl: publicBind.fetchImpl }), /HOST must remain loopback/);
  assert.equal(publicBind.calls.length, 0, 'invalid bind configuration is rejected before making requests');

  const placeholderOrigin = fakeFetch();
  await assert.rejects(runProductionSmoke({ env: { ...validEnvironment(), PUBLIC_APP_URL: 'https://fabrika.example.com' }, fetchImpl: placeholderOrigin.fetchImpl }), /real HTTPS origin/);
  assert.equal(placeholderOrigin.calls.length, 0, 'placeholder domains are rejected before network requests');

  const unhealthy = fakeFetch({ localPayload: { ...READY, mode: 'prototype' } });
  await assert.rejects(runProductionSmoke({ env: validEnvironment(), fetchImpl: unhealthy.fetchImpl }), /not a ready production SQLite instance/);
  assert.equal(unhealthy.calls.length, 1, 'the public endpoint is not checked after local health fails');

  const weakHeaders = fakeFetch({ publicHeaders: { ...SECURE_HEADERS, 'Strict-Transport-Security': 'max-age=60' } });
  await assert.rejects(runProductionSmoke({ env: validEnvironment(), fetchImpl: weakHeaders.fetchImpl }), /one-year HSTS/);
});
