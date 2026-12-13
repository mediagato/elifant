/**
 * The optional owner key (src/key.js, D9). Off by default; on, the daemon refuses any caller that cannot prove it holds a
 * file only the owner can read, and the key itself never crosses the wire. Each refusal has its control.
 *
 * Run with: node --test test/owner-key.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { startDaemon } = require('./_inproc');
const { tmp, freePort, boot, waitServe, waitExit, tail, BIN } = require('./_helpers');
const key = require('../src/key');

const now = () => Math.floor(Date.now() / 1000);

// ── key.js ──────────────────────────────────────────────────────────────────

test('generate makes a 32-byte base64url key, and two are never the same', () => {
  const a = key.generate();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(a, 'base64url').length, 32);
  assert.notEqual(a, key.generate());
});

test('sign then verify passes; a wrong key, method, path or ts each fail (CONTROL: 120 s either side still passes)', () => {
  const k = key.generate();
  const t = 1_800_000_000;
  const base = { key: k, method: 'POST', path: '/memory?x=1', ts: t, requestId: key.makeNonce() };
  const proof = key.sign(base);
  const ok = (over = {}) => key.verify({ ...base, proof, now: t, ...over });
  assert.equal(ok(), true);
  assert.equal(ok({ key: key.generate() }), false, 'a wrong key');
  assert.equal(ok({ method: 'GET' }), false, 'a changed method');
  assert.equal(ok({ path: '/memory?x=2' }), false, 'a changed path');
  assert.equal(ok({ path: '/memory' }), false, 'the query is part of the path');
  assert.equal(ok({ now: t + 121 }), false, 'a ts 121 seconds old');
  assert.equal(ok({ now: t - 121 }), false, 'a ts 121 seconds ahead');
  assert.equal(ok({ now: t + 120 }), true, 'CONTROL: 120 seconds old is inside the window');
  assert.equal(ok({ now: t - 120 }), true, 'CONTROL: 120 seconds ahead is inside the window');
  assert.equal(ok({ method: 'post' }), true, 'the method is compared in upper case');
  assert.equal(ok({ ts: String(t) }), true, 'a ts arriving as header text works');
  assert.equal(ok({ ts: '0' + t }), false, 'only canonical integer text');
});

test('verify throws on nothing: junk in every field is a plain false', () => {
  const k = key.generate();
  for (const bad of [undefined, null, 7, {}, [], '', 'x'.repeat(10000), Buffer.alloc(3)]) {
    assert.equal(key.verify({ key: bad, method: 'GET', path: '/', ts: 1, proof: 'p', now: 1 }), false);
    assert.equal(key.verify({ key: k, method: bad, path: '/', ts: 1, proof: 'p', now: 1 }), false);
    assert.equal(key.verify({ key: k, method: 'GET', path: bad, ts: 1, proof: 'p', now: 1 }), false);
    assert.equal(key.verify({ key: k, method: 'GET', path: '/', ts: bad, proof: 'p', now: 1 }), false);
    assert.equal(key.verify({ key: k, method: 'GET', path: '/', ts: 1, proof: bad, now: 1 }), false);
  }
  assert.equal(key.verify(), false);
  assert.equal(key.verify(null), false);
});

// ── a daemon with the key on (in process) ──────────────────────────────────

let d;
const K = key.generate();
before(async () => { d = await startDaemon({ requireKey: true, ownerKey: Buffer.from(K, 'base64url') }); });
after(async () => { await d.close(); });

// A request carrying a proof for (method, path). `over` changes what is SENT without changing what was signed.
function signed(p, { method = 'GET', body, headers = {}, signAs } = {}) {
  const ts = now();
  const requestId = key.makeNonce();
  const proof = key.sign({ key: K, method: (signAs && signAs.method) || method, path: (signAs && signAs.path) || p, ts, requestId, body: signAs && 'body' in signAs ? signAs.body : body });
  const signedBody = signAs && 'body' in signAs ? signAs.body : body;
  return d.request(p, { method, body, headers: { 'x-elifant-ts': String(ts), 'x-elifant-body-sha256': key.bodyHash(signedBody), 'x-elifant-request-id': requestId, 'x-elifant-proof': proof, ...headers } });
}

test('with the key on, a request with no headers is 401 with a fixed body and no CORS headers', async () => {
  const res = await d.request('/memories');
  assert.equal(res.status, 401);
  assert.deepEqual(res.json, { error: 'owner key required' });
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  const half = await d.request('/memories', { headers: { 'x-elifant-ts': String(now()) } });
  assert.equal(half.status, 401, 'a ts with no proof');
  const wrong = await d.request('/memories', { headers: { 'x-elifant-ts': String(now()), 'x-elifant-proof': 'AAAA' } });
  assert.equal(wrong.status, 401, 'a made-up proof');
});

test('a correctly signed request is 200, for a GET with a query and for a POST', async () => {
  const get = await signed('/memories?archived=all');
  assert.equal(get.status, 200, get.text);
  const post = await signed('/memory', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filename: 'k.md', content: 'signed' }) });
  assert.equal(post.status, 200, post.text);
});

test('a proof for a different path, or a different method, is 401 (the replay is refused)', async () => {
  const otherPath = await signed('/memories', { signAs: { path: '/state' } });
  assert.equal(otherPath.status, 401);
  const otherMethod = await signed('/memory', { method: 'POST', signAs: { method: 'GET' }, headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(otherMethod.status, 401);
  const sameThing = await signed('/memories');
  assert.equal(sameThing.status, 200, 'CONTROL: the same helper with the matching path is 200');
});

test('GET /health without a proof has no dbPath and says key_required; with a proof it is the full answer', async () => {
  const bare = await d.request('/health');
  assert.equal(bare.status, 200);
  assert.deepEqual(Object.keys(bare.json).sort(), ['family', 'key_required', 'name', 'ok', 'version']);
  assert.equal(bare.json.key_required, true);
  assert.equal('dbPath' in bare.json, false);
  assert.equal('memory_count' in bare.json, false);
  const full = await signed('/health');
  assert.equal(full.status, 200);
  assert.equal(typeof full.json.dbPath, 'string', 'CONTROL: the proof opens the rest');
  assert.equal(full.json.key_required, true);
  const wrongProof = await d.request('/health', { headers: { 'x-elifant-ts': String(now()), 'x-elifant-proof': 'AAAA' } });
  assert.equal('dbPath' in wrongProof.json, false, 'a wrong proof gets the minimum, not an error and not the detail');
});

test('/health is the only door: POST /health is 401 without a proof', async () => {
  const res = await d.request('/health', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
});

test('a preflight is still answered (it cannot carry a proof)', async () => {
  const res = await d.request('/memories', { method: 'OPTIONS' });
  assert.equal(res.status, 204);
});

// ── with the key off ───────────────────────────────────────────────────────

test('with the key off, /health is unchanged plus key_required: false, and no proof is asked for', async () => {
  const off = await startOff();
  try {
    const res = await off.request('/health');
    assert.equal(res.json.key_required, false);
    assert.equal(typeof res.json.dbPath, 'string');
    assert.equal((await off.request('/memories')).status, 200);
  } finally { await off.stop(); }
});

// A second daemon in this file would share the kernel's one brain, so the key-off check runs in its own process.
async function startOff() {
  const dir = tmp('elifantd-keyoff-');
  const port = await freePort();
  const kids = [];
  const child = boot(kids, dir, port);
  assert.ok(await waitServe(child, port), 'the daemon came up' + tail(child));
  const request = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, agent: false }, (res) => {
      let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t) }));
    }).on('error', reject);
  });
  return { request, stop: async () => { child.kill('SIGTERM'); await waitExit(child, 10000); fs.rmSync(dir, { recursive: true, force: true }); } };
}

// ── --init-key and --require-key (the real bin) ────────────────────────────

test('--init-key writes the key file and prints its PATH, never the value; the second run exits 2 and changes nothing', () => {
  const dir = tmp('elifantd-initkey-');
  try {
    const first = spawnSync(process.execPath, [BIN, '--init-key', '--data-dir', dir], { encoding: 'utf8' });
    assert.equal(first.status, 0, first.stderr);
    const file = path.join(dir, 'elifant.key');
    assert.equal(first.stdout.trim(), file);
    const value = fs.readFileSync(file, 'utf8').trim();
    assert.match(value, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!first.stdout.includes(value) && !first.stderr.includes(value), 'the value is never printed');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const before = fs.readFileSync(file);
    const second = spawnSync(process.execPath, [BIN, '--init-key', '--data-dir', dir], { encoding: 'utf8' });
    assert.equal(second.status, 2);
    assert.match(second.stderr, /already exists/);
    assert.ok(!second.stdout.includes(value) && !second.stderr.includes(value));
    assert.ok(Buffer.compare(before, fs.readFileSync(file)) === 0, 'the file is byte-identical');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('--require-key with no key file exits 2 and names --init-key (CONTROL: after --init-key it starts)', async () => {
  const dir = tmp('elifantd-nokey-');
  const kids = [];
  try {
    const port = await freePort();
    const refused = spawnSync(process.execPath, [BIN, '--require-key', '--data-dir', dir, '--port', String(port)], { encoding: 'utf8', timeout: 60000 });
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /--init-key/);
    assert.equal(fs.existsSync(path.join(dir, 'brain')), false, 'it refused before opening a brain');

    assert.equal(spawnSync(process.execPath, [BIN, '--init-key', '--data-dir', dir]).status, 0);
    const child = boot(kids, dir, port, ['--require-key']);
    assert.ok(await waitServe(child, port), 'with a key file it starts' + tail(child));
    child.kill('SIGTERM'); await waitExit(child, 10000);
  } finally { for (const k of kids) { try { k.kill('SIGKILL'); } catch {} } fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a key file that group or others can open is refused (CONTROL: the same file at 0600 loads)', { skip: process.platform === 'win32' ? 'no file modes' : false }, () => {
  const dir = tmp('elifantd-keymode-');
  try {
    const file = key.initKey(dir);
    for (const mode of [0o644, 0o640, 0o604, 0o620]) {
      fs.chmodSync(file, mode);
      assert.throws(() => key.loadKey(dir), (e) => e instanceof key.KeyError && /open to other users/.test(e.message) && /chmod 600/.test(e.message), mode.toString(8));
    }
    const r = spawnSync(process.execPath, [BIN, '--require-key', '--data-dir', dir, '--port', '0'], { encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 2, r.stderr);
    assert.ok(!r.stderr.includes(fs.readFileSync(file, 'utf8').trim()), 'the value is not printed');
    fs.chmodSync(file, 0o600);
    assert.equal(key.loadKey(dir).length, 32);
    fs.chmodSync(file, 0o400);
    assert.equal(key.loadKey(dir).length, 32, 'read-only for the owner is fine');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ELIFANT_REQUIRE_KEY=1 switches the check on like the flag', () => {
  const dir = tmp('elifantd-envkey-');
  try {
    const r = spawnSync(process.execPath, [BIN, '--data-dir', dir, '--port', '0'], { encoding: 'utf8', timeout: 60000, env: { ...process.env, ELIFANT_REQUIRE_KEY: '1' } });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--init-key/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the key and the proofs appear in no log line, no response and no output (CONTROL: the same grep finds the key in the key file)', async () => {
  const dir = tmp('elifantd-keygrep-');
  const kids = [];
  try {
    assert.equal(spawnSync(process.execPath, [BIN, '--init-key', '--data-dir', dir]).status, 0);
    const value = fs.readFileSync(path.join(dir, 'elifant.key'), 'utf8').trim();
    const port = await freePort();
    const child = boot(kids, dir, port, ['--require-key']);
    assert.ok(await waitServe(child, port, 120000), 'the daemon came up' + tail(child));

    const responses = [];
    const proofs = [];
    const send = (p, method, headers = {}) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: p, method, headers, agent: false }, (res) => {
        let t = ''; res.on('data', (c) => (t += c));
        res.on('end', () => { responses.push(`${res.statusCode} ${JSON.stringify(res.headers)} ${t}`); resolve(res.statusCode); });
      });
      r.on('error', reject); r.end();
    });
    const sign = (p, method) => {
      const ts = now(); const requestId = key.makeNonce(); const proof = key.sign({ key: value, method, path: p, ts, requestId });
      proofs.push(proof); return { 'x-elifant-ts': String(ts), 'x-elifant-body-sha256': key.bodyHash(), 'x-elifant-request-id': requestId, 'x-elifant-proof': proof };
    };
    await send('/health', 'GET');
    assert.equal(await send('/memories', 'GET'), 401);
    assert.equal(await send('/memories', 'GET', sign('/memories', 'GET')), 200);
    assert.equal(await send('/memories', 'GET', { 'x-elifant-ts': '1', 'x-elifant-proof': 'nope' }), 401);
    await send('/health', 'GET', sign('/health', 'GET'));
    child.kill('SIGTERM'); await waitExit(child, 10000);

    const logDir = path.join(dir, 'logs');
    const logs = fs.existsSync(logDir) ? fs.readdirSync(logDir).map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')) : [];
    assert.ok(logs.length > 0, 'there is a log file to grep');
    const everything = [...logs, child._stdout, child._stderr, ...responses].join('\n');
    assert.ok(!everything.includes(value), 'the key is nowhere');
    for (const p of proofs) assert.ok(!everything.includes(p), 'no proof is anywhere');
    // CONTROL: the same check, aimed at the key file, finds the key; and it finds a proof where one was sent.
    assert.ok(fs.readFileSync(path.join(dir, 'elifant.key'), 'utf8').includes(value));
    assert.ok([`x ${value} y`].join('\n').includes(value), 'the grep sees a key when one is there');
  } finally { for (const k of kids) { try { k.kill('SIGKILL'); } catch {} } fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── the key is never sent ──────────────────────────────────────────────────

test('harvest control: a client that signs sends the key in no header of any request, and one that sends the key is caught', async () => {
  const seen = [];
  const stub = http.createServer((req, res) => { seen.push(JSON.stringify(req.headers) + ' ' + req.url); res.end('{}'); });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const port = stub.address().port;
  const k = key.generate();
  const get = (p, headers) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, headers, agent: false }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
  });
  try {
    for (const p of ['/memories', '/memory/a.md', '/state?x=1']) {
      const ts = now();
      await get(p, key.signHeaders({ key: k, method: 'GET', path: p, ts }));
    }
    assert.equal(seen.length, 3);
    assert.ok(seen.every((line) => !line.includes(k)), 'the key is in none of the requests a signing client made');
    await get('/memories', { 'x-elifant-key': k });   // the thing the design exists to prevent
    assert.ok(seen.some((line) => line.includes(k)), 'CONTROL: a client that sends the key IS seen by the same check');
  } finally { await new Promise((r) => stub.close(r)); }
});
