/**
 * The command line fails loudly (elifantic/elifant#33, items 1, 2 and 6): an unknown flag, a value
 * that cannot be used and a port held by someone else all exit non-zero, name what is wrong, and
 * create nothing. Each has its control: the correct form starts.
 *
 * Run with: node --test test/cli-args.test.js   (from daemon/)
 */
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const { BIN, tmp, freePort, sleep, boot, waitServe, waitExit, tail } = require('./_helpers');

const kids = [];
const dirs = [];
const mk = () => { const d = tmp('elifantd-cli-'); dirs.push(d); return d; };

after(async () => {
  for (const k of kids) { try { if (!k._exited) k.kill(); } catch {} }
  await sleep(300);
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

// Run the daemon with `args`; returns once it has exited, or null after `ms` (it is serving).
function run(args, env = {}, ms = 4000) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: ms, env: { ...process.env, ELIFANT_DATA_DIR: '', ELIFANT_PORT: '', ...env } });
}

test('an unknown flag prints the usage to stderr, exits 2, and creates nothing (control: the right flag starts)', async () => {
  const parent = mk();
  const dir = path.join(parent, 'would-be-data');
  for (const args of [['--datadir', dir], ['--data-dir', dir, '--bogus'], ['stray'], ['--prot', '5'], ['-x']]) {
    const r = run(args);
    assert.equal(r.status, 2, JSON.stringify(args) + '\n' + r.stderr);
    assert.match(r.stderr, /unknown argument/);
    assert.match(r.stderr, /Usage: elifantd/);
    assert.deepEqual(fs.readdirSync(parent), [], 'no directory was created: ' + JSON.stringify(args));
  }
  // CONTROL: the correct flag starts the daemon on that dir
  const port = await freePort();
  const child = boot(kids, dir, port);
  assert.ok(await waitServe(child, port), 'the correct flag starts it' + tail(child));
  assert.ok(fs.existsSync(dir));
  child.kill();
  await waitExit(child);
});

test('a value that was given and cannot be used exits 2 and names it, with nothing created (control: --port 0 serves)', async () => {
  const parent = mk();
  const dir = path.join(parent, 'data');
  const cases = [
    [['--data-dir', dir, '--port', 'abc'], {}, /--port "abc" is not a port/],
    [['--data-dir', dir, '--port', '99999'], {}, /--port "99999" is not a port/],
    [['--data-dir', dir, '--port'], {}, /--port needs a value/],
    [['--data-dir', dir, '--port', 'abc'], { ELIFANT_PORT: '23456' }, /--port "abc" is not a port/],
    [['--data-dir'], {}, /--data-dir needs a value/],
    [['--data-dir', dir], { ELIFANT_PORT: 'abc' }, /ELIFANT_PORT "abc" is not a port/],
  ];
  for (const [args, env, re] of cases) {
    const r = run(args, env);
    assert.equal(r.status, 2, JSON.stringify(args) + JSON.stringify(env) + '\n' + r.stderr);
    assert.match(r.stderr, re);
    assert.deepEqual(fs.readdirSync(parent), [], 'nothing created');
  }
  // CONTROL: 0 is a valid port: the daemon serves on one the OS picked
  const child = boot(kids, dir, 0);
  const end = Date.now() + 120000;   // a fresh brain takes ~25 s to initialise on a slow box
  let line = '';
  while (Date.now() < end && !child._exited) {
    const m = child._stdout.match(/serving http:\/\/127\.0\.0\.1:(\d+)/);
    if (m) { line = m[1]; break; }
    await sleep(100);
  }
  assert.ok(line && Number(line) > 0, '--port 0 served on an ephemeral port' + tail(child));
  child.kill();
  await waitExit(child);
});

test('a port held by a process that does not own this data dir exits 2, says so, and leaves no lock', async () => {
  const dir = mk();
  const port = await freePort();
  const holder = net.createServer();
  await new Promise((resolve) => holder.listen(port, '127.0.0.1', resolve));
  try {
    const child = boot(kids, dir, port);
    assert.ok(await waitExit(child, 20000), 'the daemon exited' + tail(child));
    assert.equal(child._code, 2, 'exit 2, not a quiet 0' + tail(child));
    assert.match(child._stderr, new RegExp(`port ${port} on 127\\.0\\.0\\.1 is held by a process that does not own this data dir`));
    assert.ok(!fs.existsSync(path.join(dir, 'elifantd.lock')), 'the lock file is gone');
    assert.ok(!fs.existsSync(path.join(dir, 'brain')), 'the brain was never opened');
  } finally {
    await new Promise((resolve) => holder.close(resolve));
  }
  // CONTROL: the same data dir and port, once the port is free, starts
  const again = boot(kids, dir, port);
  assert.ok(await waitServe(again, port), 'it starts when the port is free' + tail(again));
  again.kill();
  await waitExit(again);
});

function getWithOrigin(port, origin) {
  return new Promise((resolve, reject) => {
    const r = require('node:http').get({ host: '127.0.0.1', port, path: '/health', headers: origin ? { origin } : {}, timeout: 3000, agent: false }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => { let json; try { json = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json, headers: res.headers }); });
    });
    r.on('error', reject);
  });
}

test('--allow-origin is a known flag: the daemon starts with it and admits that origin, and without it the origin is 403 (a misspelt one exits 2)', async () => {
  const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  // a misspelt flag and a flag with nothing after it are refused before anything is created
  const parent = mk();
  const dir0 = path.join(parent, 'data');
  for (const [args, re] of [
    [['--data-dir', dir0, '--allow-orign', EXT], /unknown argument "--allow-orign"/],
    [['--data-dir', dir0, '--allow-origin'], /--allow-origin needs a value/],
    [['--data-dir', dir0, '--allow-origin='], /--allow-origin needs a value/],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, JSON.stringify(args) + '\n' + r.stderr);
    assert.match(r.stderr, re);
    assert.deepEqual(fs.readdirSync(parent), [], 'nothing created: ' + JSON.stringify(args));
  }

  // with the flag (both spellings, repeated): the daemon starts, says its origin rule is custom, and admits that origin
  const dir = mk();
  const port = await freePort();
  const child = boot(kids, dir, port, ['--allow-origin', EXT, '--allow-origin=https://app.example.test']);
  assert.ok(await waitServe(child, port), 'it starts with --allow-origin' + tail(child));
  const yes = await getWithOrigin(port, EXT);
  assert.equal(yes.status, 200);
  assert.equal(yes.headers['access-control-allow-origin'], EXT);
  assert.equal(yes.json.origin_policy, 'custom');
  assert.equal((await getWithOrigin(port, 'https://app.example.test')).status, 200, 'the second, repeated one too');
  assert.equal((await getWithOrigin(port, 'https://not-added.example.test')).status, 403, 'an origin that was not added is still refused');
  assert.equal((await getWithOrigin(port, 'null')).status, 403, 'and the opaque origin');
  child.kill();
  await waitExit(child);

  // CONTROL: the same daemon without the flag refuses that origin and says its rule is the default
  const dir2 = mk();
  const port2 = await freePort();
  const plain = boot(kids, dir2, port2);
  assert.ok(await waitServe(plain, port2), 'it starts without the flag' + tail(plain));
  assert.equal((await getWithOrigin(port2, EXT)).status, 403, 'without --allow-origin the extension is refused');
  assert.equal((await getWithOrigin(port2)).json.origin_policy, 'default');
  plain.kill();
  await waitExit(plain);
});

test('an allowed origin that is not an origin exits 2 and names it, from the flag and from the variable (control: a good one starts)', async () => {
  const parent = mk();
  const dir = path.join(parent, 'data');
  for (const v of ['*', 'null', 'localhost:5173', 'http://localhost:5173/', 'https://app.example.test:443', 'ftp://x.test', 'chrome-extension://UPPER']) {
    const viaFlag = run(['--data-dir', dir, '--allow-origin', v]);
    assert.equal(viaFlag.status, 2, `flag ${v}\n${viaFlag.stderr}`);
    assert.match(viaFlag.stderr, /--allow-origin ".*" is not an origin/);
    const viaEnv = run(['--data-dir', dir], { ELIFANT_ALLOW_ORIGINS: v });
    assert.equal(viaEnv.status, 2, `variable ${v}\n${viaEnv.stderr}`);
    assert.match(viaEnv.stderr, /ELIFANT_ALLOW_ORIGINS ".*" is not an origin/);
    assert.deepEqual(fs.readdirSync(parent), [], 'nothing created: ' + v);
  }
  // CONTROL: the good forms start the daemon, from the variable too
  const port = await freePort();
  const { spawn } = require('node:child_process');
  const { BIN } = require('./_helpers');
  const child = spawn(process.execPath, [BIN, '--data-dir', dir, '--port', String(port)], { env: { ...process.env, ELIFANT_ALLOW_ORIGINS: 'http://localhost:5173, https://app.example.test' }, stdio: 'ignore' });
  child._exited = false; child.on('exit', () => { child._exited = true; });
  kids.push(child);
  assert.ok(await waitServe(child, port), 'a valid variable starts it');
  assert.equal((await getWithOrigin(port, 'http://localhost:5173')).status, 200, 'and admits its origins');
  assert.equal((await getWithOrigin(port, 'https://other.example.test')).status, 403);
  child.kill();
  await waitExit(child);
});

test('the other quiet exit stays exit 0: another live daemon holds this data dir lock', async () => {
  const dir = mk();
  const port = await freePort();
  const first = boot(kids, dir, port);
  assert.ok(await waitServe(first, port), 'first serves' + tail(first));
  const second = boot(kids, dir, await freePort());
  assert.ok(await waitExit(second, 20000));
  assert.equal(second._code, 0, 'the owner of this brain is already serving it: not a failure');
  first.kill();
  await waitExit(first);
});
