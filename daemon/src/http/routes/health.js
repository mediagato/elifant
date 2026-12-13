'use strict';
const brain = require('@mediagato/elifant');
const config = require('../../config');
const { ok } = require('../respond');
const { healthProof, NONCE_HEADER } = require('../../key');

function ownerKeyProof(req) {
  const ownerKey = config.resolveOwnerKey();
  if (!ownerKey || !ownerKey.length) return null;
  try { return healthProof({ key: ownerKey, nonce: req.headers[NONCE_HEADER], dbPath: brain.dbPath() }); } catch { return null; }
}

async function handleHealth(req, res) {
  // With the owner key on and no valid proof, only the minimum: no dbPath, no counts, no detail (key.js). The router has
  // already decided and left its verdict on res.
  const keyRequired = config.resolveRequireKey();
  // A client that sent a nonce is told, with the key, that this daemon holds it (key.js healthProof). Without a nonce, or with
  // one that is not a nonce, there is no key_proof.
  const keyProof = keyRequired ? ownerKeyProof(req) : null;
  const withProof = keyProof ? { key_proof: keyProof } : {};
  if (keyRequired && !res._ownerProof) {
    return ok(res, { ok: true, name: config.resolveName(), family: config.resolveFamily(), version: config.resolveVersion(), key_required: true, ...withProof });
  }
  // Respond immediately with static fields so the liveness check never blocks
  // on a slow or still-initialising brain. DB stats are best-effort — but a
  // FAILED read must be visible, never laundered into memory_count: 0. A broken
  // storage instance once rendered as "0 memories" and the keyholder believed
  // their data was gone. A read
  // failure now reports memory_count: null + memory_read_error + ok: false
  // (HTTP status stays 200 — the liveness contract a host's daemon-health check
  // relies on is reachability, and a reachable-but-unreadable daemon must not read
  // as "not running").
  let memory_count = null;
  let memory_read_error = null;
  let seededAt = null;
  try { memory_count = (await brain.getAllMemories()).length; } catch (e) { memory_read_error = e.message || 'read failed'; }
  try { seededAt = await brain.isSeeded(); } catch {}
  ok(res, {
    ok: memory_read_error == null,
    name: config.resolveName(),
    family: config.resolveFamily(),
    version: config.resolveVersion(),
    ...(config.resolveShellVersion() ? { shell_version: config.resolveShellVersion() } : {}),
    kernel: require('@mediagato/elifant/package.json').version,
    dbPath: brain.dbPath(),
    seededAt,
    memory_count,
    // Which origin rule is in force: 'default' when only the built-in rule applies, 'custom' when a host
    // function or any added origin is. A face uses it to tell whether the daemon that answered can serve it.
    origin_policy: config.originPolicy(),
    key_required: keyRequired,
    ...withProof,
    // The tier a write that states none is stored with (write-tier.js).
    default_write_tier: config.resolveDefaultWriteTier(),
    // What the embedder is and why it is not, if it is not: { ok, model, dim, version, error }, and max_tokens, how much of
    // a text one embed reads. (With the owner key on and no proof the answer above is the minimum and carries none of this.)
    embedder: { ...require('../../embed').status(), max_tokens: require('../../embed').EMBED_MAX_TOKENS },
    ...(memory_read_error == null ? {} : { memory_read_error }),
  });
}

async function route(method, p, req, res, url) {
  if (method === 'GET' && p === '/health') { await handleHealth(req, res); return true; }
  return false;
}

// Routes are data as well as code: every module lists what it answers, so a test can walk the list and a
// README table can be generated from it. A `<name>` segment stands for one path parameter.
const routes = [
  { method: 'GET', path: '/health' },
];

module.exports = { route, routes };
