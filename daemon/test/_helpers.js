'use strict';
// Shared by the daemon tests. Every test uses a temp data dir and an ephemeral port;
// never port 11436, never the real data dir.
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BIN = path.join(__dirname, '..', 'bin', 'elifantd.js');

function tmp(prefix = 'elifantd-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Ask the OS for a free port, then release it.
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Boot the REAL daemon as a child process (plain node) against a throwaway dir + port.
function boot(kids, dir, port, extraArgs = []) {
  // A clean environment for the settings a test is about: a developer who has ELIFANT_ALLOW_ORIGINS or ELIFANT_PORT
  // exported must not change what a "default" control proves.
  const env = { ...process.env, ELIFANT_ALLOW_ORIGINS: '', ELIFANT_PORT: '', ELIFANT_DATA_DIR: '' };
  const child = spawn(process.execPath, [BIN, '--data-dir', dir, '--port', String(port), ...extraArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  child._stdout = '';
  child._stderr = '';
  child.stdout.on('data', (c) => (child._stdout += c));
  child.stderr.on('data', (c) => (child._stderr += c));
  child._exited = false;
  child._code = undefined;
  child.on('exit', (code) => { child._exited = true; child._code = code; });
  kids.push(child);
  return child;
}

function health(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1500 }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

// Start-up waits are generous on purpose: a fresh brain takes ~25 s to initialise on a loaded or slow machine (the WASM
// database), and a 30 s wait flaked the CI daemon job. A daemon that really fails to start still fails, only later.
async function waitServe(child, port, timeoutMs = 120000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end && !child._exited) {
    const h = await health(port);
    if (h && h.status === 200) return h;
    await sleep(250);
  }
  return null;
}

async function waitStopServing(port, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!(await health(port))) return true;
    await sleep(150);
  }
  return false;
}

async function waitExit(child, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end && !child._exited) await sleep(100);
  return child._exited;
}

function tail(child, n = 12) {
  return '\n--- stderr ---\n' + (child._stderr || '').split('\n').slice(-n).join('\n');
}

module.exports = { BIN, tmp, freePort, sleep, boot, health, waitServe, waitStopServing, waitExit, tail };
