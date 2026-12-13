'use strict';
/**
 * The ownership stamp: `<dataDir>/elifant-owner.json`.
 *
 * A standalone daemon and a desktop face use the same data directory by default. Without a record of who made a brain,
 * the daemon would silently mount one a product created, two builds would take turns owning one brain with nobody
 * knowing who wrote it last, and an older build that cannot read a newer brain would answer the failed open by moving
 * the brain aside and starting empty (open.js): the keyholder would see an empty brain where theirs was.
 *
 * The stamp is checked in main() BEFORE the brain is opened, and a refusal changes nothing on disk.
 *   { family, name, daemon, kernel, embed, created_at, opened_at, adopted_from }
 * `embed` stays null here; the embedder slice fills it.
 */

const fs = require('node:fs');
const path = require('node:path');

const STAMP_FILE = 'elifant-owner.json';

function stampPath(dataDir) { return path.join(dataDir, STAMP_FILE); }

// The stamp on disk: { stamp } when readable, { missing: true } when there is none, { unreadable: why } when the
// file exists and cannot be used (not JSON, not an object). An unreadable stamp is not "no stamp": it is a refusal.
function readStamp(dataDir) {
  let text;
  try { text = fs.readFileSync(stampPath(dataDir), 'utf8'); }
  catch (e) { return e && e.code === 'ENOENT' ? { missing: true } : { unreadable: (e && e.message) || String(e) }; }
  try {
    const stamp = JSON.parse(text);
    if (!stamp || typeof stamp !== 'object' || Array.isArray(stamp)) return { unreadable: 'it is not a JSON object' };
    return { stamp };
  } catch (e) {
    return { unreadable: `it is not valid JSON (${e.message})` };
  }
}

// Atomic: a temp file in the same folder, then a rename, so a crash never leaves half a stamp.
function writeStamp(dataDir, stamp) {
  fs.mkdirSync(dataDir, { recursive: true });
  const final = stampPath(dataDir);
  const tmp = `${final}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(stamp, null, 2) + '\n');
  fs.renameSync(tmp, final);
}

// 'missing' (no folder), 'empty' (a folder with nothing in it) or 'present'.
function brainState(brainDir) {
  let entries;
  try { entries = fs.readdirSync(brainDir); }
  catch (e) { return e && e.code === 'ENOENT' ? 'missing' : 'present'; }   // unreadable is not empty: never treat it as safe to overwrite
  return entries.length === 0 ? 'empty' : 'present';
}

// A database beside brain/ that the kernel's init renames back when brain/ holds none: what an interrupted rollback leaves
// (kernel _recoverInterruptedSwap). The folder, or null.
function revivable(brainDir) {
  return [`${brainDir}.old`, `${brainDir}.new`].find((d) => fs.existsSync(path.join(d, 'PG_VERSION'))) || null;
}

// "major.minor" of a version string as numbers, or null when it has none.
function majorMinor(v) {
  const m = /^\s*v?(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2])] : null;
}
function newerThan(a, b) {
  const x = majorMinor(a), y = majorMinor(b);
  if (!x || !y) return false;
  return x[0] > y[0] || (x[0] === y[0] && x[1] > y[1]);
}

const TWO_WAYS = 'Two ways on: pass --adopt-brain to take this brain over (the stamp will record what was here), or pass --data-dir with a folder of your own.';

/**
 * What main() should do with this data dir, decided BEFORE anything is opened. Reads only.
 *   { action: 'open', kind: 'fresh' | 'owned' | 'adopt' | 'recreate', previous }   previous = the stamp (or null) that was there
 *   { action: 'refuse', message }                                      the message names what was found
 */
function decide({ dataDir, brainDir, family, kernel, adopt }) {
  // No brain/ is fresh only when there is nothing the open would bring back (elifant#50): a revived brain is checked as any other.
  const state = brainState(brainDir);
  const sibling = state === 'present' ? null : revivable(brainDir);
  if (state !== 'present' && !sibling) return { action: 'open', kind: 'fresh', previous: null };
  const what = sibling ? `the brain in ${sibling} (there is none in ${brainDir}, and opening would move it back)` : `the brain at ${brainDir}`;

  const read = readStamp(dataDir);
  if (read.unreadable) {
    return { action: 'refuse', message: `the owner stamp ${stampPath(dataDir)} cannot be used: ${read.unreadable}. Nothing was changed. Fix or move the file, or pass --data-dir with a folder of your own.` };
  }
  const stamp = read.stamp || null;

  // A brain last opened by a NEWER kernel may hold what this one cannot read. Opening it would fail, and the failed open
  // used to be answered by moving the brain aside and starting empty. Refused for any stamp, with or without --adopt-brain.
  if (stamp && newerThan(stamp.kernel, kernel)) {
    return { action: 'refuse', message: `this brain was last opened by a newer build (kernel ${stamp.kernel}, daemon ${stamp.daemon || 'unknown'}); this one is kernel ${kernel}. Nothing was changed. Run the newer build, or pass --data-dir with a folder of your own.` };
  }

  // A first start that did not finish (elifant#63): the stamp was written BEFORE the brain was made, marked `creating`, and the final stamp
  // replaces it only once the brain is open. So `creating` is a brain this family began and never served: nothing was ever written to it
  // by a keyholder, and the start that left it can be begun again. Only this family's own stamp counts; it is never an adoption.
  if (stamp && stamp.creating === true && stamp.family === family) return { action: 'open', kind: 'recreate', previous: stamp };

  if (stamp && stamp.family === family) return { action: 'open', kind: 'owned', previous: stamp };

  const found = stamp
    ? `an owner stamp of another family ("${stamp.family}")`
    : 'no owner stamp: a brain made by an earlier build or by the kernel library';
  if (!adopt) {
    return { action: 'refuse', message: `${what} has ${found}. Nothing was changed. ${TWO_WAYS}` };
  }
  return { action: 'open', kind: 'adopt', previous: stamp, found };
}

// The stamp to write once the brain has opened.
function nextStamp({ decision, family, name, daemon, kernel, now = new Date().toISOString() }) {
  const prev = decision.previous;
  if (decision.kind === 'owned') {
    return { ...prev, family, name, daemon, kernel, opened_at: now };
  }
  return {
    family, name, daemon, kernel,
    embed: null,
    created_at: now,
    opened_at: now,
    adopted_from: decision.kind === 'adopt'
      ? { found: decision.found, stamp: prev || null, at: now }
      : null,
  };
}

module.exports = { STAMP_FILE, stampPath, readStamp, writeStamp, brainState, majorMinor, newerThan, decide, nextStamp };
