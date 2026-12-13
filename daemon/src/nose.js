'use strict';
/**
 * Nose upgrade (embedder model-swap migration).
 *
 * On launch, reconcile the brain's recorded Nose (embedder) to the one this build bundles. If they differ (e.g. upgrading
 * the MiniLM/384 Nose to nomic/768), back up the raw brain dir, re-dimension the vector column (drops vectors, KEEPS
 * content), record the new Nose, and let the backfill re-embed. SELF-PROTECTING: it ABORTS rather than migrate if the
 * backup can't be made. Idempotent once done (brain_meta is the marker); resumable (backfill re-embeds remaining null
 * rows on any later launch). Old kernels lacking the Nose API are skipped harmlessly.
 *
 * Three guards keep this destructive path from destroying a brain it has no business touching:
 *
 *   1. It runs only after the embedder's selfTest() passed. With the embedder down the reconcile is skipped, the reason
 *      is logged, and nothing in the brain changes. (A daemon whose embedder cannot load must never drop vectors it
 *      cannot rebuild.)
 *   2. It runs only on a brain this build may move. The kernel writes `embed_model = 'Xenova/all-MiniLM-L6-v2'`, dim 384,
 *      version 1 into EVERY brain at init, so that label proves nothing about who made the vectors. A MiniLM-labelled
 *      brain is adopted without asking only when it holds NO embedding at all AND its recorded dim is still 384; a brain
 *      that holds vectors, or was re-dimensioned by its owner, is someone else's. So is any recorded model this build
 *      has never shipped. Such a brain is left alone: the embedder is disabled for this run and status().error says how
 *      to override (`--adopt-nose`, or `adoptNose: true` from a host).
 *   3. It only moves FORWARD. On the bundled model's own line the recorded version must be LOWER than the bundled one,
 *      compared as integers ('10' is newer than '4'). A brain stamped by a NEWER build is left alone, so an older build
 *      and a newer one taking turns on one data dir cannot each drop and rebuild every vector. `--adopt-nose` overrides
 *      this too, and the status error says so.
 *
 * Shared by the daemon's boot (src/elifantd.js) and anything that embeds the daemon. The environment-specific bits are
 * injected via opts:
 *   - brain: the kernel               (default: require('@mediagato/elifant'))
 *   - embed: the bundled Nose         (default: require('./embed'))
 *   - log:   logger fn                (default: no-op)
 *   - adopt: true to take over a brain guard 2 or 3 would leave alone
 *   - onReopenFatal(ctx): called when the brain CANNOT be reopened after the backup close. The brain is CLOSED; the
 *       caller MUST make this terminal — the daemon logs + process.exit(1). It MUST NOT return-and-continue:
 *       reconcileNose returns WITHOUT migrating, and a daemon whose handler returned (or threw — we swallow it) would
 *       fall through to router.start() against a closed brain (every route 500s). Terminal, always.
 *   - onMigrated(info): called after a successful migration with { model, dim, version } (where the ownership stamp, if
 *       there is one, records what the embedder is)
 *
 * Returns { action: 'current' | 'migrated' | 'left-alone' | 'skipped' | 'aborted', ... } so a caller and a test can see
 * what happened without reading the log.
 */
const fs = require('node:fs');
const path = require('node:path');

// The models this build has shipped or may find on the stock line.
const MINILM_ID = 'Xenova/all-MiniLM-L6-v2';
const MINILM_DIM = 384;
const STOCK_MODELS = [MINILM_ID, 'nomic-embed-text-v1.5'];

// Reopen the brain after a close, or treat it as fatal. Used by the Nose upgrade, which must close PGlite to snapshot the
// dir; if it can't reopen, the brain is closed and the caller must NOT proceed to boot the API against it.
async function reopenBrainOrFatal(dataDir, ctx, { brain, log, onReopenFatal }) {
  try {
    await brain.init(dataDir);
    return true;
  } catch (e) {
    log(`Nose upgrade: FATAL -- could not reopen the brain ${ctx}`, e && e.message);
    try { if (onReopenFatal) onReopenFatal(ctx); } catch (_) {}
    return false;
  }
}

// ── migration marker ────────────────────────────────────────────────────────
// A small file written for the whole window the brain is closed + the HTTP API is down during a Nose upgrade (the cpSync
// backup + re-dimension). It lets a watcher tell "memory upgrading" from "app crashed": a face's daemon health-wait holds
// the door open instead of giving up, and an attaching face can show "upgrading". Records the writing process's pid so a
// stale marker (crashed mid-migration) is distinguishable from a live one. Lives in the data dir, NOT brain/ (which must
// stay pristine for a fresh PGlite initdb).
function migrationMarkerPath(dataDir) { return path.join(dataDir, 'elifantd.migrating'); }

function writeMigrationMarker(dataDir, info = {}) {
  try {
    fs.writeFileSync(migrationMarkerPath(dataDir),
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), ...info }));
  } catch (_) { /* best-effort; never block the migration on the marker */ }
}

function clearMigrationMarker(dataDir) {
  try { fs.unlinkSync(migrationMarkerPath(dataDir)); } catch (_) {}
}

// The migration marker object, or null if absent/empty/garbage. The CALLER decides liveness (is m.pid alive?) — kept out
// of here so this module needs no pid probe.
function readMigrationMarker(dataDir) {
  try {
    const raw = fs.readFileSync(migrationMarkerPath(dataDir), 'utf8').trim();
    if (!raw) return null;
    const m = JSON.parse(raw);
    return (m && m.pid) ? m : null;
  } catch (_) { return null; }
}

// ── brain-copy hygiene (disk precheck + retention) ──────────────────────────
const mb = (bytes) => Math.round(bytes / (1024 * 1024));

// Recursively sum the byte size of a directory. Best-effort: unreadable entries are skipped (an undercount is safe here —
// it only makes the precheck more permissive).
function dirSizeBytes(dir) {
  let total = 0, entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    try { total += e.isDirectory() ? dirSizeBytes(p) : fs.statSync(p).size; } catch (_) {}
  }
  return total;
}

// Free bytes on the volume holding `target`, or null if it can't be measured (old Node without statfsSync, or an error) —
// null means "don't block on a check we couldn't run".
function freeBytes(target) {
  try { const s = fs.statfsSync(target); return s.bavail * s.bsize; } catch (_) { return null; }
}

// Keep only the most-recent `keep` dirs whose name starts with `prefix` under `dataDir`; remove the rest. The names END in
// an ISO timestamp, and that is what orders them: the pre-nose names carry a version first, and '10' sorts before '9'.
// `protect` (a name) is never removed and counts as one of the kept: the copy made a moment ago, before the destructive
// step, must exist when that step runs whatever the others are called. Best-effort: a failed rm is logged + skipped
// (retention is hygiene, never load-bearing — a leftover copy is harmless, a thrown error is not).
function pruneBrainBackups(dataDir, prefix, keep, log = () => {}, protect = null) {
  let names;
  try { names = fs.readdirSync(dataDir).filter((n) => n.startsWith(prefix) && n !== protect); } catch (_) { return; }
  const stamp = (n) => { const m = /\d{4}-\d{2}-\d{2}T[\d-]+Z$/.exec(n); return m ? m[0] : n; };
  names.sort((a, b) => (stamp(a) < stamp(b) ? -1 : stamp(a) > stamp(b) ? 1 : 0)); // ascending — newest last
  const spare = Math.max(0, keep - (protect ? 1 : 0));
  for (const n of names.slice(0, Math.max(0, names.length - spare))) {
    try { fs.rmSync(path.join(dataDir, n), { recursive: true, force: true }); log(`pruned old brain copy ${n}`); }
    catch (e) { log(`could not prune ${n}:`, e && e.message); }
  }
}

// Does the brain hold ANY vector? Through the kernel's public API only: every live memory minus the ones still waiting
// for an embedding. An empty brain holds none.
async function holdsEmbeddings(brain) {
  const total = (await brain.getAllMemories({ includeArchived: true })).length;
  if (total === 0) return false;
  // Counted in SQL where the kernel can: the queue's rows carry their whole content, and only the number is wanted.
  const waiting = typeof brain.countMemoriesNeedingEmbedding === 'function'
    ? await brain.countMemoriesNeedingEmbedding()
    : (await brain.getMemoriesNeedingEmbedding(total + 1)).length;
  return waiting < total;
}

// The version as an integer, or null when it is not one ('v2', '', undefined).
function versionNumber(v) {
  return /^\d+$/.test(String(v)) ? Number(v) : null;
}

// Decide whether this build may move the brain. Returns null (go ahead) or the text that says why not.
async function whyLeftAlone(meta, embed, brain) {
  const foreign = `this brain was embedded with ${meta.model} (dim ${meta.dim}); the bundled embedder is not applied. Start with --adopt-nose to re-embed it`;
  if (!STOCK_MODELS.includes(meta.model)) return foreign;                    // a model this build never shipped
  if (meta.model === MINILM_ID) {
    // The kernel labels every brain MiniLM/384 at init: the label proves nothing. Ours to move only when it holds no
    // vector at all AND its dim is still the label's.
    if (meta.dim !== MINILM_DIM || await holdsEmbeddings(brain)) return foreign;
    return null;
  }
  // The bundled model's own line: only forward.
  if (meta.model === embed.EMBED_MODEL_ID) {
    const had = versionNumber(meta.version), has = versionNumber(embed.EMBED_VERSION);
    if (meta.dim !== embed.EMBED_DIM || had === null || has === null) return foreign;
    if (had > has) {
      return `this brain was embedded by a newer build (${meta.model}/${meta.dim}/v${meta.version}; this build is v${embed.EMBED_VERSION}); `
        + 'the bundled embedder is not applied. Start with --adopt-nose to re-embed it anyway';
    }
  }
  return null;
}

// The brain is on this embedder, or the embedder is off. An embedder left "ok" on a brain that was not moved answers every
// save with a count and every search with nothing: the vectors do not fit the column, and no one is told (review of !19).
// "Up" includes an embedder whose process ended and would be started again: it must not come back to a brain not moved.
const isUp = (embed) => embed.status().ok || (typeof embed.mayRestart === 'function' && embed.mayRestart());
function disableIfUp(embed, reason) {
  if (typeof embed.disable === 'function' && isUp(embed)) embed.disable(reason);
}

async function reconcileNose(dataDir, opts = {}) {
  const embed = opts.embed || require('./embed');
  const off = (why) => `the brain was not moved to the bundled embedder (${why}), so semantic search is off for this run; the next start tries again`;
  let done;
  try { done = await _reconcile(dataDir, opts); }
  catch (e) { disableIfUp(embed, off((e && e.message) || e)); throw e; }
  if (!['current', 'migrated', 'left-alone'].includes(done.action)) disableIfUp(embed, off(done.reason));   // left-alone said why itself
  return done;
}

// After something replaced the brain under a running daemon (a rollback): does it still record this embedder?
async function recheckNose({ brain, embed, log = () => {} }) {
  if (!isUp(embed)) return { action: 'skipped' };
  let why;
  try {
    const m = await brain.getEmbedMeta();
    if (m.dim === embed.EMBED_DIM && m.model === embed.EMBED_MODEL_ID && String(m.version) === String(embed.EMBED_VERSION)) return { action: 'current' };
    why = `the brain now records ${m.model}/${m.dim}/v${m.version}`;
  } catch (e) { why = `the brain's embedder record could not be read: ${(e && e.message) || e}`; }
  const reason = `${why}, so semantic search is off until the daemon is restarted and reconciles it`;
  log(`Nose check: ${reason}`);
  embed.disable(reason);
  return { action: 'disabled', reason };
}

async function _reconcile(dataDir, opts = {}) {
  const log = opts.log || (() => {});
  const brain = opts.brain || require('@mediagato/elifant');
  const embed = opts.embed || require('./embed');
  const adopt = opts.adopt === true;
  const onReopenFatal = opts.onReopenFatal;

  // Guard 1: the embedder must have embedded. Otherwise nothing here may change the brain.
  const st = embed.status();
  if (!st.ok) {
    log(`Nose check: the embedder is not available (${st.error || 'not checked'}); the brain is left exactly as it is`);
    return { action: 'skipped', reason: st.error || 'embedder not checked' };
  }

  if (typeof brain.getEmbedMeta !== 'function' || typeof brain.migrateEmbedDim !== 'function') {
    log('Nose check: kernel too old for Nose metadata; skipping');
    return { action: 'skipped', reason: 'kernel too old' };
  }
  let meta;
  try { meta = await brain.getEmbedMeta(); }
  catch (e) { log('Nose check: getEmbedMeta failed; skipping', e.message); return { action: 'skipped', reason: 'getEmbedMeta failed' }; }
  // Model, dim and version are the identity (a version-only bump — the embedder unchanged, but what's HANDED to it
  // reshaped, see embed/index.js's EMBED_VERSION comment — re-embeds exactly like a model swap).
  if (meta.dim === embed.EMBED_DIM && meta.model === embed.EMBED_MODEL_ID && String(meta.version) === String(embed.EMBED_VERSION)) {
    return { action: 'current' };
  }

  // Guards 2 and 3.
  if (!adopt) {
    let why;
    try { why = await whyLeftAlone(meta, embed, brain); }
    catch (e) {
      // Could not tell whose vectors these are: that is "not ours", never "go ahead".
      log('Nose check: could not read the brain to decide; leaving it alone', e && e.message);
      why = `this brain could not be read to decide whether it may be re-embedded (${(e && e.message) || 'error'}); the bundled embedder is not applied`;
    }
    if (why) {
      log(`Nose check: ${why}`);
      embed.disable(why);
      return { action: 'left-alone', reason: why };
    }
  }

  log(`Nose upgrade: ${meta.model}/${meta.dim}/v${meta.version} -> ${embed.EMBED_MODEL_ID}/${embed.EMBED_DIM}/v${embed.EMBED_VERSION}` +
    (meta.dim === embed.EMBED_DIM && meta.model === embed.EMBED_MODEL_ID ? ' (pipeline-version-only bump, same model/dim)' : '') +
    (adopt ? ' (--adopt-nose)' : ''));
  const brainDir = path.join(dataDir, 'brain');

  // Mark the upgrade in progress for the whole window the brain is closed + the HTTP API is down (the cpSync backup +
  // re-dimension can outlast a watcher's normal health-wait on a multi-GB brain). Cleared in finally on EVERY exit
  // (success, backup-abort, fatal-reopen-return) so a marker only ever outlives a hard crash.
  writeMigrationMarker(dataDir, {
    phase: 'nose-upgrade',
    from: `${meta.model}/${meta.dim}`,
    to: `${embed.EMBED_MODEL_ID}/${embed.EMBED_DIM}`,
  });
  try {
    // 1. Back up the raw brain dir BEFORE the destructive re-dimension. Gate on the DIR existing on disk -- NOT a logical
    //    memory count. getAllMemories() can throw on a transient read error (was swallowed -> count 0) or exclude
    //    archived rows, either of which would skip the backup exactly when a brain holds real data the migration is
    //    about to drop vectors for. If the dir exists, snapshot it. (The kernel also takes its own pre-action snapshot
    //    inside migrateEmbedDim; the copy survives a corrupt open, the snapshot is restorable through the kernel, so both
    //    stay.)
    let hasBrainOnDisk = false;
    try { hasBrainOnDisk = fs.existsSync(brainDir) && fs.readdirSync(brainDir).length > 0; }
    catch (_) { hasBrainOnDisk = fs.existsSync(brainDir); }
    if (hasBrainOnDisk) {
      // Disk precheck BEFORE closing/copying: the backup is a full second copy of the brain dir. If the volume can't hold
      // it, abort now (brain still open, no migrate) with a clear message and retry next launch — never half-write a
      // backup and then drop the vector column. Skipped only when free space is unmeasurable (null).
      const need = dirSizeBytes(brainDir);
      const free = (opts.freeBytes || freeBytes)(dataDir); // injectable for tests
      const margin = Math.max(Math.round(need * 0.1), 64 * 1024 * 1024); // 10% or 64MB headroom
      if (free !== null && free < need + margin) {
        log(`Nose upgrade: NOT ENOUGH DISK to upgrade memory -- need ~${mb(need + margin)}MB free to back up, have ${mb(free)}MB. Skipping; will retry when space frees up.`);
        return { action: 'aborted', reason: 'not enough disk' }; // brain still open; no backup, no migrate
      }
      let backedUp = false;
      try {
        await brain.close(); // release the PGlite lock so the dir copies cleanly
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const backup = path.join(dataDir, `brain.pre-nose-${embed.EMBED_VERSION}-${ts}`);
        fs.cpSync(brainDir, backup, { recursive: true });
        backedUp = true;
        log(`Nose upgrade: backed up brain to ${backup}`);
        // Retention: keep this backup + the most-recent prior one (2); prune older pre-nose copies so a brain that
        // upgrades repeatedly can't fill the disk.
        pruneBrainBackups(dataDir, 'brain.pre-nose-', 2, log, path.basename(backup));
      } catch (e) {
        log('Nose upgrade: BACKUP FAILED -- will not migrate without a snapshot', e.message);
      }
      // The brain is CLOSED now regardless. Reopen it. A failed reopen is FATAL -- do not boot the API against a closed
      // brain (every route would 500).
      if (!(await reopenBrainOrFatal(dataDir, 'after the Nose-upgrade backup', { brain, log, onReopenFatal }))) {
        return { action: 'aborted', reason: 'reopen failed' };
      }
      if (!backedUp) {
        log('Nose upgrade: no backup made; skipping migration, will retry next launch');
        return { action: 'aborted', reason: 'no backup' }; // never run the destructive migrate without a backup
      }
    }

    // 2. Re-dimension (drops vectors, keeps content) + record the new Nose. Atomic in the kernel — a torn re-dimension
    //    can't corrupt. The kernel takes a pre-action snapshot first unless told not to; this build never tells it not to.
    let queued;
    try {
      queued = await brain.migrateEmbedDim(embed.EMBED_DIM, { model: embed.EMBED_MODEL_ID, version: embed.EMBED_VERSION });
      log(`Nose upgrade: ${queued} memories queued for re-embed by backfill`);
    } catch (e) {
      log('Nose upgrade: re-dimension FAILED', e.message);
      return { action: 'aborted', reason: 're-dimension failed' };
    }
    // 3. The backfill (later in boot) re-embeds the now-null vectors with the new Nose.
    try { if (opts.onMigrated) await opts.onMigrated({ model: embed.EMBED_MODEL_ID, dim: embed.EMBED_DIM, version: embed.EMBED_VERSION }); }
    catch (e) { log('Nose upgrade: recording the new embedder failed (the migration itself stands)', e && e.message); }
    return { action: 'migrated', queued };
  } finally {
    clearMigrationMarker(dataDir);
  }
}

module.exports = {
  reconcileNose, recheckNose,
  STOCK_MODELS, MINILM_ID, MINILM_DIM,
  migrationMarkerPath, writeMigrationMarker, clearMigrationMarker, readMigrationMarker,
  dirSizeBytes, freeBytes, pruneBrainBackups,
};
