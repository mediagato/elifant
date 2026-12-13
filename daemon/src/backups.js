'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Keep only the most-recent `keep` dirs whose name starts with `prefix` under
// `userData`; remove the rest. The names embed an ISO timestamp, so a lexicographic
// sort is chronological. Best-effort: a failed rm is logged + skipped (retention is
// hygiene, never load-bearing — a leftover copy is harmless, a thrown error is not).
function pruneBrainBackups(userData, prefix, keep, log = () => {}) {
  let names;
  try { names = fs.readdirSync(userData).filter((n) => n.startsWith(prefix)); } catch (_) { return; }
  names.sort(); // ascending — newest last
  for (const n of names.slice(0, Math.max(0, names.length - keep))) {
    try { fs.rmSync(path.join(userData, n), { recursive: true, force: true }); log(`pruned old brain copy ${n}`); }
    catch (e) { log(`could not prune ${n}:`, e && e.message); }
  }
}

module.exports = { pruneBrainBackups };
