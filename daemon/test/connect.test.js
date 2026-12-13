/**
 * connect(): attach to a running daemon, or start one and wait for it.
 *
 * Run with: node --test test/connect.test.js   (from daemon/)
 */
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { tmp, freePort, sleep, boot, health, waitServe, waitStopServing, waitExit, tail } = require('./_helpers');
const { connect, ownerKeyHeaders, isAlive, readLockHolder } = require('../src/connect');
const { sameFolder } = require('../src/folder');
const { initKey, loadKey, verify, healthProof, KEY_FILE, TS_HEADER, PROOF_HEADER, NONCE_HEADER } = require('../src/key');

const kids = [];
const dirs = [];
const dir = (p) => { const d = tmp(p); dirs.push(d); return d; };
const pids = [];
after(async () => {
  for (const k of kids) k.kill();
  for (const k of kids) await waitExit(k);
  for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch {} }
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const logged = () => { const lines = []; return { lines, log: (m) => lines.push(m) }; };

// A stand-in that answers /health late, in this process: no real daemon is slow on demand. It holds `holds`, as a real one reports it.
function lateServer(port, afterMs, holds) {
  const s = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ ok: true, dbPath: path.join(holds, 'brain') })); });
  const t = setTimeout(() => s.listen(port, '127.0.0.1'), afterMs);
  return () => { clearTimeout(t); s.close(); };
}

// A stand-in daemon: GET /health answers `body` (a function of the request, so a key can be checked). Counts what it was asked.
async function standIn(port, body) {
  const seen = { n: 0 };
  const s = http.createServer((q, r) => { seen.n += 1; r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(body(q))); });
  await new Promise((res) => s.listen(port, '127.0.0.1', res));
  return { seen, close: () => s.close() };
}

test('against a running daemon it returns without spawning', async () => {
  const d = dir('elifantd-conn-');
  const port = await freePort();
  const child = boot(kids, d, port, ['--no-nose']);
  assert.ok(await waitServe(child, port), tail(child));
  const { lines, log } = logged();
  assert.equal(await connect({ port, dataDir: d, spawn: true, log }), `http://127.0.0.1:${port}`);
  assert.ok(!lines.some((l) => /spawned/.test(l)), lines.join('\n'));
  child.kill();
  await waitExit(child);
});

test('with nothing listening and spawn: false it rejects at once', async () => {
  const port = await freePort();
  const began = Date.now();
  await assert.rejects(connect({ port, dataDir: dir('elifantd-conn-'), spawn: false }), (e) => e.reason === 'exited' && /no daemon answers/.test(e.message));
  assert.ok(Date.now() - began < 10000, 'no ceiling is waited out');
});

test('a live migration marker holds an attaching face until the daemon serves', async () => {
  const d = dir('elifantd-conn-');
  fs.writeFileSync(path.join(d, 'elifantd.migrating'), JSON.stringify({ pid: process.pid }));
  const port = await freePort();
  const stop = lateServer(port, 1200, d);
  let told = 0;
  try {
    await connect({ port, dataDir: d, onMigrating: () => { told += 1; } });
    assert.equal(told, 1);
  } finally { stop(); }
});

test('spawn: true starts a detached daemon and resolves once it serves', async () => {
  const d = dir('elifantd-conn-');
  const port = await freePort();
  const { lines, log } = logged();
  const base = await connect({ port, dataDir: d, spawn: true, log, startupCeilMs: 240000 });   // it creates a brain (elifant#75)
  const holder = readLockHolder(path.join(d, 'elifantd.lock'));
  pids.push(holder.pid);
  assert.equal(base, `http://127.0.0.1:${port}`);
  assert.ok(lines.some((l) => /spawned elifantd \(detached\)/.test(l)), lines.join('\n'));
  assert.notEqual(holder.pid, process.pid);
  assert.equal(JSON.parse((await health(port)).body).dbPath.startsWith(d), true);
  assert.ok(fs.existsSync(path.join(d, 'logs', 'elifantd-stdio.log')));
  process.kill(holder.pid, 'SIGTERM');
  assert.ok(await waitStopServing(port));
  for (let i = 0; i < 100 && isAlive(holder.pid); i++) await sleep(100);
});

// A key file and no --require-key used to start a KEYLESS daemon and then refuse it (Fable read 2, elifant!65).
async function spawnedWith(keyFile, allowKeyless) {
  const d = dir('elifantd-conn-');
  if (keyFile) initKey(d);
  const port = await freePort();
  const { lines, log } = logged();
  const before = process.env.ELIFANT_ALLOW_KEYLESS;
  if (allowKeyless) process.env.ELIFANT_ALLOW_KEYLESS = '1'; else delete process.env.ELIFANT_ALLOW_KEYLESS;
  let base, err;
  try { base = await connect({ port, dataDir: d, spawn: true, log, startupCeilMs: 240000 }); } catch (e) { err = e; }
  finally { if (before === undefined) delete process.env.ELIFANT_ALLOW_KEYLESS; else process.env.ELIFANT_ALLOW_KEYLESS = before; }
  const holder = readLockHolder(path.join(d, 'elifantd.lock'));
  if (holder) pids.push(holder.pid);
  const h = JSON.parse((await health(port)).body);
  if (holder) { try { process.kill(holder.pid, 'SIGTERM'); } catch {} await waitStopServing(port); }
  return { base, err, lines, h, port };
}

test('spawn: true with a key file starts the daemon with --require-key and connects; without a key file it stays keyless (control)', async () => {
  const keyed = await spawnedWith(true, false);
  assert.ifError(keyed.err);
  assert.equal(keyed.h.key_required, true, 'the spawned daemon requires the key');
  assert.ok(keyed.lines.some((l) => /with --require-key/.test(l)), keyed.lines.join('\n'));
  const bare = await spawnedWith(false, false);
  assert.ifError(bare.err);
  assert.equal(bare.h.key_required, false, 'CONTROL: no key file, a keyless daemon');
  assert.ok(bare.lines.some((l) => /without --require-key/.test(l)), bare.lines.join('\n'));
});

test('spawn: true with a key file and ELIFANT_ALLOW_KEYLESS=1 starts a keyless daemon, as told', async () => {
  const r = await spawnedWith(true, true);
  assert.ifError(r.err);
  assert.equal(r.h.key_required, false);
});

test('a spawned daemon that dies is reported at once, not after the ceiling', async () => {
  const d = dir('elifantd-conn-');
  const port = await freePort();
  const squatter = http.createServer((q, r) => { r.writeHead(500); r.end(); }).listen(port, '127.0.0.1');   // not healthy, and it holds the port
  await new Promise((r) => squatter.once('listening', r));
  const began = Date.now();
  try {
    await assert.rejects(connect({ port, dataDir: d, spawn: true }), (e) => e.reason === 'exited' && /exited before it served/.test(e.message));
    assert.ok(Date.now() - began < 45000, 'well inside the 90 s ceiling');
  } finally { squatter.close(); }
});

test('with the owner key on, connect proves the daemon takes this data dir\'s key', async () => {
  const d = dir('elifantd-conn-');
  initKey(d);
  const port = await freePort();
  const child = boot(kids, d, port, ['--no-nose', '--require-key']);
  assert.ok(await waitServe(child, port), tail(child));
  assert.equal(await connect({ port, dataDir: d }), `http://127.0.0.1:${port}`);

  const other = dir('elifantd-conn-');
  await assert.rejects(connect({ port, dataDir: other }), /does not exist/);
  initKey(other);
  await assert.rejects(connect({ port, dataDir: other }), /did not show that it holds/);

  const get = (headers) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/memories', headers, agent: false }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject));
  assert.equal(await get(ownerKeyHeaders({ dataDir: d, path: '/memories' })), 200, 'the headers a caller signs its own requests with');
  assert.equal(await get({}), 401, 'CONTROL: without them');
  child.kill();
  await waitExit(child);
});

// ---- NOT_YOURS: a daemon that holds another folder is refused (elifantic/elifant!36 review) -------------------------------------------
// The stand-ins answer what a real daemon's full /health carries: dbPath is <its data dir>/brain.

test('a daemon that holds another folder is refused with NOT_YOURS, naming both folders, and nothing is spawned; the daemon of this folder is accepted', async () => {
  const mine = dir('elifantd-conn-');
  const theirs = dir('elifantd-conn-');
  const foreignPort = await freePort();
  const foreign = await standIn(foreignPort, () => ({ ok: true, dbPath: path.join(theirs, 'brain'), memory_count: 7 }));
  const { lines, log } = logged();
  try {
    await assert.rejects(connect({ port: foreignPort, dataDir: mine, spawn: true, log }), (e) => {
      assert.equal(e.code, 'NOT_YOURS');
      assert.ok(e.message.includes(theirs) && e.message.includes(mine), e.message);
      assert.match(e.message, /your own daemon/);
      return true;
    });
    assert.ok(!lines.some((l) => /spawned/.test(l)), 'nothing was spawned onto the port: ' + lines.join('\n'));
    assert.ok(!fs.existsSync(path.join(mine, 'logs')), 'and the data dir was not touched');
  } finally { foreign.close(); }
  const ownPort = await freePort();
  const own = await standIn(ownPort, () => ({ ok: true, dbPath: path.join(mine, 'brain'), memory_count: 7 }));
  try {
    assert.equal(await connect({ port: ownPort, dataDir: mine }), `http://127.0.0.1:${ownPort}`, 'CONTROL: this folder\'s own daemon is accepted');
    assert.equal(await connect({ port: ownPort, dataDir: mine + path.sep }), `http://127.0.0.1:${ownPort}`, 'CONTROL: the same folder spelled with a trailing separator');
    assert.equal(await connect({ port: ownPort, dataDir: path.join(mine, 'x', '..') }), `http://127.0.0.1:${ownPort}`, 'CONTROL: and with a .. in it');
  } finally { own.close(); }
});

test('a /health with no dbPath cannot be shown to be this folder: refused with NOT_YOURS; with a dbPath that is this folder it is accepted', async () => {
  const mine = dir('elifantd-conn-');
  for (const [what, body] of [['no dbPath', { ok: true }], ['an empty dbPath', { ok: true, dbPath: '' }], ['a dbPath that is not text', { ok: true, dbPath: 42 }]]) {
    const port = await freePort();
    const s = await standIn(port, () => body);
    try { await assert.rejects(connect({ port, dataDir: mine }), (e) => e.code === 'NOT_YOURS' && /no dbPath/.test(e.message), what); } finally { s.close(); }
  }
  const port = await freePort();
  const own = await standIn(port, () => ({ ok: true, dbPath: path.join(mine, 'brain') }));
  try { assert.equal(await connect({ port, dataDir: mine }), `http://127.0.0.1:${port}`, 'CONTROL: the same stand-in with a dbPath of this folder'); } finally { own.close(); }
});

test('the same folder in another case is the same folder on Windows and macOS and another one elsewhere; a trailing separator never matters', () => {
  assert.equal(sameFolder('/Home/Seat/Data', '/home/seat/data', 'win32'), true);
  assert.equal(sameFolder('/Home/Seat/Data', '/home/seat/data', 'darwin'), true);
  assert.equal(sameFolder('/Home/Seat/Data', '/home/seat/data', 'linux'), false, 'CONTROL: on Linux the case is part of the name');
  assert.equal(sameFolder('/home/seat/data/', '/home/seat/data', 'linux'), true);
  assert.equal(sameFolder('/home/seat/data', '/home/seat/other', 'win32'), false, 'CONTROL: a different folder stays different');
  assert.equal(sameFolder('/home/seat/data/sub/..', '/home/seat/data', 'linux'), true);
});

test('with the owner key on, a daemon that proves the key but holds another folder is refused; one that holds this folder is accepted', async () => {
  const theirs = dir('elifantd-conn-');
  initKey(theirs);
  const mine = dir('elifantd-conn-');                                                       // the same key bytes in another folder: the proof passes
  fs.writeFileSync(path.join(mine, KEY_FILE), fs.readFileSync(path.join(theirs, KEY_FILE)), { mode: 0o600 });
  const keyBytes = loadKey(theirs);
  const daemonOf = (holds) => (q) => {
    const proved = verify({ key: keyBytes, method: 'GET', path: '/health', ts: q.headers[TS_HEADER], proof: q.headers[PROOF_HEADER], requestId: q.headers['x-elifant-request-id'] });
    const keyProof = healthProof({ key: keyBytes, nonce: q.headers[NONCE_HEADER], dbPath: path.join(holds, 'brain') });
    const answer = proved ? { ok: true, dbPath: path.join(holds, 'brain'), memory_count: 3, key_required: true } : { ok: true, key_required: true };
    return keyProof ? { ...answer, key_proof: keyProof } : answer;
  };
  const port = await freePort();
  const foreign = await standIn(port, daemonOf(theirs));
  try {
    // It proves the key, but for the folder it holds, not this one: refused before anything signed is sent to it (elifant#70 f).
    await assert.rejects(connect({ port, dataDir: mine, spawn: true }), (e) => e.code === 'NOT_YOURS' && /did not show that it holds/.test(e.message) && e.message.includes(mine));
  } finally { foreign.close(); }
  const port2 = await freePort();
  const own = await standIn(port2, daemonOf(mine));
  try {
    assert.equal(await connect({ port: port2, dataDir: mine }), `http://127.0.0.1:${port2}`, 'CONTROL: the stand-in proves the key and holds this folder: accepted');
  } finally { own.close(); }
});
