'use strict';
/**
 * The data routes: memories, state, captures and the brain's name. Handlers are moved from the
 * product's API unchanged, in its match order; the only difference is that the embed-on-save step
 * after a memory is stored is now a hook (`hooks.onMemorySaved`), a no-op until the embedder slice.
 */
const brain = require('@mediagato/elifant');
const config = require('../../config');
const embed = require('../../embed');
const { ok, bad, notFound } = require('../respond');
const { readJsonBody } = require('../gates');
const { isSaveWorthy } = require('../../save-worthy');
const writeTier = require('../../write-tier');
const { isKeyholder, vouchRefusal, ownerNamesOf } = require('../keyholder');

// The optional body field `trust_tier` of a write: undefined when absent; a value that is not a tier a write can state is
// answered 400 (naming the ones that are), and one above the daemon's default without the owner key 403. Either way it returns
// null, before anything is written.
function statedTier(res, body) {
  if (body.trust_tier === undefined) return { tier: undefined };
  const why = writeTier.refusal(body.trust_tier);
  if (why) { bad(res, why); return null; }
  const above = writeTier.raiseRefusal(body.trust_tier, config.resolveDefaultWriteTier(),
    { keyRequired: config.resolveRequireKey(), proved: isKeyholder(res) });
  if (above) { bad(res, above, 403); return null; }
  return { tier: body.trust_tier };
}

// What the embedder will read of a saved memory: { embedded_tokens, truncated }, said in the save result so a cut is never
// silent. Nothing is claimed while no embedder is up, or for a content with nothing to embed. The memory itself is stored
// whole either way, and a failure here never fails the save.
function embedFit(content) {
  try {
    if (!embed.status().ok) return {};
    const text = embed.embeddableText(content);
    return text.trim() ? embed.measure(text) : {};
  } catch (e) {
    console.warn('[api] could not measure a save for the embedder:', e && e.message);
    return {};
  }
}

// A name taken from the URL path. A bad percent escape (`%E0%A4%A`) is a caller's mistake, answered 400 `bad name`,
// never a 500 from a thrown URIError. Returns the decoded name, or null after answering.
function decodeName(res, raw) {
  try { return decodeURIComponent(raw); }
  catch { bad(res, 'bad name'); return null; }
}

// A failure inside a handler that is not the caller's doing: the real message goes to the log, the caller gets a fixed
// text. The one exception is a capture over the size cap, whose message is written for the caller and carries no internals.
function failed(res, what, e) {
  console.error(`[api] ${what}:`, e);
  if (e && e.code === 'ECAPTURETOOLARGE') return bad(res, e.message, 413);
  return bad(res, 'internal error', 500);
}

async function handleListMemories(req, res) {
  // ?archived=all  -> include both active + archived
  // ?archived=only -> only archived rows (the "Archive" subtab view)
  // (default)      -> active rows only (archived hidden)
  const url = new URL(req.url, `http://${config.HOST}:${config.resolvePort()}`);
  const archived = url.searchParams.get('archived');
  const opts = {};
  if (archived === 'all') opts.includeArchived = true;
  else if (archived === 'only') opts.onlyArchived = true;
  const rows = await brain.getAllMemories(opts);
  ok(res, rows);
}

async function handleGetMemory(req, res, filename) {
  const name = decodeName(res, filename);
  if (name === null) return;
  const row = await brain.getMemory(name);
  if (!row) return notFound(res, 'memory not found');
  const payload = { filename, ...row };
  // Inject guard verdict, the same tag the search route carries, so a caller that recalls by name can
  // mark third-party content before it enters an AI conversation. A deliberate recall is NOT injection,
  // so surfaces MARK here rather than hold, but they need the verdict to do it.
  if (typeof brain.injectDisposition === 'function') {
    payload.inject = brain.injectDisposition(row, { ownerNames: await ownerNamesOf() });
  }
  ok(res, payload);
}

async function handleSaveMemory(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  const { filename, content, layer } = body;
  if (!filename || typeof filename !== 'string') return bad(res, 'filename required');
  if (typeof content !== 'string') return bad(res, 'content required (string)');
  const said = statedTier(res, body);
  if (!said) return;
  await writeTier.writeWithTier({
    stated: said.tier,
    exists: !!(await brain.getMemory(filename)),
    fallback: config.resolveDefaultWriteTier(),
    keyholder: isKeyholder(res),
    write: (options) => brain.setMemory(filename, content, body.updatedBy || 'http', layer || 'instance', null, options),
  });
  // What the row holds now, read back: the tier named is the stored one, not the one asked for.
  const row = await brain.getMemory(filename);
  ok(res, { saved: filename, length: content.length, trust_tier: row ? row.trust_tier : null, ...embedFit(content) });

  // After the response, so saves stay fast: the embedder slice installs the hook that embeds the memory.
  // A failure here never fails the save (a later backfill picks the memory up).
  try {
    Promise.resolve(config.resolveHooks().onMemorySaved(filename, content))
      .catch((e) => console.warn(`[api] onMemorySaved failed for ${filename}:`, e && e.message));
  } catch (e) { console.warn(`[api] onMemorySaved failed for ${filename}:`, e && e.message); }
}

// Shared save-worthiness judgment: the same verdict every silent-capture door uses, so quality no
// longer depends on which door a fact walks through. Stateless; does not touch the brain.
async function handleScoreSaveWorthy(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  if (typeof body.text !== 'string') return bad(res, 'text required (string)');
  ok(res, isSaveWorthy(body.text));
}

async function handleDeleteMemory(req, res, filename) {
  const fn = decodeName(res, filename);
  if (fn === null) return;
  const existing = await brain.getMemory(fn);
  if (!existing) return notFound(res, 'memory not found');
  await brain.deleteMemory(fn);
  ok(res, { deleted: fn });
}

// Body: { value: true|false }. Toggles the pin flag on a memory. Pinned memories float to the top and
// are kept out of "old / hide" heuristics. Recall boost is the caller's call; the kernel does not
// auto-boost (keeps semantic search predictable).
async function handleMemoryPin(req, res, filename) {
  const fn = decodeName(res, filename);
  if (fn === null) return;
  const existing = await brain.getMemory(fn);
  if (!existing) return notFound(res, 'memory not found');
  let body;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  const value = Boolean(body && body.value);
  // A pin keeps a memory in view; it makes it the keyholder's own only when the caller may speak as the keyholder (elifant#65).
  await brain.setMemoryPin(fn, value, { vouch: !vouchRefusal(res) });
  ok(res, { filename: fn, pinned: value });
}

// Body: { value: true|false }. Toggles the archive flag. Archived memories are hidden from the default
// view and excluded from semantic search by default (the kernel filters them out unless includeArchived
// is passed). The row itself is preserved: archive is reversible, deletion is not.
//
// The REASON matters as much as the flag. Every archive from this route is the keyholder's own hand on
// the switch, and the Mind reads that differently from the forgetting curve: a 'decay' archive is a
// retrieval-tier change its evidence predicates still count as live, while a 'keyholder' archive is
// genuine evidence loss and may legitimately read as a retraction. Un-archiving passes no reason at
// all: the kernel clears it either way, and naming one here would be inventing a fact about why it
// came back.
async function handleMemoryArchive(req, res, filename) {
  const fn = decodeName(res, filename);
  if (fn === null) return;
  const existing = await brain.getMemory(fn);
  if (!existing) return notFound(res, 'memory not found');
  let body;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  const value = Boolean(body && body.value);
  await brain.setMemoryArchive(fn, value, value ? 'keyholder' : undefined);
  ok(res, { filename: fn, archived: value });
}

// ── Captures (event stream) ────────────────────────────────────────────────

function isIsoTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && time <= Date.now() + 5 * 60 * 1000;
}

async function handleAddCapture(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  if (!body || typeof body.source !== 'string' || !body.source) {
    return bad(res, 'source (string) required');
  }
  if (body.ts !== undefined && !isIsoTime(body.ts)) {
    return bad(res, 'ts must be an ISO-8601 time that is not in the future');
  }
  const said = statedTier(res, body);
  if (!said) return;
  // A capture carries its tier inside its data, so data must be an object (or absent) to hold one.
  const data = body.data ?? null;
  const canCarry = data === null || (typeof data === 'object' && !Array.isArray(data));
  if (said.tier !== undefined && !canCarry) return bad(res, 'trust_tier needs data to be an object (or omitted) to carry it');
  const trustTier = said.tier !== undefined ? said.tier : (canCarry ? config.resolveDefaultWriteTier() : null);
  try {
    const result = await brain.addCapture({
      source: body.source,
      type: typeof body.type === 'string' ? body.type : null,
      data,
      ts: typeof body.ts === 'string' ? body.ts : null,
      trustTier,
    });
    // null: a capture whose data is not an object cannot carry a tier, and none was written.
    ok(res, { ...result, trust_tier: trustTier });
  } catch (e) {
    failed(res, 'capture failed', e);
  }
}

async function handleGetCaptures(req, res, url) {
  const q = url.searchParams;
  const opts = {};
  if (q.has('since') && !isIsoTime(q.get('since'))) {
    return bad(res, 'since must be an ISO-8601 time that is not in the future');
  }
  if (q.has('since'))  opts.since  = q.get('since');
  if (q.has('until') && !isIsoTime(q.get('until'))) {
    return bad(res, 'until must be an ISO-8601 time that is not in the future');
  }
  if (q.has('until'))  opts.until  = q.get('until');
  if (q.has('source')) opts.source = q.get('source');
  if (q.has('type'))   opts.type   = q.get('type');
  // Bounded by default: omitting ?limit used to mean the kernel's 1000-row default, which materialized
  // the whole event stream in one response, and a capture flood once rode exactly that. No client gets
  // everything by omission; ask for more explicitly if you mean it.
  opts.limit = q.has('limit') ? parseInt(q.get('limit'), 10) : 200;
  try {
    const rows = await brain.getCaptures(opts);
    ok(res, rows);
  } catch (e) {
    failed(res, 'captures fetch failed', e);
  }
}

async function handleDeleteCaptures(req, res, url) {
  const q = url.searchParams;
  const opts = {};
  if (q.has('until') && !isIsoTime(q.get('until'))) {
    return bad(res, 'until must be an ISO-8601 time that is not in the future');
  }
  if (q.has('until'))  opts.until  = q.get('until');
  if (q.has('source')) opts.source = q.get('source');
  if (q.has('type'))   opts.type   = q.get('type');
  if (!opts.until && !opts.source && !opts.type) {
    return bad(res, 'at least one filter (source/type/until) required');
  }
  try {
    const deleted = await brain.deleteCaptures(opts);
    ok(res, { deleted });
  } catch (e) {
    failed(res, 'captures delete failed', e);
  }
}

// ── State ─────────────────────────────────────────────────────────────────

async function handleListState(req, res) {
  const rows = await brain.getAllState();
  ok(res, rows);
}

async function handleGetState(req, res, key) {
  const name = decodeName(res, key);
  if (name === null) return;
  const row = await brain.getState(name);
  if (!row) return notFound(res, 'state key not found');
  ok(res, { key: name, ...row });
}

async function handleSetState(req, res, key) {
  let body;
  const name = decodeName(res, key);
  if (name === null) return;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  if (typeof body.value !== 'string') return bad(res, 'value required (string)');
  const said = statedTier(res, body);
  if (!said) return;
  const tier = await writeTier.writeWithTier({
    stated: said.tier,
    exists: !!(await brain.getState(name)),
    fallback: config.resolveDefaultWriteTier(),
    keyholder: isKeyholder(res),
    write: (options) => brain.setState(name, body.value, body.updatedBy || 'http', options),
  });
  // The kernel does not read a state row's tier back, so a write that stated none (the row keeps what it holds: a keyholder's
  // bare overwrite, or a row below the default) says so instead of guessing.
  ok(res, tier === null ? { saved: name, trust_tier: null, trust_tier_kept: true } : { saved: name, trust_tier: tier });
}

// ── Name ──────────────────────────────────────────────────────────────────

async function handleGetName(req, res) {
  ok(res, { name: await brain.getName() });
}

async function handleSetName(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  if (!body.name || typeof body.name !== 'string') return bad(res, 'name required');
  await brain.setName(body.name);
  ok(res, { name: body.name });
}

// ── Owner names ───────────────────────────────────────────────────────────
// The tokens that mean the keyholder, so a memory that names them is not marked as being about someone else (kernel 0.27.0).
// Reading them is open like the name. Setting them loosens the inject guard, so it is the keyholder's: the rule a stated
// keyholder trust_tier follows (a proved owner key, or a face whose default write tier is the keyholder's).

async function handleGetOwnerNames(req, res) {
  if (typeof brain.getOwnerNames !== 'function') return notFound(res, 'this kernel has no owner names');
  ok(res, { names: await brain.getOwnerNames() });
}

// Body: { names: ["Sam", "Okafor"] } (a string is one name; [] clears the list). The answer is the tokens stored.
async function handleSetOwnerNames(req, res) {
  if (typeof brain.setOwnerNames !== 'function') return notFound(res, 'this kernel has no owner names');
  const why = vouchRefusal(res);
  if (why) return bad(res, why, 403);
  let body;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  if (!body || !('names' in body)) return bad(res, 'names required (an array of strings; [] clears the list)');
  try {
    ok(res, { names: await brain.setOwnerNames(body.names) });
  } catch (e) {
    bad(res, e.message);   // the kernel's refusal is written for the caller: a pronoun or relation noun, too many tokens, a non-string
  }
}

// ── routes, in the source's match order ───────────────────────────────────

async function route(method, p, req, res, url) {
  if (method === 'GET'    && p === '/memories')                { await handleListMemories(req, res); return true; }
  if (method === 'POST'   && p === '/memory')                  { await handleSaveMemory(req, res); return true; }
  if (method === 'POST'   && p === '/memory/score')            { await handleScoreSaveWorthy(req, res); return true; }
  // Curation routes: match /memory/<filename>/pin and /archive BEFORE the generic GET/DELETE handlers so
  // the suffix isn't eaten by the filename. Filenames may contain dots (memories are .md), but not
  // slashes, so the suffix split is unambiguous.
  if (method === 'POST'   && p.startsWith('/memory/') && p.endsWith('/pin'))     { await handleMemoryPin(req, res, p.slice('/memory/'.length, -'/pin'.length)); return true; }
  if (method === 'POST'   && p.startsWith('/memory/') && p.endsWith('/archive')) { await handleMemoryArchive(req, res, p.slice('/memory/'.length, -'/archive'.length)); return true; }
  if (method === 'GET'    && p.startsWith('/memory/'))         { await handleGetMemory(req, res, p.slice('/memory/'.length)); return true; }
  if (method === 'DELETE' && p.startsWith('/memory/'))         { await handleDeleteMemory(req, res, p.slice('/memory/'.length)); return true; }

  if (method === 'GET'  && p === '/state')                     { await handleListState(req, res); return true; }
  if (method === 'POST' && p === '/state')                     { bad(res, 'POST /state/<key> instead'); return true; }
  if (method === 'GET'  && p.startsWith('/state/'))            { await handleGetState(req, res, p.slice('/state/'.length)); return true; }
  if (method === 'POST' && p.startsWith('/state/'))            { await handleSetState(req, res, p.slice('/state/'.length)); return true; }

  // Captures: event stream / projection sink. Any conformant source POSTs structured events; consumers
  // read them back to render dashboards. Payload shape: {source, type, data, ts}.
  if (method === 'POST'   && p === '/capture')                 { await handleAddCapture(req, res); return true; }
  if (method === 'GET'    && p === '/captures')                { await handleGetCaptures(req, res, url); return true; }
  if (method === 'DELETE' && p === '/captures')                { await handleDeleteCaptures(req, res, url); return true; }

  if (method === 'GET'  && p === '/name')                      { await handleGetName(req, res); return true; }
  if (method === 'POST' && p === '/name')                      { await handleSetName(req, res); return true; }

  if (method === 'GET'  && p === '/owner-names')               { await handleGetOwnerNames(req, res); return true; }
  if (method === 'POST' && p === '/owner-names')               { await handleSetOwnerNames(req, res); return true; }

  return false;
}

// Routes are data as well as code: every route above, in the same order. A `<name>` segment stands for one
// path parameter (here a filename or a state key). test/routes.test.js walks this list.
const routes = [
  { method: 'GET',    path: '/memories' },
  { method: 'POST',   path: '/memory' },
  { method: 'POST',   path: '/memory/score' },
  { method: 'POST',   path: '/memory/<name>/pin' },
  { method: 'POST',   path: '/memory/<name>/archive' },
  { method: 'GET',    path: '/memory/<name>' },
  { method: 'DELETE', path: '/memory/<name>' },
  { method: 'GET',    path: '/state' },
  { method: 'POST',   path: '/state' },
  { method: 'GET',    path: '/state/<name>' },
  { method: 'POST',   path: '/state/<name>' },
  { method: 'POST',   path: '/capture' },
  { method: 'GET',    path: '/captures' },
  { method: 'DELETE', path: '/captures' },
  { method: 'GET',    path: '/name' },
  { method: 'POST',   path: '/name' },
  { method: 'GET',    path: '/owner-names' },
  { method: 'POST',   path: '/owner-names' },
];

module.exports = { route, routes };
