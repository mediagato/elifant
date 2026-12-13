/**
 * elifantd DAEMON integration test (bin/elifantd.js).
 *
 * Boots the REAL daemon as a child process (plain node) against a throwaway data dir +
 * port, and proves the daemon path end to end:
 *
 *   1. boots a fresh brain and serves /health
 *   2. reclaims a stale lock left by a hard-killed daemon and re-serves
 *   3. a second daemon against a live-held brain exits WITHOUT becoming a 2nd writer
 *
 * Uses an ephemeral port (NOT 11436) and a temp data dir, so a live daemon on this
 * machine is never touched. Asserts on OBSERVABLE state (serves / stops serving)
 * rather than exit codes — on Windows a kill is a force-terminate (null code, stale
 * lock left, reclaimed next boot); on Linux it is a graceful SIGTERM. Both are correct.
 *
 * Run with: node --test test/elifantd-daemon.test.js   (from daemon/)
 */
'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { tmp, freePort, sleep, boot, health, waitServe, waitStopServing, waitExit, tail } = require('./_helpers');

const kids = [];
const tmpDirs = [];
const mk = () => { const d = tmp('elifantd-it-'); tmpDirs.push(d); return d; };

after(async () => {
  for (const k of kids) { try { if (!k._exited) k.kill(); } catch {} }
  await sleep(300);
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

test('boots a fresh brain and serves /health', async () => {
  const dir = mk();
  const port = await freePort();
  const A = boot(kids, dir, port);
  const h = await waitServe(A, port);
  assert.ok(h, 'daemon served /health within timeout' + tail(A));
  assert.equal(h.status, 200);
  assert.equal(JSON.parse(h.body).ok, true, '/health reports ok');

  A.kill();
  assert.ok(await waitStopServing(port), 'daemon stopped serving after kill');
});

test('reclaims a stale lock and re-serves', async () => {
  const dir = mk();

  const portA = await freePort();
  const A = boot(kids, dir, portA);
  assert.ok(await waitServe(A, portA), 'first daemon served');

  A.kill(); // force-kill on Windows leaves the lock; graceful on Linux releases it — both fine
  assert.ok(await waitStopServing(portA), 'first daemon stopped');
  assert.ok(await waitExit(A), 'first daemon process exited');

  const portB = await freePort();
  const B = boot(kids, dir, portB);
  const hB = await waitServe(B, portB);
  assert.ok(hB, 'second daemon reclaimed the brain and served' + tail(B));

  B.kill();
  assert.ok(await waitStopServing(portB), 'second daemon stopped');
});

test('a second daemon against a live-held brain exits without becoming a second writer', async () => {
  const dir = mk();

  const portA = await freePort();
  const A = boot(kids, dir, portA);
  assert.ok(await waitServe(A, portA), 'holder daemon served');

  // Same dir, DIFFERENT port: the port is free, but the live singleton lock is held —
  // so B must bail via the lock guard, not bind a second writer.
  const portB = await freePort();
  const B = boot(kids, dir, portB);
  assert.ok(await waitExit(B, 12000), 'second daemon exited instead of running' + tail(B, 8));
  assert.equal(await health(portB), null, 'second daemon never served (no second writer)');
  assert.ok((await health(portA)), 'the original holder is still serving');

  A.kill();
  assert.ok(await waitStopServing(portA), 'holder stopped');
});
