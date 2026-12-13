'use strict';
/**
 * The portability routes (Elifantic protocol v0 export/import, v0.1 snapshot / rollback / health): GET /export,
 * POST /import, GET /efp/snapshots, POST /efp/snapshot, POST /efp/rollback, GET /efp/health. Handlers are moved from the
 * product's API unchanged, in its match order.
 *
 * All of them inherit the Host gate (anti-DNS-rebinding) and the origin allowlist from the router, and the POSTs that take
 * JSON inherit the application/json content-type gate via readJsonBody (the CSRF defense).
 */
const brain = require('@mediagato/elifant');
const config = require('../../config');
const embed = require('../../embed');
const { kickBackfill } = require('../../backfill');
const { recheckNose } = require('../../nose');
const { log } = require('../../log');
const { ok, bad, send, corsHeaders } = require('../respond');
const { readJsonBody, readBinaryBody } = require('../gates');

// ── export / import (Elifantic protocol v0 portability) ─────────────────────

// A header holds only ASCII and the name is the keyholder's: a plain stand-in, and the real name in filename* (RFC 6266).
function attachment(filename) {
  const plain = filename.replace(/[^ -~]|["\\]/g, '_');
  if (plain === filename && !filename.includes(';')) return `attachment; filename="${plain}"`;
  const encoded = encodeURIComponent(Buffer.from(filename).toString()).replace(/['()*!]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`;
}

async function handleExport(req, res, url) {
  // Query params: ?layers=instance,pattern&tables=state,memories
  const layers = url.searchParams.get('layers');
  const tables = url.searchParams.get('tables');
  const options = {};
  if (layers || tables) {
    options.include = {};
    if (layers) options.include.layers = layers.split(',');
    if (tables) options.include.tables = tables.split(',');
  }

  const result = await brain.exportBrain(options);
  const name = await brain.getName();
  const ts = new Date().toISOString().replace(/[:.]/g, '-').replace(/T/, '_').replace(/Z$/, '');
  const filename = `${name || 'elifant'}-${ts}.tar`;

  res.writeHead(200, {
    'content-type': 'application/x-tar',
    'content-length': String(result.payload.length),
    'content-disposition': attachment(filename),
    'cache-control': 'no-store',
    'x-manifest': Buffer.from(JSON.stringify(result.manifest)).toString('base64'),
    ...corsHeaders(res),
    'access-control-expose-headers': 'x-manifest, content-disposition',
  });
  res.end(result.payload);
}

// Classify an importBrain rejection. TWO rejections are a deliberate keyholder choice the caller may offer to override:
//   'unsigned' — the soul carries no signature (opt in with allow_unsigned)
//   'replay'   — a strictly-older export from a known keyholder (opt in with allow_replay)
// EVERY other rejection — an invalid/tampered signature, an unsigned payload
// smuggled past a partial file_hashes set, an identity spoof, a pinned-key
// mismatch — is FINAL and must NEVER be offered a bypass. Match the kernel's
// SPECIFIC messages, not loose substrings: the smuggle rejection
// ("unsigned payload smuggled in") also contains "unsigned", and offering a
// bypass on a tampered soul would be both a UX lie and a security hole. Coupled
// to those kernel strings on purpose; the tests pin them so a kernel message
// change fails loudly here instead of silently re-opening a bypass.
function importRejectReason(message, allowUnsigned, allowReplay) {
  const msg = String(message || '');
  if (/refusing to import an unsigned soul/i.test(msg) && !allowUnsigned) return 'unsigned';
  if (/looks like a replay/i.test(msg) && !allowReplay) return 'replay';
  return 'rejected';
}

async function handleImport(req, res, url) {
  // CSRF defense for the binary import route: content-type can't gate a binary body, so require a custom header.
  // Custom headers are never CORS-simple, so a cross-origin POST carrying one must preflight, and a hostile origin's
  // preflight is denied.
  const accepted = config.resolveApiHeaders();
  if (!accepted.some((hk) => req.headers[hk])) {
    return bad(res, `missing ${config.API_HEADER} header`, 403);
  }
  // Query params: ?conflict=skip|overwrite|newer-wins&layers=instance
  const conflict = url.searchParams.get('conflict') || 'newer-wins';
  const layers = url.searchParams.get('layers');
  // allow_unsigned is the ONLY signature-policy knob a request may set —
  // a deliberate keyholder opt-in to import a soul that carries NO signature (a
  // legacy v0 export, or their own pre-signing brain). signature_mode is NEVER read
  // from a request: a remote/page caller must not be able to select 'skip', which
  // would bypass verification of a SIGNED soul entirely. allow_unsigned does not
  // rescue an INVALID/tampered signature — the kernel still hard-fails that.
  const allowUnsigned = url.searchParams.get('allow_unsigned') === '1';
  // Anti-replay opt-in: import a strictly-older export from a known keyholder
  // on purpose. Same shape as allow_unsigned — a request-settable knob that only
  // RELAXES a fail-closed default; it cannot bypass a tampered/spoofed rejection.
  const allowReplay = url.searchParams.get('allow_replay') === '1';

  let payload;
  try {
    payload = await readBinaryBody(req);
  } catch (e) {
    return bad(res, e.message);
  }
  if (!payload || payload.length === 0) {
    return bad(res, 'empty body — POST the tarball bytes as the request body');
  }

  const input = { payload, conflict };
  if (layers) input.layer_filter = layers.split(',');
  if (allowUnsigned) input.allow_unsigned = true;
  if (allowReplay) input.allow_replay = true;

  try {
    const result = await brain.importBrain(input);
    // result carries signature_status + sender_trust — the caller surfaces them.
    ok(res, result);
    kickBackfill();       // imported rows arrive with no vector
  } catch (e) {
    // Tell the caller whether this rejection is a recoverable, deliberate-override
    // case (unsigned soul, or an older replay → offer the matching opt-in) or final
    // (tampered/spoofed → no bypass, ever). send() directly so we can attach the
    // machine-readable reason alongside the human error.
    const reason = importRejectReason(e.message, allowUnsigned, allowReplay);
    send(res, 400, { error: `import failed: ${e.message}`, reason });
  }
}

// ── Elifantic protocol v0.1 — snapshot / rollback / health ──────────────────
// Additive routes; existing routes are byte-unchanged.

async function handleListSnapshots(req, res, url) {
  const sp = url.searchParams;
  const filter = {};
  if (sp.get('since_ts')) filter.since_ts = sp.get('since_ts');
  if (sp.get('until_ts')) filter.until_ts = sp.get('until_ts');
  if (sp.get('trigger')) filter.trigger = sp.get('trigger');
  if (sp.get('reason_match')) filter.reason_match = sp.get('reason_match');
  if (sp.get('limit')) { const n = parseInt(sp.get('limit'), 10); if (n > 0) filter.limit = n; }
  ok(res, await brain.listSnapshots(filter));
}

async function handleSnapshot(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  const reason = (typeof body.reason === 'string' && body.reason) ? body.reason : 'keyholder snapshot';
  // Force 'keyholder-explicit' for this manual route. 'schedule'/'pre-action' are
  // internal-only (the daily scheduler + rollback's safety net call brain.snapshot
  // directly) — accepting them over HTTP would let a loopback caller pollute the
  // snapshot ledger and forge a retention-skipping 'pre-action' (a disk-fill lever).
  ok(res, await brain.snapshot(reason, { trigger: 'keyholder-explicit' }));
}

async function handleRollback(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  if (!body.snapshot_id || typeof body.snapshot_id !== 'string') return bad(res, 'snapshot_id required');
  const mode = body.mode || 'forward-merge';
  if (!['replace', 'forward-merge', 'fork'].includes(mode)) return bad(res, `unknown mode '${mode}'`);
  // 'replace' is the only data-losing mode; the kernel additionally requires
  // options.confirm===true. At the HTTP boundary that surfaces as an explicit body
  // field the UI's confirmation dialog sets — a stray POST without it is refused by
  // the kernel (thrown → 400 below). Never auto-confirm.
  try {
    const result = await brain.rollback(body.snapshot_id, mode, { confirm: body.confirm === true });
    // A snapshot can be older than the bundled embedder (the reconcile takes one just before it moves the brain).
    await recheckNose({ brain, embed, log });
    ok(res, result);
    kickBackfill();
  } catch (e) { return bad(res, e.message); }
}

async function handleEfpHealth(req, res, url) {
  const question = url.searchParams.get('question') || 'overview';
  ok(res, await brain.health(question));
}

// ── routes, in the source's match order ───────────────────────────────────

async function route(method, p, req, res, url) {
  if (method === 'GET'  && p === '/export')                  { await handleExport(req, res, url); return true; }
  if (method === 'POST' && p === '/import')                  { await handleImport(req, res, url); return true; }

  if (method === 'GET'  && p === '/efp/snapshots')           { await handleListSnapshots(req, res, url); return true; }
  if (method === 'POST' && p === '/efp/snapshot')            { await handleSnapshot(req, res); return true; }
  if (method === 'POST' && p === '/efp/rollback')            { await handleRollback(req, res); return true; }
  if (method === 'GET'  && p === '/efp/health')              { await handleEfpHealth(req, res, url); return true; }

  return false;
}

// Routes are data as well as code: every route above, in the same order. test/routes.test.js walks this list.
const routes = [
  { method: 'GET',  path: '/export' },
  { method: 'POST', path: '/import' },
  { method: 'GET',  path: '/efp/snapshots' },
  { method: 'POST', path: '/efp/snapshot' },
  { method: 'POST', path: '/efp/rollback' },
  { method: 'GET',  path: '/efp/health' },
];

module.exports = { route, routes, importRejectReason };
