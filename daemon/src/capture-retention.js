'use strict';
// Capture retention sweep — reclaims space from machine-written captures without ever touching content a keyholder or
// the Keeper actually reads. WHICH capture sources are deleted, and after how many days, is configuration
// (config `retention: [{ source, days }]`): the table is EMPTY by default, and an empty table deletes nothing. A source
// a stranger's feeder writes must never vanish because someone else's product had a window for it.
//
// A standalone module (not part of the scheduler) so it is small, independently testable, with a temp-brain test.
//
// A host's table should NEVER name, and this sweep gives no help to:
//   - source 'thought' / 'keeper'      — the Keeper's own reasoning trail;
//   - type 'needs-decision'            — the Bell's open asks; deleting one out from under a keyholder who hasn't
//     answered yet is a real loss, not tidying, regardless of age.
// A PURE-time prune (until with no source) is never issued — deleteCaptures only advances the merge watermark on a
// pure-time call, and that would block recovery of every OTHER source's captures too. Every call here is scoped by
// source, so none of them touch the watermark (documented, acceptable edge in the kernel's own deleteCaptures comment:
// scoped-prune captures may resurrect on merge).

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Run one retention pass over `retention`. `now` is injectable for tests; production omits it (real wall clock). Logs
 * every reap count through the caller's log(), INCLUDING zeros — a silent zero is exactly how a sweep that stopped
 * working goes unnoticed.
 */
async function runCaptureRetentionSweep(brain, { retention = [], log = () => {}, now = Date.now() } = {}) {
  const results = [];
  for (const { source, days } of retention) {
    const until = new Date(now - days * DAY_MS).toISOString();
    let reaped = 0;
    try {
      reaped = await brain.deleteCaptures({ source, until });
    } catch (e) {
      log(`[capture-retention] sweep of source=${source} failed: ${e.message}`);
      results.push({ source, days, reaped: null, error: e.message });
      continue;
    }
    log(`[capture-retention] source=${source} until=${until}: reaped ${reaped}`);
    results.push({ source, days, reaped });
  }
  return results;
}

module.exports = { runCaptureRetentionSweep };
