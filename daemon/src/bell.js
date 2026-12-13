'use strict';
// The Bell: the needs-decision feed. Background work that cannot proceed without a human call appends a capture of type
// 'needs-decision'; this reads what is still open. Read-only against the kernel.
const brain = require('@mediagato/elifant');

// The canonical marker is the capture `type`.
const NEEDS_DECISION = 'needs-decision';

// Normalize an elifant capture row into the flat, ms-epoch shape the bucketer
// expects: data fields lifted up, then source/type/ts(ms) overlaid as authoritative.
function flatten(row) {
  const d = (row && row.data && typeof row.data === 'object') ? row.data : {};
  const tsMs = Date.parse(row && row.ts) || 0;
  return Object.assign({}, d, { source: row.source, type: row.type, ts: tsMs, id: row.id });
}

// ── closing is appending ────────────────────────────────────────────────────
// A decision is CLOSED by appending, never by mutating: a later capture with
// the same `key` and `resolved: true` supersedes the open ask (POST
// /api/needs-decision/resolve in http/routes/bell.js writes that closing
// capture, kept OUT of this module so it stays read-only). The de-dupe
// below is what makes the append a resolution: newest row per key wins, and a
// resolved winner drops the whole key from the open list.
//
// "Newest" is NOT decided by `ts` alone: the kernel's `_ts()` truncates to
// whole SECONDS (the kernel's src/index.js, `.replace(/\.\d{3}Z$/, 'Z')`), which
// the Keeper's liveness beat routinely defeats -- a ring and its own later close, or
// two successive rings across a re-arm, land well under a second apart at the
// checkMs cadence this feature runs at (as low as 50ms in tests, and the
// production beat is just as capable of two real writes inside one second).
// The kernel's own `getCaptures` knows this and orders `ts DESC, id DESC`
// precisely so a same-second group still comes out newest-first (its own
// comment: "the id tiebreak also makes same-second events deterministic").
// This function used to take that ordering on faith -- trusting whichever row
// it saw FIRST in a tie rather than checking anything about it -- which is
// only as reliable as the assumption that ndCaps always arrives in perfect
// (ts, id) order. Comparing `id` explicitly and numerically here means the
// tiebreak is actually enforced at this call site instead of merely assumed,
// so a resolve appended microseconds after its ring (well within the same
// truncated second) cannot be read back as older than the ring it closed.
function openDecisions(ndCaps) {
  const byKey = Object.create(null);
  for (const c of ndCaps) {
    const key = String(c.key != null ? c.key : (c.receipt != null ? c.receipt : c.ts));
    const prev = byKey[key];
    const cId = Number(c.id);
    const prevId = prev ? Number(prev.id) : NaN;
    const cTs = c.ts || 0;
    const prevTs = prev ? (prev.ts || 0) : -Infinity;
    const newer = cTs > prevTs ||
      (cTs === prevTs && Number.isFinite(cId) && Number.isFinite(prevId) && cId > prevId);
    if (!prev || newer) byKey[key] = c;
  }
  const opens = Object.values(byKey).filter((c) => !c.resolved);
  opens.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return opens;
}

async function decisionCaptures() {
  // The Bell scans the whole ledger (a decision can stay open for days), keyed
  // by the canonical elifant marker type='needs-decision'.
  let rows = [];
  try { rows = await brain.getCaptures({ type: NEEDS_DECISION, limit: 5000 }); } catch { rows = []; }
  return Array.isArray(rows) ? rows.map(flatten) : [];
}

async function needsDecisionFeed() {
  const opens = openDecisions(await decisionCaptures());
  return {
    count: opens.length,
    open: opens.map((c) => ({
      // `key` is LOAD-BEARING for the resolve path: it must reproduce exactly
      // the string openDecisions de-dupes on (explicit key, else receipt, else
      // the ms-epoch ts stringified), because the resolve route echoes it back
      // as the closing capture's data.key. That is why a KEYLESS ask is still
      // resolvable — its fallback key round-trips to the same bucket.
      key: String(c.key != null ? c.key : (c.receipt != null ? c.receipt : c.ts)),
      source: c.source,
      who: c.who || c.source,
      prompt: c.prompt,
      link: c.link,
      ts: c.ts,
      // pass-through: — 'near-dup' | 'contradiction' | undefined
      // (asks from other producers carry neither) plus the two cited members,
      // so the resolve route can confirm a near-dup merge without a second
      // lookup. Additive: any other consumer of this feed just ignores them.
      kind: c.kind,
      a: c.a,
      b: c.b,
    })),
  };
}

module.exports = { NEEDS_DECISION, openDecisions, needsDecisionFeed };
