/**
 * The request gates against a LIVE daemon (src/http/router.js): Host, origin, content-type, body cap and the authorize
 * hook, in the order the router applies them. Every refusal is paired with a positive control through the SAME
 * harness, so an empty header can never be mistaken for a working assertion.
 *
 * Run with: node --test test/gates-http.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { startDaemon, brain, config } = require('./_inproc');
const gates = require('../src/http/gates');

const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

// ── integration: the gates are wired into the live server ───────────────────

let d;
let authorizeCalls = 0;
let refuseAuth = false;

before(async () => {
  d = await startDaemon({
    allowedOrigins: (o) => o === 'https://app.example.test',
    authorize: () => { authorizeCalls++; return refuseAuth ? { ok: false, status: 401, error: 'nope' } : { ok: true }; },
  });
});
after(async () => { await d.close(); });

const post = (obj, headers) => d.json('/memory', 'POST', obj, headers);

test('the live port: started on port 0, a Host on the bound port is 200 and any other port is 403', async () => {
  assert.ok(d.port > 0 && config.resolvePort() === d.port, 'config now says the port the OS gave');
  assert.equal((await d.request('/health', { host: `127.0.0.1:${d.port}` })).status, 200);
  assert.equal((await d.request('/health', { host: `localhost:${d.port}` })).status, 200);
  const other = await d.request('/health', { host: `127.0.0.1:${d.port === 65000 ? 65001 : 65000}` });
  assert.equal(other.status, 403);
  assert.equal(other.json.error, 'forbidden host');
});

test('a forged (rebinding) Host is rejected 403 before any handler, with NO CORS reflection', async () => {
  const res = await d.request('/health', { host: `evil.com:${d.port}` });
  assert.equal(res.status, 403);
  assert.deepEqual(res.json, { error: 'forbidden host' });
  assert.equal(res.headers['access-control-allow-origin'], undefined);
});

test('a Host refusal is answered before the authorize hook is asked', async () => {
  const before = authorizeCalls;
  assert.equal((await d.request('/health', { host: `evil.com:${d.port}` })).status, 403);
  assert.equal(authorizeCalls, before, 'the hook never ran for a rebound request');
  assert.equal((await d.request('/health')).status, 200);
  assert.equal(authorizeCalls, before + 1, 'CONTROL: it runs for an allowed Host');
});

test('Origin: null gets 403 on a read and on a write, and the write did NOT land (control: no Origin writes)', async () => {
  // The daemon's own function says no to `null` anyway, which would let this pass with the null check removed. A function
  // that says yes to everything is put in for this test, so only the gate itself can refuse.
  const keep = config.resolveAllowedOrigins().fn;
  config.configure({ allowedOrigins: () => true });
  try { await opaqueOriginIsRefused(); } finally { config.configure({ allowedOrigins: keep }); }
});

async function opaqueOriginIsRefused() {
  const read = await d.request('/memories', { headers: { origin: 'null' } });
  assert.equal(read.status, 403);
  assert.deepEqual(read.json, { error: 'forbidden origin' });
  assert.equal(read.headers['access-control-allow-origin'], undefined);
  assert.equal(read.headers['access-control-allow-private-network'], undefined);

  const write = await post({ filename: 'opaque.md', content: 'from a sandboxed frame' }, { origin: 'null' });
  assert.equal(write.status, 403);
  assert.equal(await brain.getMemory('opaque.md'), null, 'read back: the row was not written');

  const control = await post({ filename: 'control.md', content: 'no origin header' });
  assert.equal(control.status, 200);
  assert.equal((await brain.getMemory('control.md')).content, 'no origin header', 'the same POST with no Origin writes');
}

test('a remote origin, another loopback port and an unlisted extension are all 403; the daemon\'s own origin is reflected', async () => {
  for (const o of ['https://example.com', 'http://evil.com', 'http://localhost:5173', 'http://127.0.0.1:3000', EXT]) {
    const res = await d.request('/health', { headers: { origin: o } });
    assert.equal(res.status, 403, o);
    assert.equal(res.headers['access-control-allow-origin'], undefined, o);
  }
  const own = `http://127.0.0.1:${d.port}`;
  const ok = await d.request('/health', { headers: { origin: own } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['access-control-allow-origin'], own);
  assert.equal(ok.headers.vary, 'Origin');
  const noOrigin = await d.request('/health');
  assert.equal(noOrigin.headers['access-control-allow-origin'], '*', 'a non-browser caller');
});

test('a function-valued allowedOrigins is honoured, and an extension is 403 until it is added by its full origin', async () => {
  const yes = await d.request('/health', { headers: { origin: 'https://app.example.test' } });
  assert.equal(yes.status, 200);
  assert.equal(yes.headers['access-control-allow-origin'], 'https://app.example.test');
  assert.equal((await d.request('/health', { headers: { origin: EXT } })).status, 403);
  config.configure({ allowedOrigins: [EXT] });
  const added = await d.request('/health', { headers: { origin: EXT } });
  assert.equal(added.status, 200);
  assert.equal(added.headers['access-control-allow-origin'], EXT);
  assert.equal((await d.request('/health', { headers: { origin: 'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' } })).status, 403, 'a different extension is not that one');
  config.configure({ allowedOrigins: (o) => o === 'https://app.example.test' });
});

test('an OPTIONS preflight from a refused origin is 403 (kills the content-type-gate bypass); from an allowed one it is 204', async () => {
  const preflight = (origin) => d.request('/capture', {
    method: 'OPTIONS',
    headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });
  for (const o of ['null', 'https://evil.com', EXT]) {
    const res = await preflight(o);
    assert.equal(res.status, 403, o);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
  const allowed = await preflight('https://app.example.test');
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers['access-control-allow-origin'], 'https://app.example.test');
  assert.match(allowed.headers['access-control-allow-headers'], /content-type, x-elifant/);
  assert.equal((await d.request('/capture', { method: 'OPTIONS' })).status, 204, 'no Origin at all is still answered');
});

test('an authorize hook that refuses is answered exactly, with no CORS headers, before any handler runs', async () => {
  refuseAuth = true;
  try {
    const res = await post({ filename: 'refused-by-hook.md', content: 'x' }, { origin: `http://127.0.0.1:${d.port}` });
    assert.equal(res.status, 401);
    assert.deepEqual(res.json, { error: 'nope' });
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(await brain.getMemory('refused-by-hook.md'), null, 'the handler never ran');
    assert.equal((await d.request('/health')).status, 401, 'every route');
  } finally { refuseAuth = false; }
  assert.equal((await post({ filename: 'allowed-by-hook.md', content: 'x' })).status, 200, 'CONTROL: allowed again, it writes');
});

test('an authorize hook that refuses with no status is 403, and one that returns nothing allows', async () => {
  const prev = config.resolveAuthorize();
  config.configure({ authorize: () => ({ ok: false }) });
  const res = await d.request('/health');
  assert.equal(res.status, 403);
  assert.deepEqual(res.json, { error: 'forbidden' });
  config.configure({ authorize: async () => undefined });
  assert.equal((await d.request('/health')).status, 200);
  config.configure({ authorize: prev });
});

// ── content-type and body gates ─────────────────────────────────────────────

test('a JSON route REJECTS a text/plain body (the CSRF-bypass content-type) and ACCEPTS application/json', async () => {
  const bad = await d.request('/capture', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ source: 'csrf-test' }) });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /content-type must be application\/json/);
  const good = await d.json('/capture', 'POST', { source: 'json-test', data: { x: 1 } });
  assert.equal(good.status, 200);
  const none = await d.request('/capture', { method: 'POST', body: '{}' });
  assert.equal(none.status, 400, 'no content-type at all');
});

test('the JSON body cap: an invalid body is a 400, and a body over 1 MB never writes', async () => {
  const invalid = await d.request('/memory', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
  assert.equal(invalid.status, 400);
  assert.match(invalid.text, /invalid json/);
  const big = JSON.stringify({ filename: 'huge.md', content: 'x'.repeat(1024 * 1024 + 10) });
  const refused = await d.request('/memory', { method: 'POST', headers: { 'content-type': 'application/json' }, body: big });
  assert.equal(refused.status, 400, 'a refusal the caller can read, not a dropped socket');
  assert.deepEqual(refused.json, { error: 'body too large' }, 'and it says why');
  assert.equal(await brain.getMemory('huge.md'), null);
  assert.equal((await post({ filename: 'under-cap.md', content: 'x'.repeat(1000) })).status, 200, 'CONTROL: a small body is fine');
});

test('readBinaryBody enforces its own cap', async () => {
  const { Readable } = require('node:stream');
  const ok = await gates.readBinaryBody(Readable.from([Buffer.alloc(10), Buffer.alloc(10)]), 100);
  assert.equal(ok.length, 20);
  const small = Readable.from([Buffer.alloc(60), Buffer.alloc(60)]);
  small.destroy = () => {};
  await assert.rejects(gates.readBinaryBody(small, 100), /body too large \(max 100 bytes\)/);
});

test('Origin: null is 403 on the wire even when the host function says yes to everything, and it was never asked', async () => {
  const keep = config.resolveAllowedOrigins().fn;
  const asked = [];
  config.configure({ allowedOrigins: (o) => { asked.push(o); return true; } });
  try {
    const res = await d.request('/memories', { headers: { origin: 'null' } });
    assert.equal(res.status, 403);
    assert.deepEqual(res.json, { error: 'forbidden origin' });
    const pre = await d.request('/memory', { method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-method': 'POST' } });
    assert.equal(pre.status, 403, 'and its preflight');
    assert.deepEqual(asked, [], 'the function was not asked');
    // CONTROL: the same function, same route, a different origin: allowed, and asked.
    const yes = await d.request('/memories', { headers: { origin: 'https://other.example.test' } });
    assert.equal(yes.status, 200);
    assert.deepEqual(asked, ['https://other.example.test']);
  } finally {
    config.configure({ allowedOrigins: keep });
  }
});

test('/health reports family from config, default elifantd', async () => {
  assert.equal((await d.request('/health')).json.family, 'elifantd');
  config.configure({ family: 'somehost' });
  try {
    assert.equal((await d.request('/health')).json.family, 'somehost', 'CONTROL: it is read from config, not a constant');
  } finally {
    config.configure({ family: 'elifantd' });
  }
});

test('/health says which origin rule is in force', async () => {
  assert.equal((await d.request('/health')).json.origin_policy, 'custom', 'a host function is in force');
  config.configure({ allowedOrigins: [] });
  assert.equal((await d.request('/health')).json.origin_policy, 'default');
  config.configure({ allowedOrigins: [EXT] });
  assert.equal((await d.request('/health')).json.origin_policy, 'custom');
  config.configure({ allowedOrigins: (o) => o === 'https://app.example.test' });
});
