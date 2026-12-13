/**
 * elifant#70 a to c: a relative data dir, a second starter on a first run, and the export's file name.
 *
 * Run with: node --test test/read-leftovers.test.js   (from daemon/)
 */
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { tmp, freePort } = require('./_helpers');
const { startDaemon, brain, config } = require('./_inproc');
const { connect, readLockHolder } = require('../src/connect');

const dirs = [];
const dir = (p) => { const d = tmp(p); dirs.push(d); return d; };
const pids = new Set();
after(() => {
  for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch {} }
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

test('a relative data dir is made absolute where it is given', () => {
  config.reset();
  for (const got of [
    config.resolveDataDir(['--data-dir', 'data'], {}),
    config.resolveDataDir(['--data-dir=data'], {}),
    config.resolveDataDir([], { ELIFANT_DATA_DIR: 'data' }),
  ]) assert.equal(got, path.resolve('data'));
  config.configure({ dataDir: 'data' });
  assert.equal(config.resolveDataDir([], {}), path.resolve('data'));
  config.reset();
});

// A lock held by a live process that is not serving yet, as a first daemon's is while it creates the brain.
function holder(d, port) {
  const child = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  pids.add(child.pid);
  fs.writeFileSync(path.join(d, 'elifantd.lock'), JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString(), port }));
  return child;
}

function serveLater(port, afterMs, d) {
  const s = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ ok: true, name: 'x', dbPath: path.join(d, 'brain') })); });
  const t = setTimeout(() => s.listen(port, '127.0.0.1'), afterMs);
  return () => { clearTimeout(t); s.close(); };
}

test('a face whose daemon gave way keeps waiting while the lock holder is alive', async () => {
  const d = dir('elifantd-second-');
  const port = await freePort();
  holder(d, port);
  const stop = serveLater(port, 6000, d);
  try { assert.equal(await connect({ port, dataDir: d, spawn: true }), `http://127.0.0.1:${port}`); }
  finally { stop(); }
});

test('it stops waiting when the holder dies, and does not wait for a holder of another port', async () => {
  const d = dir('elifantd-second-');
  const port = await freePort();
  const child = holder(d, port);
  const began = Date.now();
  setTimeout(() => child.kill('SIGKILL'), 4000);
  await assert.rejects(connect({ port, dataDir: d, spawn: true }), (e) => e.reason === 'exited');
  assert.ok(Date.now() - began >= 3500 && Date.now() - began < 30000, `rejected after ${Date.now() - began} ms`);
  const other = dir('elifantd-second-');
  holder(other, await freePort());
  const again = Date.now();
  await assert.rejects(connect({ port: await freePort(), dataDir: other, spawn: true }), (e) => e.reason === 'exited');
  assert.ok(Date.now() - again < 30000, 'no ceiling is waited out');
});

test('two faces connecting at once on a first run are both served', async (t) => {
  const d = dir('elifantd-two-');
  const port = await freePort();
  t.after(() => { const held = readLockHolder(path.join(d, 'elifantd.lock')); if (held) pids.add(held.pid); });
  const face = () => connect({ port, dataDir: d, spawn: true, startupCeilMs: 240000 });   // it creates a brain (elifant#75)
  const got = await Promise.allSettled([face(), face()]);
  assert.deepEqual(got.map((r) => r.status === 'fulfilled' ? r.value : r.reason.message), [`http://127.0.0.1:${port}`, `http://127.0.0.1:${port}`]);
});

// The status and headers, then the body to its end. A response that never ends (a 500 carrying the export's length) fails here.
function answer(port, p) {
  return new Promise((resolve, reject) => {
    const q = http.get({ host: '127.0.0.1', port, path: p, agent: false }, (r) => {
      r.resume();
      r.on('end', () => { clearTimeout(t); resolve({ status: r.statusCode, headers: r.headers }); });
    });
    const t = setTimeout(() => { reject(new Error(`GET ${p} did not finish in 30 s`)); q.destroy(); }, 30000);
    q.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

test('GET /export serves a brain whose name does not fit a header', async () => {
  const d = await startDaemon();
  try {
    for (const name of ['\u041c\u043e\u0437\u0433', 'a "quoted"; name']) {
      await brain.setName(name);
      const r = await answer(d.port, '/export');
      assert.equal(r.status, 200, name);
      const m = /^attachment; filename="([ !#-\[\]-~]+\.tar)"(?:; filename\*=UTF-8''([A-Za-z0-9%._~-]+))?$/.exec(r.headers['content-disposition']);
      assert.ok(m && m[2], r.headers['content-disposition']);
      assert.ok(decodeURIComponent(m[2]).startsWith(name + '-'), decodeURIComponent(m[2]));
    }
  } finally { await d.close(); }
});
