'use strict';
/**
 * POST /embed and POST /memories/search. Handlers are moved from the product's API, with one added contract: the daemon
 * starts and answers without an embedder, so each says what it can still do.
 *
 *   embedder up                                  -> as the source.
 *   embedder down + body has `queryEmbedding`    -> works as ever (the caller made the vector).
 *   embedder down + body has only `query`       -> if the kernel exports SEARCH_TEXT_ONLY, a word search:
 *                                                   { hits, degraded: "lexical-only", reason }.
 *                                                   Otherwise 503 { "error": "embedder unavailable: <reason>" }.
 *   POST /embed with the embedder down           -> 503, the same shape.
 */
const brain = require('@mediagato/elifant');
const embed = require('../../embed');
const { ok, bad } = require('../respond');
const { readJsonBody } = require('../gates');
const { ownerNamesOf } = require('../keyholder');

// The embedder is "down" when it has a remembered reason to be: a failed load, a failed self test, or off by choice.
function downReason() { return embed.status().error; }

function unavailable(res, reason) { return bad(res, `embedder unavailable: ${reason}`, 503); }

async function handleEmbed(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  if (typeof body.text !== 'string') return bad(res, 'text required (string)');
  try {
    const vec = await embed.embedText(body.text, body.kind === 'query' ? 'query' : 'document');
    ok(res, { embedding: vec, dim: vec.length, model: embed.MODEL_NAME, ...embed.measure(body.text, body.kind === 'query' ? 'query' : 'document') });
  } catch (e) {
    const reason = downReason();
    if (reason) return unavailable(res, reason);
    if (e.code === 'EMBEDDER_BUSY') return bad(res, e.message, 503);
    bad(res, `embed failed: ${e.message}`, 500);
  }
}

async function handleSearchMemories(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  const { query, queryEmbedding, k, layer, prefix, tier } = body;
  let vec = queryEmbedding;
  let degraded = null;
  if (!vec && typeof query === 'string') {
    try { vec = await embed.embedText(query, 'query'); }
    catch (e) {
      const reason = downReason() || (e.code === 'EMBEDDER_BUSY' ? e.message : null);
      if (!reason) return bad(res, `embed query failed: ${e.message}`, 500);
      // The embedder is down and the caller sent words only. A word search is still an answer, when the kernel can do one.
      if (brain.SEARCH_TEXT_ONLY === true && query.trim()) degraded = { reason };
      else return unavailable(res, reason);
    }
  }
  if (!degraded && !Array.isArray(vec)) return bad(res, 'query (string) or queryEmbedding (number[]) required');
  try {
    const hits = await brain.searchMemories({
      // No vector in the degraded case: the kernel ranks by words alone (K2) and says so on each hit (`lexical: true`).
      ...(degraded ? {} : { queryEmbedding: vec }),
      // queryText activates the kernel's hybrid reranker (lexical + pin-aware recency on top of semantic). Only present
      // when the caller sent a raw query string; a raw queryEmbedding alone falls back to pure semantic.
      queryText: typeof query === 'string' ? query : null,
      k: typeof k === 'number' ? k : 5,
      layer: layer || null,
      prefix: prefix || null,
      // A keyholder-driven query is a real recall -- omitting this left every search silently uncounted, so nothing ever
      // earned strength and decay's reinforcement leg was dead from the app's side.
      recall: 'keyholder',
    });
    // Inject guard: the kernel judges how each hit may travel into an AI-facing context block — 'plain' |
    // 'mark-third-party' | 'hold' (crisis content at any tier; a synthesized row about a third party). Tagged HERE so every
    // surface (extension inject, MCP relay) reads the ONE kernel verdict instead of re-deriving policy. Older kernel
    // (predates injectDisposition) -> no tag; surfaces treat untagged hits as plain (legacy behavior, same
    // graceful-degradation shape as `relevant`).
    const canGuard = typeof brain.injectDisposition === 'function';
    // The keyholder's own names (kernel 0.27.0), read once per search: a memory that names them is not held as being about someone else.
    const guardCtx = canGuard ? { ownerNames: await ownerNamesOf() } : undefined;
    const guarded = canGuard ? hits.map((h) => ({ ...h, inject: brain.injectDisposition(h, guardCtx) })) : hits;
    // Relevance is the kernel's call now, not each shell's. When a shell names a tier ('strict' for ambient auto-inject,
    // 'loose' for user-driven explore) we TAG each hit with the kernel's verdict + echo the floor used, so the shell
    // filters on `relevant` instead of hardcoding a number that drifts. No tier -> raw hits (backward compatible:
    // pre-tier shells keep their own fallback floor). The typeof guard keeps this safe against an OLDER kernel that
    // predates isRelevant: tagging is simply skipped and the shell's fallback floor (which mirrors the kernel tier) takes
    // over.
    const canTag = (tier === 'strict' || tier === 'loose') && typeof brain.isRelevant === 'function';
    const extra = degraded ? { degraded: 'lexical-only', reason: degraded.reason } : {};
    if (canTag) {
      const tagged = guarded.map((h) => ({ ...h, relevant: brain.isRelevant(h, tier) }));
      ok(res, { hits: tagged, tier, floor: brain.RELEVANCE_FLOORS[tier], ...extra });
    } else {
      ok(res, { hits: guarded, ...extra });
    }
  } catch (e) {
    bad(res, `search failed: ${e.message}`, 500);
  }
}

async function route(method, p, req, res) {
  if (method === 'POST' && p === '/embed')             { await handleEmbed(req, res); return true; }
  if (method === 'POST' && p === '/memories/search')   { await handleSearchMemories(req, res); return true; }
  return false;
}

// Routes are data as well as code: every route above. test/routes.test.js walks this list.
const routes = [
  { method: 'POST', path: '/embed' },
  { method: 'POST', path: '/memories/search' },
];

module.exports = { route, routes };
