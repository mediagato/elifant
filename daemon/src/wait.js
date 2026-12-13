'use strict';
// waitForDaemon — decide when a spawned elifantd has come up, failed, or wedged.
//
// Pure logic, every input injected: the clock and sleep are parameters, so the tests run instantly instead of actually
// waiting 90 seconds.
//
// THE RULE: the failure predicate is "did the daemon PROCESS die", not "did a stopwatch expire". A fixed deadline answers
// the wrong question and is wrong in both directions — it declares failure on a live daemon still opening the brain, and
// it waits the full timeout on a daemon that died instantly.
//
// Why: the wait was once a flat 12 s. Cold start crept 4 s -> 9 s -> 10.1 s -> 14.4 s as the brain grew, crossed the line,
// and a face told its keyholder the daemon "failed to start" 2.4 seconds BEFORE it logged "brain opened". It served fine
// all day. Raising 12 s to a larger constant only moves the same cliff; the brain keeps growing.

const DEFAULTS = {
  startupCeilMs: 90 * 1000,        // bounds a live-but-wedged start
  migrateCeilMs: 20 * 60 * 1000,   // a multi-GB Nose-upgrade cpSync runs before the daemon serves
  slowStartMs: 12 * 1000,          // log threshold only — never a failure
  pollMs: 300,
};

/**
 * @returns {Promise<{ok: boolean, reason: string, ms: number}>}
 *   reason: 'healthy' | 'exited' | 'ceiling'
 */
async function waitForDaemon(opts) {
  const {
    isHealthy,                       // async () => bool
    isMigrating = () => false,       // () => bool  (live migration marker)
    isAlive = () => true,            // () => bool  (daemon process still running)
    onMigrating,                     // optional GUI hook, fired once
    log = () => {},
    now = Date.now,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = opts;
  const cfg = { ...DEFAULTS, ...opts };

  const startedAt = now();
  let deadline = startedAt + cfg.startupCeilMs;
  let migrateDeadline = null;
  let warnedSlow = false;

  while (now() < deadline) {
    await sleep(cfg.pollMs);

    if (await isHealthy()) {
      const ms = now() - startedAt;
      log(`elifantd up in ${(ms / 1000).toFixed(1)}s${migrateDeadline ? ' after brain upgrade' : ''}`);
      return { ok: true, reason: 'healthy', ms };
    }

    if (isMigrating()) {
      if (migrateDeadline === null) {
        migrateDeadline = now() + cfg.migrateCeilMs;
        log('elifantd is upgrading memory (Nose migration) — extending the health-wait');
        try { onMigrating?.(); } catch (_) { /* GUI hook must never break the wait */ }
      }
      deadline = migrateDeadline;
      continue;                      // a migrating daemon IS progress; skip the liveness check
    }

    // Process gone and it never served: a genuine failure, known NOW rather than
    // after the ceiling.
    if (!isAlive()) {
      const ms = now() - startedAt;
      log(`elifantd exited during startup — see logs/elifantd-stdio.log`);
      return { ok: false, reason: 'exited', ms };
    }

    if (!warnedSlow && now() - startedAt > cfg.slowStartMs) {
      warnedSlow = true;
      log(`elifantd slow to start (>${cfg.slowStartMs / 1000}s) but alive — still waiting`);
    }
  }

  const ms = now() - startedAt;
  log(`elifantd did NOT come up within ${(ms / 1000).toFixed(0)}s ceiling`);
  return { ok: false, reason: 'ceiling', ms };
}

module.exports = { waitForDaemon, DEFAULTS };
