'use strict';
/**
 * The request gates: who may talk to the daemon, and how its answers are shared with a browser.
 *
 * The daemon has no authentication, on purpose: shell access already owns the brain file. What it
 * must stop is a website the keyholder merely visits. Three things stand between that website and the
 * brain, and the router applies them in this order before any handler runs (router.js):
 *
 *   1. the Host gate (hostAllowed)      -- DNS rebinding
 *   2. the origin gate (allowedOrigin)  -- a page that is not the daemon's own, or one it was told to trust
 *   3. the content-type gate (readJsonBody) -- a cross-origin "simple" request carrying a JSON body
 */

const config = require('../config');

// ---------------------------------------------------------------------------
// Origin (CORS) -- DEFAULT-DENY.
//
// The only real threat is a remote web page using fetch() to reach 127.0.0.1, so a browser origin is
// answered only if it is the daemon's own or was explicitly added; everything else is refused, and the
// router (router.js) refuses the REQUEST, not just the allow-origin header: a request that merely lacks
// the header still runs, and a "simple" POST changes the brain even when the page cannot read the answer.
//
// `null` must never be reflected. An earlier version reflected every non-http origin as-is, on the
// reasoning that "null, file://, chrome-extension:// ... are all local or native surfaces, never a
// hostile remote page." That reasoning was WRONG about `null`, and it was a full brain-disclosure hole:
// a sandboxed iframe (<iframe sandbox>), a data: document, or any CSP-sandboxed page has an OPAQUE
// origin, which serializes to exactly the string `null`. So any website could embed a sandboxed frame,
// fetch 127.0.0.1:PORT, receive `Access-Control-Allow-Origin: null` back, and read or overwrite the whole
// brain. It was reproduced end to end in a real browser against a live daemon (an export route returned
// the archive; a POST landed a durable attacker-written row), with a normal remote origin as the
// negative control. The Host gate does NOT cover this: the request carries a genuine loopback Host, so
// it is not a rebinding attack; and the content-type gate falls too, because a granted preflight
// satisfies it.
//
// A browser extension's origin is NOT trusted by its scheme. Any extension a user installs has a
// `chrome-extension://` or `moz-extension://` origin, and the browser sets it, so the page cannot forge
// it, but a hostile extension is exactly as able to send it. An extension that should reach this daemon
// is added by its full origin (--allow-origin, ELIFANT_ALLOW_ORIGINS, or `allowedOrigins` in config).
// ---------------------------------------------------------------------------

/**
 * What the router reflects as Access-Control-Allow-Origin for `origin`, or null when the caller is
 * refused.
 *   - no Origin header: '*'. A non-browser caller (curl, an MCP relay, a native client), which a page's
 *     script cannot be: browsers always attach Origin to a cross-origin request.
 *   - the daemon's own origin on its LIVE port (127.0.0.1, localhost or [::1]): reflected.
 *   - an origin in config `allowedOrigins` (exact strings), or one a host function accepts: reflected.
 *   - the opaque origin `null`: null, always, even when the list names it or a host function would say yes.
 *   - anything else: null. That includes other loopback ports, every extension origin not added, and file://.
 */
function allowedOrigin(origin) {
  if (!origin) return '*';
  // Node joins repeated headers with a comma, so a second Origin header can put `null` (or anything else) inside a
  // value the exact-match rules below never see. No real origin contains a comma: refuse it before any list or function.
  if (String(origin).includes(',')) return null;
  // The opaque origin is refused HERE, before the added-origins list or a host function is consulted:
  // no host rule may say yes to it, because any website can produce it (see above).
  if (String(origin).trim().toLowerCase() === 'null') return null;
  const port = config.resolvePort();
  const own = [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`];
  if (own.includes(String(origin).toLowerCase())) return origin;
  const { list, fn } = config.resolveAllowedOrigins();
  if (list.includes(origin)) return origin;
  if (fn) {
    try { if (fn(origin) === true) return origin; } catch { /* a host function that throws allows nothing */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Host -- the anti-DNS-rebinding gate.
//
// A 127.0.0.1 bind is NOT a boundary against the user's own browser: a page on evil.com with a low-TTL
// DNS record can re-point evil.com to 127.0.0.1 and fetch('http://evil.com:PORT/...'). That request
// reaches the daemon SAME-ORIGIN, so CORS (allowedOrigin) no longer applies and the page reads the full
// response. The one header that still distinguishes a rebound request is Host: it carries the page's
// name (evil.com:PORT), never the literal loopback. Every legitimate local caller sends
// Host: 127.0.0.1|localhost|[::1]:PORT, and a rebound attacker cannot forge it (fetch() forbids setting
// Host). So a non-loopback Host is rejected BEFORE any handler runs.
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function hostAllowed(hostHeader) {
  if (!hostHeader) return false; // HTTP/1.1 requires Host; absent = reject
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(String(hostHeader).trim());
  if (!m) return false;
  const host = m[1].toLowerCase();
  const port = m[2];
  if (!LOOPBACK_HOSTS.has(host)) return false;
  // A Host with NO port (bare "127.0.0.1") is allowed: it can only come from a non-browser caller (curl,
  // an MCP relay), never a rebound page. The daemon binds a non-default port, and a browser always derives
  // Host from the URL's authority, so to reach it a page's URL must carry ":PORT", which means its Host
  // carries ":PORT" too. A browser therefore cannot emit a bare-host Host for this port; the port-present
  // branch below is the one that actually gates browser traffic, and it rejects any port that is not the
  // port the daemon is LIVE on (config is updated with the bound port when the server starts, so a daemon
  // asked for port 0 compares against the port the OS gave it).
  if (port !== undefined && Number(port) !== config.resolvePort()) return false;
  return true;
}

// ---------------------------------------------------------------------------
// CORS headers for a response, reflecting only the origin the router stashed on res. Includes the
// Private Network Access ack so Chrome's PNA preflight succeeds for trusted callers.
// ---------------------------------------------------------------------------

function corsHeaders(res) {
  const o = res._corsOrigin;
  const h = {
    'access-control-allow-headers': ['content-type', ...config.resolveApiHeaders()].join(', '),
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  };
  if (o) {
    h['access-control-allow-origin'] = o;
    h['access-control-allow-private-network'] = 'true';
    h['vary'] = 'Origin';
  }
  return h;
}

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

const DRAIN_LIMIT = 8 * 1024 * 1024;   // how much of an oversize body is read and discarded before the socket is dropped

// With the owner key on, the router reads the whole body BEFORE any route (the proof covers it, key.js) and leaves it on the
// request. Both readers below then answer from it, with the same caps as when they read the socket. A request that
// is read past PRE_READ_MAX is not read further; the router refuses it (413) and no route runs.
const PRE_READ_MAX = 50 * 1024 * 1024;
function readWholeBody(req, max = PRE_READ_MAX) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let over = false;
    req.on('data', (chunk) => {
      if (over) return;
      total += chunk.length;
      if (total > max) { over = true; chunks.length = 0; req.pause(); resolve(null); return; }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (!over) reject(e); });
  });
}

async function readJsonBody(req) {
  // CSRF defense: require an application/json content-type. A cross-origin POST with this content-type
  // is NOT a CORS 'simple request', so the browser must preflight it, and a hostile origin's preflight
  // is refused (allowedOrigin / the router's origin gate). A text/plain simple-request POST, the usual
  // CSRF bypass, is rejected here. Every legitimate caller already sends application/json.
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.startsWith('application/json')) {
    throw new Error('content-type must be application/json');
  }
  if (Buffer.isBuffer(req._elifantBody)) {
    if (req._elifantBody.length > 1024 * 1024) throw new Error('body too large');
    const text = req._elifantBody.toString('utf8');
    if (!text.trim()) return {};
    try { return JSON.parse(text); } catch { throw new Error('invalid json'); }
  }
  return new Promise((resolve, reject) => {
    // Collect the BUFFERS, count BYTES against the cap, and decode ONCE at the end. Decoding each network chunk on its
    // own turned a multi-byte character split across two chunks into U+FFFD, silently, inside a saved memory; and the
    // cap counted UTF-16 units, not bytes.
    const chunks = [];
    let bytes = 0;
    let over = false;
    req.on('data', (chunk) => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += b.length;
      if (over) {
        // Past the cap nothing is kept. The rest is read and thrown away, up to a hard limit, so the caller is told WHY
        // (an abrupt close would hide the refusal text from it); beyond that limit the socket is dropped.
        if (bytes > DRAIN_LIMIT) req.destroy();
        return;
      }
      if (bytes > 1024 * 1024) {  // 1MB cap on body
        over = true;
        chunks.length = 0;
        reject(new Error('body too large'));
        return;
      }
      chunks.push(b);
    });
    req.on('end', () => {
      const buf = Buffer.concat(chunks).toString('utf8');
      if (!buf.trim()) return resolve({});
      try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

async function readBinaryBody(req, maxBytes = 50 * 1024 * 1024) {
  if (Buffer.isBuffer(req._elifantBody)) {
    if (req._elifantBody.length > maxBytes) throw new Error(`body too large (max ${maxBytes} bytes)`);
    return req._elifantBody;
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error(`body too large (max ${maxBytes} bytes)`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

module.exports = { hostAllowed, allowedOrigin, corsHeaders, readJsonBody, readBinaryBody, readWholeBody, PRE_READ_MAX };
