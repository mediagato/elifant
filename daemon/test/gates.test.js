/**
 * The request gates as functions (src/http/gates.js, src/http/config.js): hostAllowed, allowedOrigin, corsHeaders and the
 * origin lists. The same gates against a live daemon are in gates-http.test.js.
 *
 * Run with: node --test test/gates.test.js   (from daemon/)
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

const config = require('../src/config');
const gates = require('../src/http/gates');

const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

// ── unit: hostAllowed (reads the LIVE port from config) ─────────────────────

test('hostAllowed accepts the loopback interface on the configured port', () => {
  config.reset();
  config.configure({ port: 21436 });
  assert.equal(gates.hostAllowed('127.0.0.1:21436'), true);
  assert.equal(gates.hostAllowed('localhost:21436'), true);
  assert.equal(gates.hostAllowed('[::1]:21436'), true);
  assert.equal(gates.hostAllowed('127.0.0.1'), true);          // port omitted is fine
  assert.equal(gates.hostAllowed('LOCALHOST:21436'), true);    // case-insensitive
});

test('hostAllowed rejects rebinding / non-loopback / wrong-port / missing Host', () => {
  config.reset();
  config.configure({ port: 21436 });
  assert.equal(gates.hostAllowed('evil.com:21436'), false);             // the rebinding attack
  assert.equal(gates.hostAllowed('127.0.0.1.evil.com:21436'), false);   // loopback as a subdomain prefix
  assert.equal(gates.hostAllowed('evil.com'), false);
  assert.equal(gates.hostAllowed('127.0.0.1:1'), false);                // right host, wrong port
  assert.equal(gates.hostAllowed('203.0.113.5:21436'), false);          // non-loopback IP (RFC 5737 doc range)
  assert.equal(gates.hostAllowed(''), false);
  assert.equal(gates.hostAllowed(undefined), false);
});

// ── unit: allowedOrigin ─────────────────────────────────────────────────────

test('allowedOrigin: no Origin is a non-browser caller; the daemon\'s OWN origin on the live port is reflected', () => {
  config.reset();
  config.configure({ port: 21436 });
  assert.equal(gates.allowedOrigin(undefined), '*');
  assert.equal(gates.allowedOrigin(''), '*');
  for (const o of ['http://127.0.0.1:21436', 'http://localhost:21436', 'http://[::1]:21436']) {
    assert.equal(gates.allowedOrigin(o), o);
  }
});

test('allowedOrigin: everything else is refused: other loopback ports, remote sites, the opaque origin, file://, extensions', () => {
  config.reset();
  config.configure({ port: 21436 });
  for (const o of ['http://localhost:5173', 'http://127.0.0.1:3000', 'http://127.0.0.1', 'https://127.0.0.1:21436',
    'https://evil.com', 'http://evil.com', 'null', 'file://', 'app://whatever', 'data:',
    EXT, 'moz-extension://abc123', 'chrome-extension://ab/../evil']) {
    assert.equal(gates.allowedOrigin(o), null, o);
  }
  // CONTROL: the same function says yes to the daemon's own origin, so null above is not "everything is null"
  assert.equal(gates.allowedOrigin('http://localhost:21436'), 'http://localhost:21436');
});

test('allowedOrigin: an OPAQUE origin is never reflected, whatever else is configured', () => {
  // The literal string `null` is what a browser sends for an opaque origin: <iframe sandbox>, a data: document, any
  // CSP-sandboxed page. ANY website can produce one. It must never be reflected.
  config.reset();
  config.configure({ port: 21436, allowedOrigins: [EXT] });
  assert.equal(gates.allowedOrigin('null'), null);
  assert.equal(gates.allowedOrigin(EXT), EXT, 'CONTROL: an added origin is reflected');
});

test('allowedOrigin: the opaque origin is refused BEFORE a host function is asked, and a list that names it does not admit it', () => {
  config.reset();
  const asked = [];
  config.configure({ port: 21436, allowedOrigins: (o) => { asked.push(o); return true; } });
  for (const o of ['null', 'NULL', ' null ']) assert.equal(gates.allowedOrigin(o), null, JSON.stringify(o));
  assert.deepEqual(asked, [], 'the host function was never asked about the opaque origin');
  // CONTROL: the same yes-to-everything function admits another origin, and IS asked, so the empty `asked` above is real.
  assert.equal(gates.allowedOrigin('https://app.example.test'), 'https://app.example.test');
  assert.deepEqual(asked, ['https://app.example.test']);
  config.configure({ allowedOrigins: ['null', EXT] });
  assert.equal(gates.allowedOrigin('null'), null, 'a list entry "null" admits nothing');
  assert.equal(gates.allowedOrigin(EXT), EXT, 'CONTROL: the other entry is admitted');
});

test('allowedOrigin: an array is exact strings (no prefix match); a function is honoured; a throwing function allows nothing', () => {
  config.reset();
  config.configure({ port: 21436, allowedOrigins: [EXT] });
  assert.equal(gates.allowedOrigin(EXT + 'x'), null);
  assert.equal(gates.allowedOrigin(EXT.slice(0, -1)), null);
  config.reset();
  config.configure({ port: 21436, allowedOrigins: (o) => o === 'https://app.example.test' });
  assert.equal(gates.allowedOrigin('https://app.example.test'), 'https://app.example.test');
  assert.equal(gates.allowedOrigin('https://evil.test'), null);
  config.configure({ allowedOrigins: () => { throw new Error('boom'); } });
  assert.equal(gates.allowedOrigin('https://app.example.test'), null);
  config.configure({ allowedOrigins: () => 'yes' });                    // truthy but not true
  assert.equal(gates.allowedOrigin('https://app.example.test'), null);
});

test('parseAllowedOrigins: the flag and ELIFANT_ALLOW_ORIGINS, read once, each value validated; the gate reads only what was configured', () => {
  config.reset();
  const list = config.parseAllowedOrigins(['--allow-origin', EXT, '--allow-origin=moz-extension://x1', '--port', '1'], { ELIFANT_ALLOW_ORIGINS: 'https://a.test, http://localhost:5173 ,' });
  assert.deepEqual(list, [EXT, 'moz-extension://x1', 'https://a.test', 'http://localhost:5173']);
  // reading the flag and the environment does not configure anything: only configure() does
  assert.equal(config.originPolicy(), 'default');
  assert.deepEqual(config.resolveAllowedOrigins(), { list: [], fn: null });
  config.configure({ allowedOrigins: list });
  assert.equal(config.originPolicy(), 'custom');
  assert.deepEqual(config.resolveAllowedOrigins().list, list);
  config.configure({ allowedOrigins: () => false });
  assert.equal(config.originPolicy(), 'custom');
  assert.equal(config.resolveAllowedOrigins().fn !== null, true);
});

test('parseAllowedOrigins: a value that is not an origin is a ConfigError, from the flag and from the variable (control: the good forms)', () => {
  const good = ['https://app.example.test', 'http://localhost:5173', 'http://127.0.0.1:3000', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'moz-extension://a1b2-c3'];
  for (const v of good) assert.deepEqual(config.parseAllowedOrigins(['--allow-origin', v], {}), [v], 'CONTROL: ' + v);
  for (const v of ['*', 'null', 'localhost:5173', 'http://localhost:5173/', 'http://localhost:5173/path', 'ftp://x.test', 'file://', 'https://app.example.test:443', 'HTTPS://APP.EXAMPLE.TEST', 'chrome-extension://UPPER', 'chrome-extension://id/', 'https://a.test, https://b.test x']) {
    assert.throws(() => config.parseAllowedOrigins(['--allow-origin', v], {}), (e) => e instanceof config.ConfigError && /--allow-origin/.test(e.message) && /is not an origin/.test(e.message), 'flag ' + JSON.stringify(v));
    assert.throws(() => config.parseAllowedOrigins([], { ELIFANT_ALLOW_ORIGINS: v + (v.includes(',') ? '' : '') }), (e) => e instanceof config.ConfigError, 'variable ' + JSON.stringify(v));
  }
  assert.throws(() => config.parseAllowedOrigins([], { ELIFANT_ALLOW_ORIGINS: 'https://ok.test,*' }), /ELIFANT_ALLOW_ORIGINS "\*" is not an origin/);
  assert.throws(() => config.parseAllowedOrigins(['--allow-origin'], {}), /needs a value/);
});

test('corsHeaders advertises content-type plus the configured api headers (default x-elifant)', () => {
  config.reset();
  assert.equal(gates.corsHeaders({})['access-control-allow-headers'], 'content-type, x-elifant');
  config.configure({ apiHeaders: ['X-Custom', 'x-other', 'X-Custom'] });
  assert.equal(gates.corsHeaders({})['access-control-allow-headers'], 'content-type, x-custom, x-other');
  assert.equal(gates.corsHeaders({})['access-control-allow-origin'], undefined, 'no origin stashed, none reflected');
  const h = gates.corsHeaders({ _corsOrigin: 'http://localhost:1' });
  assert.equal(h['access-control-allow-origin'], 'http://localhost:1');
  assert.equal(h['access-control-allow-private-network'], 'true');
  assert.equal(h.vary, 'Origin');
  config.reset();
});

