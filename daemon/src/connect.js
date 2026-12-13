'use strict';
/**
 * What a face (a desktop app, a tray app, a stdio relay) needs to reach the daemon: connect to the one that is running,
 * or start it and wait for it. This module never loads the kernel: a relay requires it in a process that never opens a
 * brain.
 *
 * connect() only ever returns the base URL of a daemon that holds THIS data dir. A daemon on the port that holds another folder
 * (another user's, another install's) is refused with an error whose `code` is 'NOT_YOURS': its message names both folders and
 * says to start your own daemon on a free port. The same code is used for a /health with no dbPath (the folder cannot be shown
 * to be this one), and nothing is spawned onto a port a live daemon already answers on. The folders are compared as the
 * platform compares them: resolved, no trailing separator, case-folded on Windows and macOS.
 */
const childProcess = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const config = require('./config');
const { waitForDaemon, DEFAULTS } = require('./wait');
const { readMigrationMarker } = require('./nose');
const { isAlive, readLockHolder, lockHolderIsLive } = require('./lock');
const key = require('./key');
const { sameFolder } = require('./folder');

const BIN = path.join(__dirname, '..', 'bin', 'elifantd.js');
const PROBE_TIMEOUT_MS = 900;

// The headers that prove one request holds the owner key of `dataDir` (key.js says what the proof covers). `path` is the
// pathname plus query exactly as it will be sent; `body` is the request's bytes (a Buffer or a string) exactly as they will
// be sent, and absent for a request with none: a proof made for one body is refused for any other. A proof is good for 120
// seconds, so make one per request.
function ownerKeyHeaders({ dataDir, key: bytes, method = 'GET', path: p, body } = {}) {
  const ts = String(Math.floor(Date.now() / 1000));
  const use = bytes || key.loadKey(dataDir || config.resolveDataDir());
  return key.signHeaders({ key: use, method, path: p, ts, body });
}

// GET /health: the parsed body of a 200, or null for anything else.
function probe(port, headers = {}) {
  return new Promise((resolve) => {
    const req = http.get({ host: config.HOST, port, path: '/health', headers, agent: false, timeout: PROBE_TIMEOUT_MS }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('error', () => resolve(null));
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(JSON.parse(text) || null); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

function spawnDaemon(dataDir, port, log) {
  // stdout/stderr go to a real file, not 'ignore'. The daemon's own log() tees to logs/elifantd.log, but everything ELSE
  // it prints — console.error, kernel reopen notices, uncaught stack traces — would otherwise vanish, and that discard is
  // the difference between a one-look diagnosis and a day of archaeology. Fall back to 'ignore' only if the log dir
  // itself can't be opened (the daemon still runs, just quieter).
  let stdio = 'ignore';
  try {
    const logDir = path.join(dataDir, 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const fd = fs.openSync(path.join(logDir, 'elifantd-stdio.log'), 'a');
    stdio = ['ignore', fd, fd];
  } catch (e) { log(`could not open elifantd-stdio.log, daemon output will be discarded: ${e.message}`); }
  // A key file in the data dir means the owner wants the key on. A daemon started without it would be refused by the very
  // connect() that started it, so start it with --require-key unless the caller said a keyless daemon is meant.
  const keyed = fs.existsSync(key.keyPath(dataDir)) && process.env.ELIFANT_ALLOW_KEYLESS !== '1';
  const args = [BIN, '--data-dir', dataDir, '--port', String(port)];
  if (keyed) args.push('--require-key');
  log(keyed ? 'starting the daemon with --require-key (a key file is in the data dir)' : 'starting the daemon without --require-key');
  const child = childProcess.spawn(process.execPath, args, {
    detached: true,   // outlive the face — the brain stays reachable
    stdio,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },   // a face whose execPath is Electron runs the daemon as plain node
  });
  const state = { gone: false };
  child.on('exit', () => { state.gone = true; });
  child.on('error', (e) => { state.gone = true; log(`could not start the daemon: ${e.message}`); });
  child.unref();
  if (Array.isArray(stdio)) { try { fs.closeSync(stdio[1]); } catch {} }   // the child holds its own dup of the fd
  log(`spawned elifantd (detached) pid ${child.pid}`);
  return state;
}

// With the owner key on, an unsigned /health answers only the minimum. Two things are proved before anything else is trusted.
// First, THE DAEMON holds the key: a fresh nonce goes with an unsigned /health and the answer must carry a key_proof that only
// the key makes, for this nonce and this data dir's brain folder (an impostor on the port has no key to make it with, and an
// answer captured earlier is for another nonce). Nothing signed is sent to a daemon that cannot show it. Second, it takes OUR
// key: the key is never sent, a proof is, and the full answer comes back only for a proof it accepts.
// Returns the full /health answer it earned.
async function checkOwnerKey(port, dataDir) {
  const nonce = key.makeNonce();
  const bytes = key.loadKey(dataDir);
  const first = await probe(port, { [key.NONCE_HEADER]: nonce });
  if (!key.answerShowsKey({ answer: first, nonce, dataDir, key: bytes })) {
    const err = new Error(`the daemon on port ${port} requires an owner key and did not show that it holds the one in ${dataDir} (another data dir's daemon, or not a daemon of this key at all): it is not yours. Start your own daemon for ${path.resolve(dataDir)} on a free port.`);
    err.code = 'NOT_YOURS';
    throw err;
  }
  const body = await probe(port, ownerKeyHeaders({ dataDir, key: bytes, method: 'GET', path: '/health' }));
  if (!body || !('memory_count' in body)) {
    throw new Error(`the daemon on port ${port} requires an owner key and did not accept the one in ${dataDir} (another data dir's daemon, or clocks more than ${key.WINDOW_SECONDS} s apart)`);
  }
  return body;
}

// Does the daemon whose full /health this is hold `dataDir`? Its dbPath is <data dir>/brain.
function holdsFolder(health, dataDir) {
  if (!health || typeof health.dbPath !== 'string' || !health.dbPath) return { ok: false, holds: null };
  const holds = path.dirname(health.dbPath);
  return { ok: sameFolder(holds, dataDir), holds };
}

function notYours(port, dataDir, holds) {
  const what = holds === null ? 'a folder it does not name (its /health carries no dbPath)' : holds;
  const err = new Error(`the daemon on port ${port} holds ${what}, not ${path.resolve(dataDir)}: it is not yours. Start your own daemon for ${path.resolve(dataDir)} on a free port.`);
  err.code = 'NOT_YOURS';
  return err;
}

// Connect-or-spawn. Resolves with the base URL once /health answers. When nothing answers and `spawn` is true the daemon
// is started detached. The wait is waitForDaemon's (wait.js): the failure test is "did the daemon process die", never a
// stopwatch. With `spawn: false` there is no process to wait for, so it rejects at once, unless a live daemon is upgrading
// its memory. The rejection carries `reason`: 'exited' or 'ceiling'.
//
// A daemon with the owner key on is also asked to accept the key of `dataDir`; every request the caller then makes needs
// its own ownerKeyHeaders().
async function connect({ port, spawn = false, dataDir, onMigrating, log = () => {}, ...timing } = {}) {
  const dir = dataDir || config.resolveDataDir();
  const at = port === undefined ? config.resolvePort() : port;
  if (!Number.isInteger(at) || at < 1 || at > 65535) throw new config.ConfigError(`connect needs the daemon's port, not "${at}"`);
  const base = `http://${config.HOST}:${at}`;

  let health = await probe(at);
  if (!health) {
    const child = spawn ? spawnDaemon(dir, at, log) : { gone: true };
    // Ours exits at once when another daemon holds the lock, such as one another face started a moment ago that is still
    // creating the brain: that one is what to wait for, while it lives and its lock names this port (elifant#70).
    const anotherStarting = () => {
      const holder = readLockHolder(path.join(dir, 'elifantd.lock'));
      return !!holder && (!holder.port || holder.port === at) && lockHolderIsLive(holder);
    };
    const res = await waitForDaemon({
      ...timing,
      isHealthy: async () => { health = await probe(at); return !!health; },
      // True only when the migration marker exists AND the process that wrote it is alive: a stale marker from a crashed
      // migration must NOT make us wait for ever.
      isMigrating: () => { const m = readMigrationMarker(dir); return !!(m && isAlive(m.pid)); },
      isAlive: () => !child.gone || (spawn && anotherStarting()),
      onMigrating,
      log,
    });
    if (!res.ok) {
      const why = !spawn ? `no daemon answers on ${base}`
        : res.reason === 'exited' ? `the daemon exited before it served ${base}; see logs/elifantd-stdio.log in ${dir}`
          : `the daemon did not serve ${base} in time; see logs/elifantd.log in ${dir}`;
      const err = new Error(why);
      err.reason = res.reason;
      throw err;
    }
  }
  // Whatever answered, the daemon must hold THIS folder. With the owner key on, only the answer a proof earned names the folder.
  if (!health.key_required) {
    const why = key.keylessRefusal(dir);
    if (why) {
      const err = new Error(`the server on port ${at}: ${why}.`);
      err.code = 'NOT_YOURS';
      throw err;
    }
  }
  const full = health.key_required ? await checkOwnerKey(at, dir) : health;
  const held = holdsFolder(full, dir);
  if (!held.ok) throw notYours(at, dir, held.holds);
  return base;
}

module.exports = { connect, ownerKeyHeaders, waitForDaemon, DEFAULTS, readMigrationMarker, isAlive, readLockHolder };
