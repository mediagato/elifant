'use strict';
const http = require('node:http');

const config = require('../config');
const { markActivity } = require('../activity');
const { hostAllowed, allowedOrigin, corsHeaders, readWholeBody } = require('./gates');
const { bad, notFound } = require('./respond');
const routes = require('./routes');
const { verify: ownerKeyVerify, claimsProof, bodyHash, loadKey, createReplayGuard, TS_HEADER, PROOF_HEADER, BODY_HASH_HEADER, REQUEST_ID_HEADER } = require('../key');

// one per process: an id is taken once, and nothing signed before the process started is taken at all
const replay = createReplayGuard();

// A refusal that carries no CORS headers: a rejected caller is never told anything it could read from a page.
// `close`: the connection is closed after the answer, so a body the caller was still sending is not read (the owner-key gate).
function refuse(res, status, error, close = false) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(close ? { connection: 'close' } : {}) });
  res.end(JSON.stringify({ error }));
}

async function route(req, res) {
  // 1. Anti-DNS-rebinding gate, FIRST, before CORS resolution or any handler. CORS cannot stop rebinding (the
  //    rebound request is same-origin), so the Host header is the load-bearing boundary (gates.js).
  if (!hostAllowed(req.headers.host)) return refuse(res, 403, 'forbidden host');

  // 2. The optional authorize(req) hook a host process supplies (default: allow). Same posture as the Host
  //    gate: answered before any handler, with no CORS reflection to a rejected caller.
  //
  //    It FAILS CLOSED. The only answers that let a request through are `undefined` (no opinion) and `{ ok: true }`.
  //    `false`, `{ allowed: false }`, `{ ok: 0 }`, `'deny'` and every other shape are a refusal; a hook that throws or
  //    rejects is a refusal with the fixed text `forbidden`, never its own message. (It was `verdict.ok === false` before:
  //    a hook that said no in any other way let the request run. The owner key is one of these hooks.)
  //
  //    The order is Host, then authorize, then Origin, on purpose. The Origin gate's "refuse `null` before a host function
  //    is asked" means the allowedOrigins FUNCTION; authorize is the host's own gate on who may talk at all, and it is not
  //    asked about an origin.
  const authorize = config.resolveAuthorize();
  if (authorize) {
    let verdict;
    try { verdict = await authorize(req); }
    catch (e) { console.error('[api] authorize hook threw:', (e && e.message) || e); return refuse(res, 403, 'forbidden'); }
    if (verdict !== undefined && !(verdict && verdict.ok === true)) {
      const status = verdict && Number.isInteger(verdict.status) && verdict.status >= 400 && verdict.status <= 599 ? verdict.status : 403;
      const error = verdict && typeof verdict.error === 'string' && verdict.error ? verdict.error : 'forbidden';
      return refuse(res, status, error);
    }
  }

  // 3. Origin gate. A request that carries an Origin header the rule refuses is REFUSED, for every method
  //    including OPTIONS: not merely denied the allow-origin header. A browser sends Origin on every
  //    cross-origin request, so this is the page that is not the daemon's own (or one it was told to trust).
  //    A request with no Origin header is a non-browser caller and passes.
  const origin = req.headers.origin;
  const allowed = allowedOrigin(origin);
  if (origin !== undefined && allowed === null) return refuse(res, 403, 'forbidden origin');
  //    A navigation, an image or a frame from another site sends no Origin: the page cannot read the answer, but it could
  //    have the browser save /export into Downloads. A browser says where such a request comes from (elifant#70).
  if (origin === undefined && req.headers['sec-fetch-site'] === 'cross-site') return refuse(res, 403, 'forbidden cross-site request');

  // Resolved once; send()/corsHeaders reflect it.
  res._corsOrigin = allowed;

  // 4. Preflight.
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(res));
    return res.end();
  }

  // A target the URL parser throws on (`//`, which reads as a host with no name) is a bad request, not a crash.
  let url;
  try { url = new URL(req.url, `http://${config.HOST}:${config.resolvePort()}`); } catch { return refuse(res, 400, 'bad request target'); }
  const p = url.pathname;
  const method = req.method;

  // 4b. The owner key (key.js), when it is switched on. After the Origin gate and the preflight answer (a preflight cannot
  //     carry a proof), before any route and before the activity mark, so a caller without a proof marks nothing. A request
  //     with no valid proof is 401 with a fixed body and no CORS headers. GET /health is the one door left open to the
  //     proof-less, and then it answers only the minimum (routes/health.js reads res._ownerProof).
  if (config.resolveRequireKey()) {
    const ownerKey = config.resolveOwnerKey();
    // The proof covers the body through its hash, which travels in a header: the HMAC is checked with that hash BEFORE any
    // body is read, so a caller without the key costs the daemon nothing (the answer closes the connection, the body is not
    // read). Only after the HMAC verifies is the body read (up to PRE_READ_MAX), hashed and compared with the header; the routes
    // then read it from the request, not the socket.
    const ts = req.headers[TS_HEADER];
    const proof = req.headers[PROOF_HEADER];
    const hash = req.headers[BODY_HASH_HEADER];
    const requestId = req.headers[REQUEST_ID_HEADER];
    let proved = !!ownerKey && ownerKey.length > 0 && claimsProof(ts, proof, hash, requestId)
      && ownerKeyVerify({ key: ownerKey, method, path: req.url, ts, proof, bodySha256: hash, requestId });
    // Single use, decided before the body is read: a proof seen before costs the daemon nothing.
    if (proved && !replay.take(requestId, Number(ts))) proved = false;
    if (proved) {
      const body = await readWholeBody(req);
      if (body === null) return refuse(res, 413, 'body too large', true);
      // A proof that verified for a hash the body does not have: refused, and no route runs, even for /health.
      if (bodyHash(body) !== hash) return refuse(res, 401, 'owner key required', true);
      req._elifantBody = body;
    }
    res._ownerProof = proved;
    if (!proved && !(method === 'GET' && p === '/health')) return refuse(res, 401, 'owner key required', true);
  }

  // 5. Keyholder-activity mark for the Keeper's idle gate (activity.js says what counts).
  if ((method === 'POST' || method === 'DELETE') && p !== '/capture') markActivity();

  // A shell's routes come after the built-in ones: a shell can add a path and can never replace one.
  for (const r of [...routes, ...config.resolveShellRoutes()]) {
    if (await r.route(method, p, req, res, url)) return;
  }
  notFound(res, `${method} ${p} not handled`);
}

// ── lifecycle ─────────────────────────────────────────────────────────────

let server = null;

// A request has this long to arrive: its headers, then the whole of it. A request that is sent and never finished must not
// hold a connection for ever.
const HEADERS_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 120_000;
// Node enforces both only when it checks, every 30 s unless told otherwise (elifant#73).
const TIMEOUT_CHECK_MS = 5_000;
// At stop, the requests in flight have this long to finish before their connections are cut.
const STOP_GRACE_MS = 3_000;

// Resolves with the http.Server once it listens. The port is read HERE, when the daemon starts, so a caller
// (or a test) can ask for any port, 0 included. The port the OS actually bound is written back to config:
// the Host gate and the daemon's own origin compare against the LIVE port, and a config that still said 0
// would refuse every request.
function start() {
  if (server) return Promise.resolve(server);
  const port = config.resolvePort();
  // A host that configured a write tier that does not exist is refused at start, not at its first write.
  try { config.resolveDefaultWriteTier(); } catch (e) { return Promise.reject(e); }
  // A host that switched the key on without the bin: read the key file once, here. No key file is a refusal to start.
  if (config.resolveRequireKey() && !config.resolveOwnerKey()) {
    try { config.configure({ ownerKey: loadKey(config.resolveDataDir()) }); } catch (e) { return Promise.reject(e); }
  }
  return new Promise((resolve, reject) => {
    const limits = { headersTimeout: HEADERS_TIMEOUT_MS, requestTimeout: REQUEST_TIMEOUT_MS, connectionsCheckingInterval: TIMEOUT_CHECK_MS };
    server = http.createServer(limits, (req, res) => {
      route(req, res).catch((e) => {
        // A client that went away mid-body is a closed connection, not a crash: no stack in a log that is never rotated, and
        // no answer to try (the socket is gone).
        if (e && (e.code === 'ECONNRESET' || e.message === 'aborted')) return;
        // The real error goes to the log; the caller gets a fixed text. An error's own message can name a path, a
        // table or a kernel internal, and this daemon answers to web pages. (A handler that catches its own error may
        // send its message, as import, rollback, search, embed and the Bell do; only a caller past the gates sees it.)
        console.error('[api] handler crashed:', e);
        if (!res.headersSent) bad(res, 'internal error', 500);
      });
    });
    server.on('error', (e) => { server = null; reject(e); });
    server.listen(port, config.HOST, () => {
      config.configure({ port: server.address().port });
      console.error(`[api] listening on http://${config.HOST}:${server.address().port}`);
      resolve(server);
    });
  });
}

// close() alone waits for every connection, and it also ends the server's own request timeouts: one half-sent request would
// keep the daemon, its lock and its brain open for ever. So idle connections go at once and the rest after a grace.
async function stop() {
  if (!server) return;
  const closing = server;
  return new Promise((resolve) => {
    const cut = setTimeout(() => closing.closeAllConnections(), STOP_GRACE_MS);
    closing.close(() => {
      clearTimeout(cut);
      if (server === closing) server = null;
      resolve();
    });
    closing.closeIdleConnections();
  });
}

module.exports = { start, stop, route };
