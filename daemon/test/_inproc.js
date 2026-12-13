'use strict';
// An in-process daemon for the HTTP tests: a temp data dir, port 0 (the OS chooses; config is updated with the
// port it bound), and a request helper that can send any Host or Origin, the way a rebound or cross-origin
// browser request would arrive. One daemon per test FILE (the kernel holds one brain per process).
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const brain = require('@mediagato/elifant');
const config = require('../src/config');
const router = require('../src/http/router');

async function startDaemon(overrides = {}) {
  config.reset();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elifantd-http-'));
  config.configure({ dataDir: dir, port: 0, ...overrides });
  await brain.init(dir);
  const server = await router.start();
  const port = server.address().port;

  function request(reqPath, { method = 'GET', headers = {}, body, host } = {}) {
    return new Promise((resolve, reject) => {
      const h = { ...headers };
      if (host !== null) h.host = host === undefined ? `127.0.0.1:${port}` : host;
      // agent: false, a fresh connection per request. The default agent keeps the socket alive on Node 22, the server closes an
      // idle one after 5 s, and on a slow box the next request on the reused socket got ECONNRESET.
      const r = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers: h, agent: false }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json;
          try { json = JSON.parse(text); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, text, json, headers: res.headers });
        });
      });
      r.on('error', reject);
      if (body !== undefined) r.write(body);
      r.end();
    });
  }
  const json = (reqPath, method, obj, headers = {}) =>
    request(reqPath, { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(obj) });

  async function close() {
    try { await router.stop(); } catch {}
    try { await brain.close(); } catch {}
    config.reset();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  return { port, dir, request, json, close };
}

module.exports = { startDaemon, brain, config };
