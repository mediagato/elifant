/**
 * elifant#70 g: a request a browser marks cross-site, with no Origin to judge it by, is refused.
 *
 * Run with: node --test test/cross-site.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startDaemon, config } = require('./_inproc');

let d;
before(async () => { d = await startDaemon(); });
after(async () => { await d.close(); });

const get = (path, headers = {}) => d.request(path, { headers });

test('a cross-site request with no Origin is refused, on every route', async () => {
  for (const p of ['/export', '/memories', '/health', '/doctor']) {
    const r = await get(p, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' });
    assert.equal(r.status, 403, p);
    assert.match(r.text, /forbidden cross-site request/);
    assert.equal(r.headers['access-control-allow-origin'], undefined, p);
  }
});

test('CONTROL: a program, a typed address, the daemon\'s own page and an allowed origin still pass', async () => {
  assert.equal((await get('/export')).status, 200, 'no fetch metadata: not a browser');
  for (const site of ['none', 'same-origin', 'same-site']) assert.equal((await get('/memories', { 'sec-fetch-site': site })).status, 200, site);
  config.configure({ allowedOrigins: ['https://face.example'] });
  assert.equal((await get('/memories', { 'sec-fetch-site': 'cross-site', origin: 'https://face.example' })).status, 200);
  assert.equal((await get('/memories', { 'sec-fetch-site': 'cross-site', origin: 'https://other.example' })).status, 403);
});
