'use strict';
/**
 * elifantd — the elifant daemon.
 *
 * Standalone owner of the local brain (the single PGlite writer), so EVERY surface can
 * mount the same brain whether or not a GUI is open: a desktop shell and a browser
 * extension hit the REST surface on 127.0.0.1, an MCP stdio shim relays to it, and any
 * other local surface shares the same loopback brain.
 *
 * This is the HTTP (shell↔kernel) face of the dual-protocol mount point. MCP
 * (AI↔kernel) stays a thin stdio relay that points here.
 *
 * Single-writer safety lives in ./lock.js: the lock and the port check come BEFORE
 * PGlite is touched, and only once we provably own the brain do we scrub + init.
 */

const fs = require('node:fs');
const path = require('node:path');

const brain = require('@mediagato/elifant');
const config = require('./config');
const { log, openLogFile, closeLogFile } = require('./log');
const { acquireSingleton, reclaimBeforeBoot, readRaw, setLockPort, releaseLock, portInUse } = require('./lock');
const { confirmHolder } = require('./holder');
const { openBrainResilient } = require('./open');
const { decide, nextStamp, writeStamp, readStamp } = require('./stamp');
const { reconcileNose, clearMigrationMarker } = require('./nose');
const { embedOnSave, startBackfill } = require('./backfill');
const { startDailySnapshot, stopDailySnapshot } = require('./sched/snapshot');
const { startKeeper, stopKeeper } = require('./sched/keeper');

// What made this brain's vectors, in the ownership stamp (stamp.js): the embedder's model, dim and version, written after a
// reconcile that succeeded. Best-effort: a stamp that cannot be updated is logged, never fatal (the brain is fine).
function recordEmbedder(dataDir, info) {
  try {
    const read = readStamp(dataDir);
    if (!read.stamp) return;
    writeStamp(dataDir, { ...read.stamp, embed: { model: info.model, dim: info.dim, version: info.version } });
  } catch (e) { log('[elifantd] could not record the embedder in the stamp:', (e && e.message) || e); }
}
const router = require('./http/router');

// How long a signalled stop may take in all, and how long of that the last attempt to close the brain gets. Inside the 10 s a
// container runtime waits before it kills.
const SHUTDOWN_DEADLINE_MS = 8_000;
const LAST_CLOSE_MS = 1_500;
const within = (ms, work) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  Promise.resolve(work).catch(() => {}).then(() => { clearTimeout(t); resolve(); });
});

// A start that was refused. The bin turns it into `exitCode`; a host sees createDaemon().start() reject with `code`.
class StartRefused extends Error {
  constructor(message, code, exitCode) { super(message); this.code = code; this.exitCode = exitCode; }
}

// Everything between "start" and "serving", for the bin (main) and for a host (createDaemon, index.js). It never ends the
// process and installs no signal handler. Resolves with { port, dataDir, stop }.
async function boot({ beforeOpen, onReopenFatal } = {}) {
  const dataDir = config.resolveDataDir();
  const brainDir = path.join(dataDir, 'brain');
  const port = config.resolvePort();
  const version = config.resolveVersion();

  // A host's own preparation (migrating data an older shell kept elsewhere) runs HERE, BEFORE the data dir (logs/lock)
  // is created, so a migration target is still absent.
  if (beforeOpen) await beforeOpen(dataDir);

  openLogFile(dataDir);
  config.resolveRetention();   // a table that cannot be used stops the start, not the 4am sweep
  log('[elifantd] starting — data dir:', dataDir, 'pid', process.pid);

  // (1) Lock-file singleton — reject a second elifantd cleanly.
  let lockPath = acquireSingleton(dataDir, { port });
  if (!lockPath) {
    // Exit 0 only when the holder shows it is the daemon of this data dir. Anything else is a failure, with the reason, so
    // that a supervisor retries and a person is told.
    const file = path.join(dataDir, 'elifantd.lock');
    const asked = readRaw(file);
    const seen = await confirmHolder({ lockPath: file, dataDir, port });
    if (seen.ok) {
      log('[elifantd] another elifantd already owns the brain');
      throw new StartRefused('another elifantd already owns the brain', 'ALREADY_RUNNING', 0);
    }
    lockPath = reclaimBeforeBoot(file, asked, { port });
    if (!lockPath) {
      log(`[elifantd] not starting: ${seen.why}`);
      console.error(`elifantd: ${seen.why}`);
      throw new StartRefused(seen.why, 'LOCK_UNCONFIRMED', 2);
    }
  }
  const release = () => { releaseLock(lockPath); };
  process.on('exit', release);
  // From here every refusal or failure gives the brain and the lock back.
  const giveUp = async () => {
    try { stopKeeper(); } catch {}
    try { stopDailySnapshot(); } catch {}
    try { await router.stop(); } catch {}
    try { require('./embed').shutdown(); } catch {}
    try { await brain.close(); } catch {}
    release();
    process.removeListener('exit', release);
  };
  try {

  // (2) Port singleton — bail before any PGlite open if someone else owns the port. We hold
  // THIS data dir's lock, so whoever holds the port is not the daemon of this data dir: on a
  // shared machine it is another user's daemon, and a client of ours would talk to THEIR brain.
  // That is a failure (exit 2), unlike the lock case above, where the owner of this brain is
  // already serving it (exit 0).
  if (await portInUse(port, config.HOST)) {
    const why = `port ${port} on ${config.HOST} is held by a process that does not own this data dir (${dataDir})`;
    log(`[elifantd] ${why} — not opening the brain`);
    throw new StartRefused(why, 'PORT_TAKEN', 2);
  }

  // (3) The ownership stamp (stamp.js), checked BEFORE anything opens the brain. A brain this family did not make, or
  // that a newer build last opened, is refused here, with nothing changed on disk (exit 2, lock released). The
  // quarantine in openBrainResilient below is for a brain that PASSED this check and then fails to open; it never
  // runs after a refusal.
  const family = config.resolveFamily();
  const kernelVersion = require('@mediagato/elifant/package.json').version;
  const decision = decide({ dataDir, brainDir, family, kernel: kernelVersion, adopt: config.resolveAdoptBrain() });
  if (decision.action === 'refuse') {
    log(`[elifantd] refusing to open the brain: ${decision.message}`);
    console.error(`elifantd: ${decision.message}`);
    throw new StartRefused(decision.message, 'BRAIN_REFUSED', 2);
  }

  // The data dir is ours, so no upgrade is running: a marker left by one that died (a crash, or the fatal exit below,
  // which skips its cleanup) would tell a watcher "memory upgrading" for ever.
  clearMigrationMarker(dataDir);

  // A first start is slow (creating a brain takes 20 to 40 s) and a keyholder who presses Ctrl+C in it used to leave a half-made folder the next start
  // refused for want of a stamp (elifant#63). So a brain this start is about to MAKE is stamped first, marked `creating`; the stamp below replaces it
  // once the brain is open. A start that finds `creating` knows the folder is its own, half-made and never served, and begins it again.
  if (decision.kind === 'recreate') {
    log('[elifantd] the brain here was left half-made by a first start that did not finish (its stamp says creating): starting it again');
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
  if (decision.kind === 'fresh' || decision.kind === 'recreate') {
    writeStamp(dataDir, { family, name: config.resolveName(), daemon: version, kernel: kernelVersion, creating: true, started_at: new Date().toISOString() });
  }

  // We provably own the brain now. Safe to open — resilient (scrub + init, then
  // quarantine-and-retry on a corrupt dir).
  const opened = await openBrainResilient(dataDir, brainDir);
  writeStamp(dataDir, nextStamp({ decision, family, name: config.resolveName(), daemon: version, kernel: kernelVersion }));
  if (decision.kind === 'adopt') log(`[elifantd] adopted a brain with ${decision.found}; the stamp records it`);
  log(opened.recovered
    ? `[elifantd] brain opened (RECOVERED — corrupt dir quarantined to ${opened.quarantine})`
    : '[elifantd] brain opened');
  // In daemon mode the recovery is otherwise SILENT (only this log). Record it so the
  // next attaching face surfaces it once (that face consumes + clears this on attach).
  if (opened.recovered) {
    try {
      fs.writeFileSync(path.join(dataDir, 'last-recovery.json'),
        JSON.stringify({ quarantine: opened.quarantine, at: new Date().toISOString() }));
    } catch (e) { log('[elifantd] could not record recovery for the GUI:', (e && e.message) || e); }
  }

  // The embedder (the Nose). INVARIANT: the reconcile MUST precede router.start() — it closes+reopens the shared brain
  // singleton, so the HTTP listener must not be up during that window. The backfill starts after the listener.
  //
  // Unless --no-nose, selfTest() runs ONCE first and /health reports its result from the first request. The reconcile runs
  // only if that passed (nose.js says why, and what else it refuses to touch). A daemon whose embedder cannot load still
  // starts: it says why in /health, saves work, and no vector in the brain is changed.
  const embed = require('./embed');
  embed.startOver();
  embed.setEmbedTimeoutMs(config.resolveEmbedTimeoutMs());
  if (config.resolveNoNose()) {
    embed.disable('the embedder is switched off (--no-nose)');
    log('[elifantd] the embedder is off (--no-nose): no self test, no reconcile, no backfill');
  } else {
    const tested = await embed.selfTest();
    log(tested.ok ? '[elifantd] embedder self test passed' : `[elifantd] embedder self test FAILED: ${tested.error}`);
    let reopenFailed = null;
    try {
      const done = await reconcileNose(dataDir, {
        brain, log, embed, adopt: config.resolveAdoptNose(),
        onReopenFatal: (ctx) => { reopenFailed = ctx; if (onReopenFatal) onReopenFatal(ctx); },
        onMigrated: (info) => recordEmbedder(dataDir, info),
      });
      // A brain already on this embedder records it too: the stamp says what made the vectors, whichever way it got here.
      if (done && done.action === 'current') recordEmbedder(dataDir, { model: embed.EMBED_MODEL_ID, dim: embed.EMBED_DIM, version: embed.EMBED_VERSION });
    } catch (e) {
      // reconcileNose has already switched the embedder off.
      log('[elifantd] Nose reconcile threw (continuing without semantic search):', (e && e.message) || e);
    }
    // The brain is CLOSED. Never go on to serve it (the bin has already ended the process; a host gets a failed start).
    if (reopenFailed) throw new StartRefused(`the brain could not be reopened ${reopenFailed}`, 'REOPEN_FAILED', 1);
    // Embed on save, through the hook (a host's own hook still runs, after ours). A no-op while the embedder is down.
    const hostHook = config.resolveHooks().onMemorySaved;
    config.configure({ hooks: { onMemorySaved: async (filename, content) => { await embedOnSave(filename, content); await hostHook(filename, content); } } });
  }

  const server = await router.start();
  const servedPort = server.address().port;
  setLockPort(lockPath, servedPort);
  log(`[elifantd] serving on http://${config.HOST}:${servedPort}`);
  if (embed.status().ok) startBackfill().catch((e) => log('[elifantd] backfill:', (e && e.message) || e));

  // Daily auto-snapshot. The daemon is the always-on owner, so a 4am snapshot actually fires even with no face open.
  try { startDailySnapshot(); log('[elifantd] daily auto-snapshot armed'); } catch (e) { log('[elifantd] daily snapshot arm failed:', e.message); }
  // The Keeper — idle-time neighbour graph + shelving + thoughts. Armed by the brain owner, same exclusivity story as
  // the snapshot above. ARMING IS NOT SUCCESS: on a kernel with no keeperTick() the scheduler used to arm silently and
  // this line still said 'armed', which is the log telling the operator a lie. startKeeper reports whether a pass is
  // schedulable at all; either way the keyholder gets the Bell, this is just the operator's copy of the same fact.
  try {
    const k = startKeeper();
    log(k && k.capable === false
      ? '[elifantd] keeper armed but THIS KERNEL HAS NO keeperTick() — no pass can run; the Bell will say so'
      : `[elifantd] keeper armed (idle scheduler${config.resolveDecay() ? ', decay on' : ''})`);
  } catch (e) { log('[elifantd] keeper arm failed:', e.message); }

  let stopped = null;
  const stop = () => {
    if (!stopped) stopped = (async () => {
      await within(3_000, stopKeeper());   // a pass in flight gets this long to finish; the listener and the brain still close
      await giveUp();
      await closeLogFile();
    })();
    return stopped;
  };
  return { port: servedPort, dataDir, version, stop };
  } catch (e) {
    await giveUp();
    await closeLogFile();
    throw e;
  }
}

async function main() {
  let running;
  try {
    // A brain that cannot be reopened mid-upgrade is terminal on the spot (nose.js says why).
    running = await boot({ onReopenFatal: (ctx) => { log('[elifantd] FATAL — brain reopen failed', ctx, '— exiting 1'); process.exit(1); } });
  } catch (e) {
    if (e instanceof StartRefused) process.exit(e.exitCode);
    throw e;
  }
  console.log(`elifantd ${running.version} serving http://${config.HOST}:${running.port}  data: ${running.dataDir}`);
  const shutdown = async (signal) => {
    log(`[elifantd] ${signal} — shutting down`);
    // Whatever hangs (a pass in flight, a query that does not return), the process ends: the brain is asked to close once
    // more, and the exit handler releases the lock.
    const deadline = setTimeout(async () => {
      log(`[elifantd] the shutdown did not finish within ${SHUTDOWN_DEADLINE_MS / 1000} s: closing the brain and exiting`);
      await within(LAST_CLOSE_MS, brain.close());
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS - LAST_CLOSE_MS);
    try { await running.stop(); } catch {}
    clearTimeout(deadline);
    process.exit(0);
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => { shutdown(sig); });
  }
}

module.exports = { main, boot, StartRefused };
