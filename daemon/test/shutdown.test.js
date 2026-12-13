/**
 * The daemon stops when it is told to (elifant#68): a request that never finishes does not hold it, and a brain that never
 * closes does not either.
 *
 * Run with: node --test test/shutdown.test.js
 */
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const router = require('../src/http/router');
const config = require('../src/config');
const { BIN, tmp, freePort, sleep, boot, waitServe, waitExit, tail } = require('./_helpers');

const kids = [];
const dirs = [];
const socks = [];
const mk = () => { const d = tmp('elifantd-stop-'); dirs.push(d); return d; };
const lockOf = (d) => path.join(d, 'elifantd.lock');
const posix = process.platform !== 'win32';

after(async () => {
  for (const s of socks) s.destroy();
  for (const k of kids) { try { if (!k._exited) k.kill('SIGKILL'); } catch {} }
  await sleep(300);
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

// A POST whose body never arrives.
async function halfRequest(port) {
  const s = net.connect(port, '127.0.0.1');
  socks.push(s);
  s.on('error', () => {});
  await new Promise((r) => s.once('connect', r));
  s.write(`POST /memory HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"file`);
  await sleep(300);
}

test('the server limits how long a request may take to arrive', async () => {
  config.configure({ port: 0 });
  const server = await router.start();
  try {
    assert.equal(server.headersTimeout, 20000);
    assert.equal(server.requestTimeout, 120000);
  } finally { await router.stop(); }
});

// elifant#73. The limit: 20 s for the headers plus one 5 s check, and slack. A server that checks every 30 s misses it.
test('a half-sent header is closed by the running server with a 408', async () => {
  config.configure({ port: 0 });
  const server = await router.start();
  const s = net.connect(server.address().port, '127.0.0.1');
  socks.push(s);
  let cap;
  try {
    let got = '';
    s.on('data', (c) => (got += c));
    s.on('error', () => {});
    const t0 = Date.now();
    const closed = new Promise((r) => { s.once('close', () => r(true)); cap = setTimeout(() => r(false), 27000); });
    s.once('connect', () => s.write(`GET /health HTTP/1.1\r\nHost: 127.0.0.1:${server.address().port}\r\nX-Half: `));
    assert.ok(await closed, 'still open 27 s after it was opened');
    assert.match(got, /^HTTP\/1\.1 408 /);
    assert.ok(Date.now() - t0 >= 19000, 'CONTROL: not closed before the headers limit');
  } finally {
    clearTimeout(cap);
    s.destroy();
    await router.stop();
  }
});

for (const half of [false, true]) {
  test(`SIGTERM ${half ? 'with one half-sent request open' : 'with no connection open (control)'}: gone inside the deadline, exit 0, lock removed`, { skip: !posix && 'no SIGTERM handler on Windows' }, async () => {
    const d = mk();
    const port = await freePort();
    const child = boot(kids, d, port, ['--no-nose']);
    assert.ok(await waitServe(child, port), tail(child));
    if (half) await halfRequest(port);
    assert.ok(fs.existsSync(lockOf(d)), 'CONTROL: the lock is there');
    child.kill('SIGTERM');
    assert.ok(await waitExit(child, 10000), 'still alive after 10 s' + tail(child));
    assert.equal(child._code, 0, tail(child));
    assert.ok(!fs.existsSync(lockOf(d)), 'the lock is gone');
  });
}

test('SIGTERM when the brain never finishes closing: the deadline ends the process, exit 1, lock removed', { skip: !posix && 'no SIGTERM handler on Windows' }, async () => {
  const d = mk();
  const port = await freePort();
  const stuck = path.join(mk(), 'stuck.js');
  fs.writeFileSync(stuck, `require(${JSON.stringify(require.resolve('@mediagato/elifant'))}).close = () => new Promise(() => {});\nsetInterval(() => {}, 1000);\n`);
  const child = spawn(process.execPath, ['--require', stuck, BIN, '--data-dir', d, '--port', String(port), '--no-nose'], { stdio: ['ignore', 'pipe', 'pipe'] });
  child._stderr = '';
  child.stderr.on('data', (c) => (child._stderr += c));
  child.stdout.resume();
  child.on('exit', (code) => { child._exited = true; child._code = code; });
  kids.push(child);
  assert.ok(await waitServe(child, port), tail(child));
  child.kill('SIGTERM');
  assert.ok(await waitExit(child, 10000), 'still alive after 10 s' + tail(child));
  assert.equal(child._code, 1, tail(child));
  assert.match(child._stderr, /did not finish within 8 s/);
  assert.ok(!fs.existsSync(lockOf(d)), 'the lock is gone');
});
