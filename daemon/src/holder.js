'use strict';
/**
 * Who holds the lock? A live process id proves only that the number is in use. Before a starter says "another elifantd
 * already owns the brain" (and exits 0, which a supervisor does not retry) the holder is asked, on the port the lock records,
 * whether it is a daemon holding THIS data dir.
 *
 * Copyright (c) 2026 Steve Kingsley <steve@mediagato.com>
 */
const http = require('node:http');
const path = require('node:path');

const config = require('./config');
const key = require('./key');
const { readLockHolder } = require('./lock');
const { sameFolder } = require('./folder');

const TIMEOUT_MS = 5000;   // a daemon in the middle of a long query answers late; a refusal here stops a supervisor

function health(port, headers = {}) {
  return new Promise((resolve) => {
    const req = http.get({ host: config.HOST, port, path: '/health', headers, agent: false, timeout: TIMEOUT_MS }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; if (text.length > 65536) req.destroy(); });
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

// With the owner key on, only a proved request is told the folder. The key is never sent.
function proof(dataDir) {
  const ts = String(Math.floor(Date.now() / 1000));
  return key.signHeaders({ key: key.loadKey(dataDir), method: 'GET', path: '/health', ts });
}

// { ok: true } when the lock's holder shows it is a daemon of `dataDir`; otherwise { ok: false, why }. `port` is the
// fallback for a lock that records none (written by an earlier build).
async function confirmHolder({ lockPath, dataDir, port }) {
  const holder = readLockHolder(lockPath);
  const no = (why) => ({
    ok: false,
    why: `the lock ${lockPath} is held${holder ? ` by process ${holder.pid}${holder.exe ? ` (${holder.exe})` : ''}` : ''}, `
      + `which could not be confirmed as the daemon of this data dir: ${why}. If a daemon is still starting, try again; `
      + 'if no elifant daemon is running, delete the lock file.',
  });
  if (!holder) return no('the lock cannot be read');
  const at = holder.port || port;
  if (!at) return no('the lock records no port to ask on');
  let body = await health(at);
  // Whatever else it says, a daemon that says key_required must show the key (the rule connect.js uses): a server that adds a
  // name and a dbPath to its answer does not skip the check.
  if (body && body.key_required) {
    // The daemon shows it holds the key (a nonce, key.js) before anything signed is sent to it, then is asked the folder.
    try {
      const nonce = key.makeNonce();
      const first = await health(at, { [key.NONCE_HEADER]: nonce });
      if (!key.answerShowsKey({ answer: first, nonce, dataDir, key: key.loadKey(dataDir) })) return no(`the daemon on port ${at} did not show that it holds this data dir's owner key`);
      body = await health(at, proof(dataDir));
    } catch (e) { return no(`the daemon on port ${at} requires the owner key (${e.message})`); }
  }
  if (!body) return no(`nothing answered /health on port ${at}`);
  if (!body.key_required) {
    const why = key.keylessRefusal(dataDir);
    if (why) return no(`the daemon on port ${at}: ${why}`);
  }
  if (typeof body.name !== 'string' || typeof body.dbPath !== 'string') return no(`what answers on port ${at} does not say it is a daemon and which folder it holds`);
  if (!sameFolder(path.dirname(body.dbPath), dataDir)) return no(`the daemon on port ${at} holds ${path.dirname(body.dbPath)}`);
  return { ok: true };
}

module.exports = { confirmHolder };
