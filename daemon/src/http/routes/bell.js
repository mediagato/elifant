'use strict';
/** The Bell's routes: GET /api/needs-decision and POST /api/needs-decision/resolve. */
const brain = require('@mediagato/elifant');
const bell = require('../../bell');
const { ok, bad, notFound } = require('../respond');
const { readJsonBody } = require('../gates');
const { vouchRefusal } = require('../keyholder');

async function handleNeedsDecision(req, res) {
  try { ok(res, await bell.needsDecisionFeed()); }
  catch (e) { bad(res, `needs-decision failed: ${e.message}`, 500); }
}

// The Bell's resolve action — the ONE write the Bell has.
// A decision is closed by APPENDING a new needs-decision capture with the same
// `key` and `resolved: true`; the original ask is never touched (the capture
// stream is an event log — openDecisions keeps the newest row per key and
// filters resolved winners out of the open list). The resolution row echoes
// WHAT was decided (prompt / who / asked_ts from the open item, plus the
// resolution verb), so closing a decision never erases what the decision was.
// bell.js stays read-only: the lookup goes through bell.needsDecisionFeed(),
// the write happens here like every other write handler. Deliberately GENERIC —
// `resolution` defaults to 'dealt-with'; another producer's verbs pass through
// this same plumbing.
async function handleResolveDecision(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch (e) { return bad(res, e.message); }
  const key = (body && typeof body.key === 'string') ? body.key.trim() : '';
  if (!key) return bad(res, 'key required (string)');
  let resolution = 'dealt-with';
  if (body.resolution !== undefined) {
    if (typeof body.resolution !== 'string' || !body.resolution.trim()) {
      return bad(res, 'resolution must be a non-empty string when present');
    }
    resolution = body.resolution.trim().slice(0, 120);
  }
  // Look the key up in the CURRENT open list: resolving a phantom key — or one
  // already resolved — is a visible 404, never a silent junk append.
  let feed;
  try { feed = await bell.needsDecisionFeed(); }
  catch (e) { return bad(res, `needs-decision read failed: ${e.message}`, 500); }
  const open = (feed.open || []).find((c) => c.key === key);
  if (!open) return notFound(res, `no open decision with key '${key}'`);

  // Resolving a near-dup ask with resolution:'merge'
  // ALSO confirms the pair to the kernel (brain.confirmDuplicate), so your
  // decision counts as real promotion evidence instead of just silencing the
  // Bell. Validated and written BEFORE the closing capture below, so a
  // rejected confirm (crisis content, a member deleted since the ask) leaves
  // the decision open rather than closing it over a merge that never happened.
  // Contradictions  are never eligible here — 'merge' only ever applies
  // to a 'near-dup' kind; their "never auto-resolve" stays absolute regardless
  // of what verb this route is passed.
  let confirmed = null;
  const unvouched = vouchRefusal(res);
  if (resolution === 'merge') {
    if (open.kind !== 'near-dup') {
      return bad(res, `resolution 'merge' only applies to a near-dup ask (this one is '${open.kind || 'unknown'}')`);
    }
    if (!open.a || !open.b || !open.a.filename || !open.b.filename) {
      return bad(res, 'this decision has no cited a/b members to confirm');
    }
    // A merge writes a row that says the keyholder confirmed it (elifant#65).
    if (unvouched) return bad(res, "resolution 'merge' records the keyholder's own confirmation: " + unvouched, 403);
    try {
      confirmed = await brain.confirmDuplicate(open.a.filename, open.b.filename);
    } catch (e) {
      return bad(res, `confirm failed: ${e.message}`, 500);
    }
  }

  try {
    const result = await brain.addCapture({
      source: 'bowl',
      type: bell.NEEDS_DECISION,
      data: {
        key,                        // same bucket as the ask — this is what closes it
        resolved: true,
        resolution,
        resolved_by: unvouched ? 'a local writer' : 'keyholder',
        // the record of what was decided, carried on the resolution itself:
        prompt: open.prompt,
        who: open.who,
        asked_ts: open.ts,          // ms epoch of the original ask
      },
      // A resolution is an event, never a repeat to collapse. Without this,
      // addCapture de-dupes it against the newest (bowl, needs-decision) row:
      // resolve an ask, let it re-ring inside the same second with the same
      // prompt, resolve again, and the second resolution is byte-identical to
      // the first, so it is silently dropped (still a 200) and the ask stays
      // open. That was the keeper-schedule 'can never tick' flake.
      allowDuplicate: true,
    });
    ok(res, { resolved: key, resolution, capture: result, confirmed });
  } catch (e) {
    bad(res, `resolve failed: ${e.message}`, 500);
  }
}

async function route(method, p, req, res) {
  if (method === 'GET'  && p === '/api/needs-decision')         { await handleNeedsDecision(req, res); return true; }
  if (method === 'POST' && p === '/api/needs-decision/resolve') { await handleResolveDecision(req, res); return true; }
  return false;
}

const routes = [
  { method: 'GET',  path: '/api/needs-decision' },
  { method: 'POST', path: '/api/needs-decision/resolve' },
];

module.exports = { route, routes };
