'use strict';
const fs = require('node:fs');
const path = require('node:path');

const brain = require('@mediagato/elifant');
const { log } = require('./log');
const { scrubStaleLocks } = require('./lock');
const { pruneBrainBackups } = require('./backups');

const PROGRESS_MS = 5000;

// brain.init, saying so when it has a database to create. That is the slow open (elifant#52: seconds on a desk machine, most
// of a minute measured in a container, against under a second for a brain that exists), and it is a stranger's first start:
// silence there reads as a hang. brain.old and brain.new count as a brain, since init moves one of them back.
async function initTelling(dataDir, brainDir, everyMs = PROGRESS_MS, say = log) {
  const exists = [brainDir, `${brainDir}.old`, `${brainDir}.new`].some((d) => fs.existsSync(path.join(d, 'PG_VERSION')));
  if (exists) return brain.init(dataDir);
  const t0 = Date.now();
  const seconds = () => Math.round((Date.now() - t0) / 1000);
  say('[elifantd] creating a new brain; this first start can take a minute or more');
  const tick = setInterval(() => say(`[elifantd] still creating the brain (${seconds()} s)`), everyMs);
  try {
    await brain.init(dataDir);
    say(`[elifantd] new brain created in ${seconds()} s`);
  } finally {
    clearInterval(tick);
  }
}

// Resilient brain open — parity with a GUI host's own resilient open. Scrub stale
// PGlite locks, try brain.init; on failure quarantine the corrupt dir to
// brain.broken-<ts> (NON-destructive — old data is preserved next to the live dir
// for manual recovery) and retry fresh. We already hold the singleton lock + passed
// the port pre-check in main(), so this is purely the init + quarantine-retry half
// of the GUI path. Headless: total failure (can't move the dir aside, or a fresh
// init also fails) propagates to main()'s .catch → the daemon exits non-zero, rather
// than opening the API against a dead brain. Returns { recovered, quarantine? }.
//
// A failure of the MACHINE, not of the data (elifant#64), is not corruption: the disk is full, memory ran out, a file limit was hit, a permission was
// refused, or the kernel's database module will not load. Moving a good brain aside for one of those served the keyholder an empty memory. It now
// exits non-zero with the reason and touches nothing. An EMPTY folder holds nothing to keep, so it is tried again in place and never quarantined (a
// failed first creation leaves one, and quarantining it pushed the real quarantine out of the newest two). The prune of old quarantines runs only
// after a fresh brain has opened: pruning before it could delete the only copy of the real brain when that fresh open then failed.
const MACHINE_CODES = new Set(['ENOSPC', 'ENOMEM', 'EMFILE', 'ENFILE', 'EIO', 'EROFS', 'EACCES', 'EPERM', 'EBUSY', 'EDQUOT', 'MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED']);
function isMachineError(e) {
  if (!e) return false;
  if (e.code && MACHINE_CODES.has(e.code)) return true;
  return /out of memory|ENOSPC|ENOMEM|EMFILE|no space left|Array buffer allocation failed|Cannot find module/i.test(String((e && e.message) || e));
}
function isEmptyDir(dir) {
  try { return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length === 0; } catch { return false; }
}

async function openBrainResilient(dataDir, brainDir) {
  scrubStaleLocks(brainDir);
  try {
    await initTelling(dataDir, brainDir);
    return { recovered: false };
  } catch (e1) {
    log('[elifantd] brain.init FAILED first attempt:', (e1 && e1.message) || e1);
    if (isMachineError(e1)) {
      log(`[elifantd] that is a fault of this machine (${(e1 && e1.code) || 'see the message'}), not of the brain: nothing was moved; fix it and start again`);
      throw e1;
    }
    if (isEmptyDir(brainDir)) {
      log('[elifantd] the brain folder is empty: nothing to quarantine, trying again in place');
      await initTelling(dataDir, brainDir);
      return { recovered: false };
    }
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const quarantine = path.join(dataDir, `brain.broken-${ts}`);
    try {
      if (fs.existsSync(brainDir)) {
        fs.renameSync(brainDir, quarantine);
        log('[elifantd] quarantined corrupt brain to', quarantine);
      }
    } catch (e2) {
      log('[elifantd] FAILED to quarantine corrupt brain:', (e2 && e2.message) || e2);
      throw e1; // can't move it aside — surface the original open error; daemon exits 1
    }
    await initTelling(dataDir, brainDir); // fresh dir; if THIS throws too it propagates → daemon exits 1, with every quarantine still there
    // Retention: keep the most-recent 2 quarantines so repeated corruption can't fill the disk with broken-brain copies.
    pruneBrainBackups(dataDir, 'brain.broken-', 2, (m) => log('[elifantd]', m));
    return { recovered: true, quarantine };
  }
}

module.exports = { openBrainResilient, initTelling };
