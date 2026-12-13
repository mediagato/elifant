/**
 * A live process id is not a daemon (elifant#67): which locks are stale, and what a starter does about a holder it cannot
 * confirm.
 *
 * Run with: node --test test/lock-holder.test.js
 */
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const lock = require('../src/lock');
const { initKey } = require('../src/key');
const key = require('../src/key');
const { tmp, freePort, sleep, boot, health, waitServe, waitExit, tail } = require('./_helpers');

const kids = [];
const dirs = [];
const mk = () => { const d = tmp('elifantd-holder-'); dirs.push(d); return d; };
const lockOf = (d) => path.join(d, 'elifantd.lock');
const DEAD = 0x7ffffffe;
const write = (d, o) => fs.writeFileSync(lockOf(d), JSON.stringify({ startedAt: new Date().toISOString(), exe: 'x', ...o }));
const sleeper = () => { const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); kids.push(c); return c; };

after(async () => {
  for (const k of kids) { try { k.kill('SIGKILL'); } catch {} }
  await sleep(300);
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

test('our own pid in a lock written before this process began is stale, even just after boot (control: one we wrote is held)', () => {
  const d = mk();
  // Older than this process, newer than the machine's boot: the clock rule alone called this live.
  const before = new Date(Date.now() - process.uptime() * 1000 - 5000).toISOString();
  assert.ok(Date.parse(before) > Date.now() - os.uptime() * 1000, 'CONTROL: after the boot');
  write(d, { pid: process.pid, startedAt: before });
  assert.equal(lock.acquireSingleton(d), lockOf(d));
  assert.equal(lock.acquireSingleton(d), null, 'CONTROL: the one we just wrote');
  const bare = mk();
  fs.writeFileSync(lockOf(bare), String(process.pid));
  assert.equal(lock.acquireSingleton(bare), lockOf(bare), 'an old bare-number lock naming us was not written by us');
});

test('a live pid is never overruled by the clock (control: a dead one is taken)', () => {
  const other = sleeper();
  const d = mk();
  write(d, { pid: other.pid, startedAt: '1999-01-01T00:00:00Z' });
  assert.equal(lock.acquireSingleton(d), null);
  const dead = mk();
  write(dead, { pid: DEAD, startedAt: '1999-01-01T00:00:00Z' });
  assert.equal(lock.acquireSingleton(dead), lockOf(dead), 'CONTROL');
});

test('a lock from another boot of the machine is stale (control: this boot is held)', { skip: !fs.existsSync('/proc/sys/kernel/random/boot_id') && 'Linux only' }, () => {
  const other = sleeper();
  const here = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const same = mk();
  write(same, { pid: other.pid, bootId: here });
  assert.equal(lock.acquireSingleton(same), null, 'CONTROL');
  const gone = mk();
  write(gone, { pid: other.pid, bootId: '00000000-0000-0000-0000-000000000000' });
  assert.equal(lock.acquireSingleton(gone), lockOf(gone));
});

test('releaseLock removes only a lock that still holds what this process wrote', () => {
  const d = mk();
  const p = lock.acquireSingleton(d);
  write(d, { pid: DEAD });
  assert.equal(lock.releaseLock(p), false);
  assert.ok(fs.existsSync(p), "someone else's lock stays");
  const mine = mk();
  const q = lock.acquireSingleton(mine);
  assert.equal(lock.setLockPort(q, 4321), true);
  assert.equal(lock.readLockHolder(q).port, 4321);
  assert.equal(lock.releaseLock(q), true, 'CONTROL: ours goes, port and all');
  assert.ok(!fs.existsSync(q));
});

test('a lock naming a live process that is not a daemon: exit 2 with the reason, never 0 (control: a dead one is taken over)', async () => {
  const other = sleeper();
  const d = mk();
  write(d, { pid: other.pid });
  const port = await freePort();
  const child = boot(kids, d, port, ['--no-nose']);
  assert.ok(await waitExit(child, 60000), 'it ended' + tail(child));
  assert.equal(child._code, 2, tail(child));
  assert.match(child._stderr, new RegExp(`held by process ${other.pid} .*could not be confirmed.*delete the lock file`));
  assert.ok(!fs.existsSync(path.join(d, 'brain')), 'the brain was not opened');
  assert.equal(lock.readLockHolder(lockOf(d)).pid, other.pid, 'the lock was left');

  write(d, { pid: DEAD });
  const next = boot(kids, d, port, ['--no-nose']);
  assert.ok(await waitServe(next, port), 'CONTROL' + tail(next));
  next.kill();
  await waitExit(next);
});

test('a daemon on the recorded port that holds another folder does not confirm the holder', async () => {
  const other = sleeper();
  const port = await freePort();
  const stranger = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ ok: true, name: 'elifantd', dbPath: path.join(os.tmpdir(), 'someone-else', 'brain') })); });
  await new Promise((r) => stranger.listen(port, '127.0.0.1', r));
  const d = mk();
  write(d, { pid: other.pid, port });
  try {
    const child = boot(kids, d, await freePort(), ['--no-nose']);
    assert.ok(await waitExit(child, 60000), tail(child));
    assert.equal(child._code, 2, tail(child));
    assert.match(child._stderr, /holds .*someone-else/);
  } finally { stranger.close(); }
});

// elifant#81: the starter asks the holder to prove it holds the key BEFORE anything signed is sent to it. A server on the recorded port that says it
// is a keyed daemon of this folder but cannot show the key must not be confirmed, and must be sent nothing signed.
test('a keyed holder that shows no key_proof is not confirmed and is sent nothing signed (CONTROL: one that shows it is confirmed, and is then asked signed)', async () => {
  const other = sleeper();
  const d = mk();
  initKey(d);
  const dbPath = path.join(d, 'brain');
  const stand = async (answer) => {
    const port = await freePort();
    const seen = [];
    const s = http.createServer((q, r) => { seen.push(q.headers); r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(answer(q))); });
    await new Promise((res) => s.listen(port, '127.0.0.1', res));
    return { port, seen, close: () => s.close() };
  };
  const base = { ok: true, name: 'elifantd', key_required: true, dbPath };
  const liar = await stand(() => base);                                               // says keyed, says the folder, shows no proof
  const real = await stand((q) => ({ ...base, key_proof: key.healthProof({ key: key.loadKey(d), nonce: q.headers[key.NONCE_HEADER], dbPath }) }));
  try {
    write(d, { pid: other.pid, port: liar.port });
    const refused = boot(kids, d, await freePort(), ['--no-nose', '--require-key']);
    assert.ok(await waitExit(refused, 60000), tail(refused));
    assert.equal(refused._code, 2, tail(refused));
    assert.match(refused._stderr, /did not show that it holds/);
    assert.ok(liar.seen.length >= 1 && liar.seen.every((h) => !h[key.PROOF_HEADER] && !h[key.TS_HEADER]), 'nothing signed was sent to it');

    write(d, { pid: other.pid, port: real.port });
    const honoured = boot(kids, d, await freePort(), ['--no-nose', '--require-key']);
    assert.ok(await waitExit(honoured, 60000), 'CONTROL' + tail(honoured));
    assert.equal(honoured._code, 0, 'CONTROL: a holder that shows the key is honoured: ' + tail(honoured));
    assert.ok(real.seen.some((h) => h[key.PROOF_HEADER]), 'CONTROL: and only then was it sent a signed request');
  } finally { liar.close(); real.close(); }
});

for (const [what, flags] of [['', []], [' with the owner key on', ['--require-key']]]) {
  test(`a live real daemon is still honoured${what}: its lock records the port it serves, and a second starter exits 0`, async () => {
    const d = mk();
    if (flags.length) initKey(d);
    const port = await freePort();
    const first = boot(kids, d, port, ['--no-nose', ...flags]);
    assert.ok(await waitServe(first, port), tail(first));
    for (let i = 0; i < 100 && lock.readLockHolder(lockOf(d)).port !== port; i++) await sleep(50);
    assert.equal(lock.readLockHolder(lockOf(d)).port, port);
    // Another port, so only the lock's own record can find the holder.
    const port2 = await freePort();
    const second = boot(kids, d, port2, ['--no-nose', ...flags]);
    assert.ok(await waitExit(second, 60000), tail(second));
    assert.equal(second._code, 0, tail(second));
    assert.equal(await health(port2), null);
    assert.ok(await health(port), 'the first still serves');
    first.kill();
    await waitExit(first);
  });
}

// A platform that names no boot (Windows, macOS) is a lock with no bootId, on any platform.
const PRE_BOOT = new Date(Date.now() - os.uptime() * 1000 - 3600e3).toISOString();

test('before this boot, live unrelated pid, no boot id, nobody answering: reclaimed, and it serves', async () => {
  const other = sleeper();
  const d = mk();
  write(d, { pid: other.pid, startedAt: PRE_BOOT, port: await freePort() });
  const port = await freePort();
  const child = boot(kids, d, port, ['--no-nose']);
  assert.ok(await waitServe(child, port), tail(child));
  assert.match(child._stderr, new RegExp(`reclaimed the lock of process ${other.pid}`));
  assert.equal(lock.readLockHolder(lockOf(d)).pid, child.pid);
  child.kill();
  await waitExit(child);
});

test('a lock that looks older than the boot is not taken from a daemon that answers for the folder (a clock step)', async () => {
  const d = mk();
  const port = await freePort();
  const first = boot(kids, d, port, ['--no-nose']);
  assert.ok(await waitServe(first, port), tail(first));
  for (let i = 0; i < 100 && lock.readLockHolder(lockOf(d)).port !== port; i++) await sleep(50);
  write(d, { pid: first.pid, startedAt: PRE_BOOT, port });
  const before = fs.readFileSync(lockOf(d), 'utf8');
  const second = boot(kids, d, await freePort(), ['--no-nose']);
  assert.ok(await waitExit(second, 60000), tail(second));
  assert.equal(second._code, 0, tail(second));
  assert.equal(fs.readFileSync(lockOf(d), 'utf8'), before, 'the lock was not taken');
  assert.ok(await health(port));
  first.kill();
  await waitExit(first);
});

test('reclaimBeforeBoot takes only an old lock with no boot to compare (control: it takes that one)', () => {
  const other = sleeper();
  const take = (o) => { const d = mk(); write(d, { pid: other.pid, ...o }); return lock.reclaimBeforeBoot(lockOf(d), fs.readFileSync(lockOf(d), 'utf8')); };
  assert.ok(take({ startedAt: PRE_BOOT }), 'CONTROL');
  assert.equal(take({}), null, 'written in this boot');
  const here = fs.existsSync('/proc/sys/kernel/random/boot_id') && fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (here) assert.equal(take({ startedAt: PRE_BOOT, bootId: here }), null, 'the boot id says this boot: the clock stepped');
  const d = mk();
  write(d, { pid: other.pid, startedAt: PRE_BOOT });
  const asked = fs.readFileSync(lockOf(d), 'utf8');
  write(d, { pid: other.pid, startedAt: PRE_BOOT, exe: 'someone-newer' });
  assert.equal(lock.reclaimBeforeBoot(lockOf(d), asked), null, 'changed since the holder was asked');
});
