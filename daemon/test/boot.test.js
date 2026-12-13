/**
 * D1 boot test: the daemon package starts, answers /health, refuses a second copy on
 * the same data dir, and releases its lock when it stops.
 *
 * Run with: node --test test/boot.test.js   (from daemon/)
 */
'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tmp, freePort, sleep, boot, health, waitServe, waitStopServing, waitExit, tail } = require('./_helpers');

const kids = [];
const dirs = [];

after(async () => {
  for (const k of kids) { try { if (!k._exited) k.kill(); } catch {} }
  await sleep(300);
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

test('boots, serves /health, refuses a second copy on the same data dir, and releases the lock on stop', async () => {
  const dir = tmp('elifantd-boot-');
  dirs.push(dir);
  const port = await freePort();
  const first = boot(kids, dir, port);

  const h = await waitServe(first, port);
  assert.ok(h, 'first copy served /health' + tail(first));
  const body = JSON.parse(h.body);
  assert.equal(body.ok, true);
  assert.equal(body.name, 'elifantd');
  assert.ok(body.version, 'carries the daemon version');
  assert.match(body.kernel, /^\d+\.\d+\.\d+/, 'carries the kernel version');
  assert.equal(body.memory_count, 0, 'a fresh brain holds no memories');

  // The one line on stdout after listen.
  const end = Date.now() + 5000;
  while (!first._stdout.includes('serving') && Date.now() < end) await sleep(50);
  assert.equal(first._stdout.trim(),
    `elifantd ${body.version} serving http://127.0.0.1:${port}  data: ${dir}`);

  const lockFile = path.join(dir, 'elifantd.lock');
  assert.ok(fs.existsSync(lockFile), 'the holder wrote its lock');

  // POSITIVE CONTROL: a second copy on the SAME data dir (a different, free port) must
  // exit 0 without serving, while the first still answers.
  const port2 = await freePort();
  const second = boot(kids, dir, port2);
  assert.ok(await waitExit(second, 15000), 'second copy exited' + tail(second, 8));
  assert.equal(second._code, 0, 'second copy exits 0, not an error');
  assert.equal(await health(port2), null, 'second copy never served');
  assert.ok(await health(port), 'the first copy still answers');
  assert.ok(fs.existsSync(lockFile), 'the second copy did not remove the first copy lock');

  first.kill('SIGTERM');
  assert.ok(await waitStopServing(port), 'first copy stopped serving');
  assert.ok(await waitExit(first), 'first copy exited');
  if (process.platform === 'win32') {
    // A kill on Windows is a force-terminate: no shutdown handler runs, so the lock is
    // left behind and reclaimed on the next boot (elifantd-daemon.test.js covers that).
    // The lock-removal assertion is skipped here. CI is Linux.
  } else {
    assert.ok(!fs.existsSync(lockFile), 'the lock file is gone after a graceful stop');
  }
});

test('an unknown path answers 404 naming the method and path', async () => {
  const dir = tmp('elifantd-404-');
  dirs.push(dir);
  const port = await freePort();
  const child = boot(kids, dir, port);
  assert.ok(await waitServe(child, port), 'served' + tail(child));
  const res = await fetch(`http://127.0.0.1:${port}/nope`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'GET /nope not handled' });
  child.kill();
  await waitExit(child);
});
