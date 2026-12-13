/**
 * The seam a face builds on: createDaemon, its routes behind the gates, the Doctor page, and the package's entry points.
 *
 * Run with: node --test test/shell-seam.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const { tmp, freePort, health } = require('./_helpers');
const elifantd = require('../src');
const doctorHtml = require('../src/doctor');
const { ok } = require('../src/http');

const DAEMON = path.join(__dirname, '..');
const dir = tmp('elifantd-seam-');
const seen = {};
const shell = {
  async route(method, p, req, res) {
    if (p === '/health') { ok(res, { name: 'the shell took it' }); return true; }
    if (method === 'GET' && p === '/shell/hello') { ok(res, { hello: true }); return true; }
    return false;
  },
  routes: [{ method: 'GET', path: '/shell/hello' }, { method: 'GET', path: '/health' }],
};

let d;
function request(reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: d.port, path: reqPath, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        let json;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, text, json, headers: res.headers });
      });
    }).on('error', reject);
  });
}

before(async () => {
  d = elifantd.createDaemon({
    dataDir: dir, port: 0, nose: false, name: 'a-face', displayName: "Test's <face>", version: '9.8.7', routes: [shell],
    beforeOpen: (given) => { seen.dir = given; seen.lockAtBeforeOpen = fs.existsSync(path.join(given, 'elifantd.lock')); },
  });
  await d.start();
});
after(async () => { await d.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

test('start() serves on a live port, with beforeOpen run before the lock file exists', async () => {
  assert.ok(d.port > 0);
  assert.equal(d.dataDir, dir);
  assert.equal(seen.dir, dir);
  assert.equal(seen.lockAtBeforeOpen, false);
  assert.ok(fs.existsSync(path.join(dir, 'elifantd.lock')), 'CONTROL: the lock is there once it serves');
});

test('a shell route is reachable, and sits behind the gates', async () => {
  const yes = await request('/shell/hello');
  assert.deepEqual([yes.status, yes.json], [200, { hello: true }]);
  assert.equal((await request('/shell/hello', { origin: 'https://example.com' })).status, 403);
  assert.equal((await request('/shell/hello', { host: 'evil.example:80' })).status, 403);
});

test('a shell route cannot replace a built-in one', async () => {
  const h = (await request('/health')).json;
  assert.equal(h.name, 'a-face');
  assert.equal(h.shell_version, '9.8.7');
  assert.equal(h.version, require('../package.json').version);
});

test('GET / is a 302 to /doctor, and /doctor is 200 text/html with a script that parses', async () => {
  const root = await request('/');
  assert.deepEqual([root.status, root.headers.location], [302, '/doctor']);
  const page = await request('/doctor');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.match(page.text, /<h1>Test&#39;s &#60;face&#62; &middot; Doctor<\/h1>/);
  assert.ok(!page.text.includes('<face>'), 'the name is never markup');
  new vm.Script(page.text.split('<script>')[1].split('</script>')[0]);
  assert.match(doctorHtml(), /<title>elifantd &middot; Doctor<\/title>/);
});

test('one daemon per process; a second start is refused and the first keeps serving', async () => {
  await assert.rejects(elifantd.createDaemon({ dataDir: tmp('elifantd-seam2-'), port: 0 }).start(), /already running in this process/);
  assert.equal((await request('/health')).status, 200);
});

test('a misspelt or malformed option is refused', () => {
  for (const bad of [{ allowedOrigin: [] }, { routes: [{}] }, { nose: 'off' }, { beforeOpen: 1 }]) {
    assert.throws(() => elifantd.createDaemon(bad), elifantd.config.ConfigError, JSON.stringify(bad));
  }
});

test('the named exports a host re-exports are there', () => {
  for (const k of ['createDaemon', 'start', 'stop', 'route', 'allowedOrigin', 'hostAllowed', 'importRejectReason', 'startBackfill',
    'startDailySnapshot', 'stopDailySnapshot', 'catchUpSnapshot', 'startKeeper', 'stopKeeper', 'keeperIdleFor', 'waitForDaemon',
    'isAlive', 'readLockHolder', 'readMigrationMarker']) assert.equal(typeof elifantd[k], 'function', k);
  assert.equal(elifantd.HOST, '127.0.0.1');
  assert.equal(elifantd.PORT, d.port, 'PORT is read when asked');
  assert.equal(elifantd.DEFAULTS.startupCeilMs, 90000);
  assert.equal(elifantd.brain, require('@mediagato/elifant'));
});

// By package name, through `exports`, in a fresh process: a self-reference resolves from inside the package.
const run = (code) => JSON.parse(execFileSync(process.execPath, ['-e', code], { cwd: DAEMON, encoding: 'utf8' }));

test('"./connect" loads without loading the kernel (CONTROL: "." loads it)', () => {
  const loaded = (name) => run(`require('${name}'); console.log(JSON.stringify(Object.keys(require.cache).some((k) => k === require.resolve('@mediagato/elifant'))))`);
  assert.equal(loaded('@mediagato/elifantd/connect'), false);
  assert.equal(loaded('@mediagato/elifantd'), true);
});

test('every entry point in `exports` resolves; a deep path does not', () => {
  const got = run(`const k = (n) => Object.keys(require(n)).sort();
    let deep = null; try { require('@mediagato/elifantd/src/config.js'); } catch (e) { deep = e.code; }
    console.log(JSON.stringify({ http: k('@mediagato/elifantd/http'), bell: k('@mediagato/elifantd/bell'),
      connect: k('@mediagato/elifantd/connect'), embed: k('@mediagato/elifantd/embed').includes('embedText'),
      version: require('@mediagato/elifantd/package.json').version, deep }))`);
  assert.deepEqual(got.http, ['bad', 'corsHeaders', 'notFound', 'ok', 'readBinaryBody', 'readJsonBody', 'send']);
  assert.deepEqual(got.bell, ['NEEDS_DECISION', 'needsDecisionFeed', 'openDecisions']);
  assert.deepEqual(got.connect, ['DEFAULTS', 'connect', 'isAlive', 'ownerKeyHeaders', 'readLockHolder', 'readMigrationMarker', 'waitForDaemon']);
  assert.equal(got.embed, true);
  assert.equal(got.deep, 'ERR_PACKAGE_PATH_NOT_EXPORTED');
});

test('stop() gives the brain, the lock, the port and the configuration back, and the daemon starts again', async () => {
  const port = d.port;
  await d.stop();
  assert.equal(await health(port), null);
  assert.equal(fs.existsSync(path.join(dir, 'elifantd.lock')), false);
  assert.equal(elifantd.config.resolveName(), 'elifantd', 'the options are gone');
  await d.start();
  assert.equal((await request('/health')).json.name, 'a-face');
});

test('a refused start rejects with a code and leaves nothing behind', async () => {
  await d.stop();
  const taken = await freePort();
  const holder = http.createServer((q, r) => r.end()).listen(taken, '127.0.0.1');
  await new Promise((r) => holder.once('listening', r));
  const other = tmp('elifantd-seam3-');
  try {
    await assert.rejects(elifantd.createDaemon({ dataDir: other, port: taken, nose: false }).start(), (e) => e.code === 'PORT_TAKEN');
    assert.equal(fs.existsSync(path.join(other, 'elifantd.lock')), false);
    assert.equal(fs.existsSync(path.join(other, 'brain')), false);
    await d.start();
    assert.ok(d.port > 0, 'CONTROL: the next start works');
  } finally { holder.close(); fs.rmSync(other, { recursive: true, force: true }); }
});
