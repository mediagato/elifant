/**
 * The seven items of the cold read of D2 (elifantic/elifant!7), each with the control that makes its refusal mean something.
 *   1. authorize fails closed        2. the body is decoded once, as bytes     3. an error never sends its own text
 *   4. an allowed origin must be an origin (test/cli-args.test.js)              5. the flag and variable are read once, by the bin
 *   6. an Origin with a comma is refused    7. the tests that could not fail (edited where they were)
 *
 * Run with: node --test test/hardening.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const { startDaemon, brain, config } = require('./_inproc');
const activity = require('../src/activity');
const gates = require('../src/http/gates');

let d;
let verdict = () => undefined;
let askedAbout = [];
before(async () => {
  d = await startDaemon({
    authorize: (req) => verdict(req),
    allowedOrigins: (o) => { askedAbout.push(o); return o === 'https://app.example.test'; },
  });
});
after(async () => { await d.close(); });

// A request written to a raw socket in pieces, with a pause between them, so the daemon sees separate network chunks.
function raw(parts, { pause = 40 } = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect(d.port, '127.0.0.1');
    let text = '';
    s.on('data', (c) => { text += c; });
    s.on('error', reject);
    s.on('close', () => {
      const m = /^HTTP\/1\.1 (\d{3})/.exec(text);
      const i = text.indexOf('\r\n\r\n');
      resolve({ status: m ? Number(m[1]) : 0, head: text.slice(0, i), body: i >= 0 ? text.slice(i + 4) : '' });
    });
    (async () => {
      for (const p of parts) { s.write(p); await new Promise((r) => setTimeout(r, pause)); }
      s.end();
    })();
  });
}
const head = (lines) => lines.join('\r\n') + '\r\n\r\n';

// ── 1. authorize fails closed ───────────────────────────────────────────────

test('authorize: anything but undefined or { ok: true } is a refusal (control: those two allow)', async () => {
  for (const [name, fn] of [
    ['false', () => false],
    ['{ allowed: false }', () => ({ allowed: false })],
    ['{ ok: 0 }', () => ({ ok: 0 })],
    ['"deny"', () => 'deny'],
    ['null', () => null],
    ['{ ok: "yes" }', () => ({ ok: 'yes' })],
    ['{}', () => ({})],
  ]) {
    verdict = fn;
    const res = await d.request('/health');
    assert.equal(res.status, 403, name);
    assert.deepEqual(res.json, { error: 'forbidden' }, name);
    assert.equal(res.headers['access-control-allow-origin'], undefined, 'no CORS reflection to a refused caller: ' + name);
  }
  verdict = () => undefined;
  assert.equal((await d.request('/health')).status, 200, 'CONTROL: undefined allows');
  verdict = () => ({ ok: true });
  assert.equal((await d.request('/health')).status, 200, 'CONTROL: { ok: true } allows');
  verdict = () => ({ ok: false, status: 401, error: 'sign in' });
  const own = await d.request('/health');
  assert.equal(own.status, 401, 'the hook\'s own status and text are still honoured');
  assert.deepEqual(own.json, { error: 'sign in' });
  verdict = () => ({ ok: false, status: 'teapot', error: 42 });
  const junk = await d.request('/health');
  assert.equal(junk.status, 403, 'a status that is not a number is not taken');
  assert.deepEqual(junk.json, { error: 'forbidden' });
  verdict = () => undefined;
});

test('authorize: a hook that throws or rejects is a 403 "forbidden", and its own message never reaches the caller', async () => {
  verdict = () => { throw new Error('SECRET-INTERNAL: db password is hunter2'); };
  const thrown = await d.request('/health');
  assert.equal(thrown.status, 403);
  assert.deepEqual(thrown.json, { error: 'forbidden' });
  assert.ok(!thrown.text.includes('SECRET'), 'the thrown text is not in the answer');
  verdict = async () => { throw new Error('SECRET-INTERNAL rejected'); };
  const rejected = await d.request('/health');
  assert.equal(rejected.status, 403);
  assert.ok(!rejected.text.includes('SECRET'));
  verdict = () => undefined;
  assert.equal((await d.request('/health')).status, 200, 'CONTROL: the same daemon allows once the hook stops throwing');
});

// ── 2. the body is decoded once, as bytes ───────────────────────────────────

test('a multi-byte character split across two network chunks is stored intact (control: an ASCII body is unaffected)', async () => {
  for (const text of ['café', 'naïve 日本語', 'emoji 😀 here']) {
    const body = Buffer.from(JSON.stringify({ filename: `split-${text.length}.md`, content: text }));
    // cut inside the first multi-byte character
    const cut = body.findIndex((b) => b >= 0x80) + 1;
    const res = await raw([
      head(['POST /memory HTTP/1.1', `Host: 127.0.0.1:${d.port}`, 'Content-Type: application/json', `Content-Length: ${body.length}`, 'Connection: close']),
      body.subarray(0, cut),
      body.subarray(cut),
    ]);
    assert.equal(res.status, 200, text + ' ' + res.body);
    const row = await brain.getMemory(`split-${text.length}.md`);
    assert.equal(row.content, text, 'stored exactly, no U+FFFD');
    assert.ok(!row.content.includes('�'));
  }
  const ascii = Buffer.from(JSON.stringify({ filename: 'ascii-split.md', content: 'plain ascii text' }));
  const r = await raw([
    head(['POST /memory HTTP/1.1', `Host: 127.0.0.1:${d.port}`, 'Content-Type: application/json', `Content-Length: ${ascii.length}`, 'Connection: close']),
    ascii.subarray(0, 10), ascii.subarray(10),
  ]);
  assert.equal(r.status, 200);
  assert.equal((await brain.getMemory('ascii-split.md')).content, 'plain ascii text', 'CONTROL: an ASCII body split anywhere is fine');
});

test('the body cap counts BYTES: 600,000 two-byte characters (1.2 MB, under 1,048,576 UTF-16 units) is refused with its text', async () => {
  const content = 'é'.repeat(600000);
  const res = await d.request('/memory', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filename: 'bytes.md', content }) });
  assert.equal(res.status, 400);
  assert.deepEqual(res.json, { error: 'body too large' });
  assert.equal(await brain.getMemory('bytes.md'), null);
  const ok = await d.request('/memory', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filename: 'bytes-ok.md', content: 'é'.repeat(400000) }) });
  assert.equal(ok.status, 200, 'CONTROL: 800 KB of two-byte characters is under the cap and is stored');
});

// ── 3. an error never sends its own text; a bad percent escape is a 400 ─────

test('a crash answers "internal error" and logs the real one (control: without the crash the route answers)', async () => {
  const real = brain.getAllMemories;
  const logged = [];
  const orig = console.error;
  console.error = (...a) => { logged.push(a.map(String).join(' ')); };
  try {
    brain.getAllMemories = async () => { throw new Error('SECRET-INTERNAL: /var/lib/x/brain failed'); };
    const res = await d.request('/memories');
    assert.equal(res.status, 500);
    assert.deepEqual(res.json, { error: 'internal error' });
    assert.ok(!res.text.includes('SECRET'), 'the error text is not sent');
    assert.ok(logged.some((l) => l.includes('SECRET-INTERNAL')), 'the real one is logged');
  } finally { brain.getAllMemories = real; console.error = orig; }
  assert.equal((await d.request('/memories')).status, 200, 'CONTROL: unpatched, the route answers');
});

test('a bad percent escape in a name is 400 "bad name" at all six sites (control: a good escape reaches the handler)', async () => {
  const bad = '%E0%A4%A';
  const sites = [
    ['GET', `/memory/${bad}`], ['DELETE', `/memory/${bad}`], ['POST', `/memory/${bad}/pin`], ['POST', `/memory/${bad}/archive`],
    ['GET', `/state/${bad}`], ['POST', `/state/${bad}`],
  ];
  for (const [method, p] of sites) {
    const res = await d.request(p, { method, headers: method === 'POST' ? { 'content-type': 'application/json' } : {}, body: method === 'POST' ? '{"value":"x"}' : undefined });
    assert.equal(res.status, 400, `${method} ${p}`);
    assert.deepEqual(res.json, { error: 'bad name' }, `${method} ${p}`);
  }
  const good = await d.request('/memory/x%20y');
  assert.equal(good.status, 404, 'CONTROL: a well-formed escape is looked up and not found, not "bad name"');
  assert.deepEqual(good.json, { error: 'memory not found' });
  const st = await d.json('/state/k%20ey', 'POST', { value: 'v' });
  assert.equal(st.status, 200);
  assert.deepEqual(st.json, { saved: 'k ey', trust_tier: 'tier-3-observed-external' });
});

test('a capture over the size cap says so (413, its own message); any other capture failure is "internal error"', async () => {
  const real = brain.addCapture;
  const orig = console.error;
  console.error = () => {};
  try {
    brain.addCapture = async () => { const e = new Error('addCapture: data too large (2000000 bytes > 1048576-byte cap)'); e.code = 'ECAPTURETOOLARGE'; throw e; };
    const big = await d.json('/capture', 'POST', { source: 'feed', data: { x: 1 } });
    assert.equal(big.status, 413);
    assert.match(big.json.error, /data too large/);
    brain.addCapture = async () => { throw new Error('SECRET-INTERNAL table captures'); };
    const other = await d.json('/capture', 'POST', { source: 'feed', data: { x: 1 } });
    assert.equal(other.status, 500);
    assert.deepEqual(other.json, { error: 'internal error' });
  } finally { brain.addCapture = real; console.error = orig; }
});

// ── 5. the flag and the variable are read once, by the bin ──────────────────

test('the gate reads only what was configured: a function that says no is not widened by a flag or a variable in this process', () => {
  const was = process.env.ELIFANT_ALLOW_ORIGINS;
  const argv = process.argv.slice();
  const keep = config.resolveAllowedOrigins();
  try {
    process.env.ELIFANT_ALLOW_ORIGINS = 'https://sneaky.example.test';
    process.argv.push('--allow-origin', 'https://sneaky.example.test');
    config.configure({ allowedOrigins: () => false });
    assert.equal(gates.allowedOrigin('https://sneaky.example.test'), null, 'the host\'s strict function stands');
    assert.deepEqual(config.resolveAllowedOrigins().list, []);
    config.configure({ allowedOrigins: ['https://sneaky.example.test'] });
    assert.equal(gates.allowedOrigin('https://sneaky.example.test'), 'https://sneaky.example.test', 'CONTROL: configured, it is admitted');
  } finally {
    if (was === undefined) delete process.env.ELIFANT_ALLOW_ORIGINS; else process.env.ELIFANT_ALLOW_ORIGINS = was;
    process.argv.length = 0; process.argv.push(...argv);
    config.configure({ allowedOrigins: keep.fn || keep.list });
  }
});

// ── 6. an Origin with a comma ───────────────────────────────────────────────

test('two Origin headers join into one value with a comma: refused before the function is asked (control: one good Origin is admitted)', async () => {
  askedAbout = [];
  const lines = (...origins) => head(['GET /health HTTP/1.1', `Host: 127.0.0.1:${d.port}`, ...origins.map((o) => `Origin: ${o}`), 'Connection: close']);
  const two = await raw([lines('https://app.example.test', 'null')]);
  assert.equal(two.status, 403, two.head);
  assert.match(two.body, /forbidden origin/);
  assert.deepEqual(askedAbout, [], 'the allowedOrigins function was not asked about the joined value');
  const nullFirst = await raw([lines('null', 'https://app.example.test')]);
  assert.equal(nullFirst.status, 403);
  const one = await raw([lines('https://app.example.test')]);
  assert.equal(one.status, 200, 'CONTROL: the same origin on its own is admitted');
  assert.deepEqual(askedAbout, ['https://app.example.test'], 'and the function WAS asked about it');
  assert.equal(gates.allowedOrigin('https://a.test,https://b.test'), null);
});

// ── 7. tests that could not fail, and the three that were missing ───────────

test('a refused-origin POST does not move the activity clock (control: an accepted POST does)', async () => {
  activity.markActivity(1);
  const before = activity.keeperIdleFor();
  const refused = await d.json('/memory', 'POST', { filename: 'refused.md', content: 'x' }, { origin: 'https://evil.example.test' });
  assert.equal(refused.status, 403);
  assert.ok(activity.keeperIdleFor() >= before, 'the clock was not touched by a refused request');
  assert.equal(await brain.getMemory('refused.md'), null);
  const accepted = await d.json('/memory', 'POST', { filename: 'accepted.md', content: 'x' });
  assert.equal(accepted.status, 200);
  assert.ok(activity.keeperIdleFor() < before, 'CONTROL: an accepted write marks activity');
});

test('form-encoded and multipart writes are refused (control: application/json is accepted)', async () => {
  for (const [ct, body] of [
    ['application/x-www-form-urlencoded', 'filename=form.md&content=x'],
    ['multipart/form-data; boundary=zz', '--zz\r\nContent-Disposition: form-data; name="filename"\r\n\r\nmulti.md\r\n--zz--\r\n'],
    ['text/plain', '{"filename":"plain.md","content":"x"}'],
  ]) {
    const res = await d.request('/memory', { method: 'POST', headers: { 'content-type': ct }, body });
    assert.equal(res.status, 400, ct);
    assert.match(res.text, /content-type must be application\/json/, ct);
  }
  for (const n of ['form.md', 'multi.md', 'plain.md']) assert.equal(await brain.getMemory(n), null, n + ' was not written');
  assert.equal((await d.json('/memory', 'POST', { filename: 'json-ok.md', content: 'x' })).status, 200);
});

test('Origin: null stays refused when the allowedOrigins function THROWS or says yes to everything (the function is not the gate)', async () => {
  const keep = config.resolveAllowedOrigins().fn;
  try {
    config.configure({ allowedOrigins: () => { throw new Error('boom'); } });
    assert.equal((await d.request('/health', { headers: { origin: 'null' } })).status, 403);
    assert.equal((await d.request('/health', { headers: { origin: 'https://app.example.test' } })).status, 403, 'a throwing function admits nothing');
    config.configure({ allowedOrigins: () => true });
    assert.equal((await d.request('/health', { headers: { origin: 'null' } })).status, 403, 'a yes-to-everything function cannot admit it');
    assert.equal((await d.request('/health', { headers: { origin: 'https://app.example.test' } })).status, 200, 'CONTROL: it does admit a normal origin');
  } finally { config.configure({ allowedOrigins: keep }); }
});
