'use strict';
/**
 * Singleton lock and stale-lock handling, moved from elifantd.js.
 *
 * SINGLE-WRITER SAFETY (the load-bearing part). PGlite is hard single-writer: exactly
 * one OS process may hold the brain. elifantd acquires a real, liveness-aware singleton
 * BEFORE it touches PGlite: (1) an exclusive lock file recording our PID and port, reclaimed only
 * if that process is provably gone (a live holder is then asked who it is, holder.js); (2) a port pre-check that bails if anything already owns
 * the API port. Only once we provably own the brain do we scrub + init.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { log } = require('./log');

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0); // signal 0 = existence check, doesn't actually signal
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // exists but owned by another user → still alive
  }
}

// Parse the lock's recorded holder. The format is JSON {pid, startedAt, exe, port, bootId}; a bare
// integer (older builds) is still accepted for back-compat. null if missing/empty/garbage.
function readLockHolder(lockPath) {
  return parseHolder(readRaw(lockPath));
}

function parseHolder(text) {
  const raw = (text || '').trim();
  if (!raw) return null;
  if (raw[0] === '{') {
    try { const o = JSON.parse(raw); return (o && o.pid) ? { pid: o.pid, startedAt: o.startedAt || null, exe: o.exe || null, port: o.port || null, bootId: o.bootId || null } : null; } catch { return null; }
  }
  const pid = parseInt(raw, 10);
  return pid ? { pid, startedAt: null, exe: null, port: null, bootId: null } : null;
}

// This boot of the machine, where the platform names it (Linux); null elsewhere. Unlike a time, it does not move when the
// clock does.
function bootId() {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch { return null; }
}

// Could the lock be held by a LIVE process? Only certain proof makes it stale: the process is gone; the lock names OUR pid
// and was written before this process began (a daemon that is PID 1 in a container finds its own number after every unclean
// stop); or it was written in another boot of the machine. The clock alone never does: after a forward clock step (no
// real-time clock until NTP, a virtual machine resumed) a live writer's lock looks older than the boot. A true here says
// only that the number is in use; whether that process is the daemon is asked of its /health (holder.js).
function lockHolderIsLive(holder) {
  if (!holder || !isAlive(holder.pid)) return false;
  if (holder.pid === process.pid) {
    const startedMs = Date.parse(holder.startedAt);
    return Number.isFinite(startedMs) && startedMs >= Date.now() - process.uptime() * 1000 - 1000;
  }
  const boot = bootId();
  return !(holder.bootId && boot && holder.bootId !== boot);
}

// The locks this process holds: path -> the exact content it wrote.
const held = new Map();

function payloadFor(port) {
  return JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), exe: path.basename(process.execPath), port: port || null, bootId: bootId() });
}

// Record the port actually served, so a later starter can ask this daemon who it is. Only on a lock that is still ours.
function setLockPort(lockPath, port) {
  const mine = held.get(lockPath);
  if (!mine || readRaw(lockPath) !== mine) return false;
  const next = JSON.stringify({ ...JSON.parse(mine), port });
  const tmp = `${lockPath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, next);
    fs.renameSync(tmp, lockPath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    log('[elifantd] could not record the port in the lock:', e.message);
    return false;
  }
  held.set(lockPath, next);
  return true;
}

// Give the lock back: it is removed only while it still holds what this process wrote.
function releaseLock(lockPath) {
  const mine = held.get(lockPath);
  held.delete(lockPath);
  if (!mine || readRaw(lockPath) !== mine) return false;
  try { fs.unlinkSync(lockPath); return true; } catch { return false; }
}

// Create `target` holding `payload`, only if nothing is there: true, or false when it exists. CONTENT-FIRST + atomic: write to a
// per-pid temp, then hardlink it into place. linkSync is exclusive, so the file is never visible without its content.
function createExclusive(target, payload) {
  const tmp = `${target}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, payload);
    fs.linkSync(tmp, target);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e; // EACCES / ENOSPC / ACL
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

// The file's text; null when it is not there; '' when it is there and cannot be read.
function readRaw(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? null : ''; }
}

// Replace the stale lock that read `staleRaw` (elifant#49: reading it, unlinking it and linking a new one let a second starter
// unlink the first one's fresh lock). Only the holder of a takeover token, an exclusive file named for that stale content, may
// remove it, and only after reading that the lock still says the same. A token left by a starter that died is passed over for
// the next number; a live one means another starter is taking over now. Returns 'won', 'busy' (someone else's) or 'changed'.
function takeOver(lockPath, staleRaw, payload) {
  const base = `${lockPath}.take.${crypto.createHash('sha1').update(staleRaw).digest('hex').slice(0, 16)}`;
  for (let n = 0; n < 8; n++) {
    const token = `${base}.${n}`;
    if (!createExclusive(token, payload)) {
      if (lockHolderIsLive(readLockHolder(token))) return 'busy';
      continue;
    }
    let won = false;
    try {
      if (readRaw(lockPath) !== staleRaw) return 'changed';
      try { fs.unlinkSync(lockPath); } catch {}
      won = createExclusive(lockPath, payload); // a starter that found no lock at all may have been quicker
      return won ? 'won' : 'changed';
    } finally {
      // Our own token goes; after a win, so do the dead ones below it: whoever takes one now reads a lock that has changed.
      for (let i = won ? 0 : n; i <= n; i++) { try { fs.unlinkSync(`${base}.${i}`); } catch {} }
    }
  }
  return 'busy';
}

// Acquire the exclusive singleton lock. Returns the lock path on success, or null if the lock
// is held by a live process (or another starter is taking it over). A stale lock (lockHolderIsLive
// says when) is reclaimed. Non-EEXIST errors (EACCES/ENOSPC/ACL) are rethrown so the
// caller can surface a dialog + clean quit (see openBrainResilient in a GUI host).
//
// The lock lives in the PARENT data dir, NOT inside <dataDir>/brain — PGlite's initdb
// (run on a FRESH brain) requires an EMPTY brain dir and aborts if any stray file is
// present. Keeping the lock out of brain/ leaves the dir pristine for first-run init.
//
// Acquisition is createExclusive(): the lock is never visible without its content, closing
// the create→write gap where a racer could read an empty lock and wrongly reclaim a live
// owner. A stale lock is replaced through takeOver(), so exactly one starter gets it.
function acquireSingleton(dataDir, { port } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, 'elifantd.lock');
  const payload = payloadFor(port);
  const won = () => { held.set(lockPath, payload); return lockPath; };
  for (let attempt = 0; attempt < 5; attempt++) {
    if (createExclusive(lockPath, payload)) return won(); // throws on EACCES / ENOSPC / ACL — caller surfaces a dialog + clean quit
    // Lock exists — inspect the holder.
    const raw = readRaw(lockPath);
    if (raw === null) continue; // gone since: try to create it
    if (raw === held.get(lockPath)) return null; // we hold it already, whatever the clock has done since
    const holder = readLockHolder(lockPath);
    if (lockHolderIsLive(holder)) return null; // another live owner genuinely holds it
    log('[elifantd] reclaiming stale lock', holder ? `(pid ${holder.pid}${holder.exe ? ', ' + holder.exe : ''})` : '(unreadable)');
    const got = takeOver(lockPath, raw, payload);
    if (got === 'won') return won();
    if (got === 'busy') return null;
  }
  return null;
}

// Written before the machine last started, as far as the clock can tell. Not asked where both sides name the boot: the boot
// id has then answered already (lockHolderIsLive).
function writtenBeforeThisBoot(holder) {
  if (!holder || !holder.startedAt || (holder.bootId && bootId())) return false;
  const ms = Date.parse(holder.startedAt);
  return Number.isFinite(ms) && ms < Date.now() - os.uptime() * 1000 - 10000;
}

// For a holder that could NOT be confirmed (holder.js), and only then: where the platform names no boot, a lock from before
// this one, whose number some live process now has, is a number reused after a restart (Windows reuses them densely), and
// honouring it would stop every later start. The clock alone never takes a lock: a daemon that answers for its folder is
// honoured whatever its lock's date says. `seenRaw` is the lock as it read before the holder was asked; a lock that has
// changed since is left alone. Returns the lock path when this process now holds it, else null.
function reclaimBeforeBoot(lockPath, seenRaw, { port } = {}) {
  const holder = parseHolder(seenRaw);
  if (!writtenBeforeThisBoot(holder)) return null;
  const payload = payloadFor(port);
  if (takeOver(lockPath, seenRaw, payload) !== 'won') return null;
  held.set(lockPath, payload);
  log(`[elifantd] reclaimed the lock of process ${holder.pid}: it was written before the machine last started (${holder.startedAt}) and its holder did not confirm itself`);
  return lockPath;
}

// Is the API port already bound? Catches any other process holding the port so we bail
// BEFORE opening PGlite as a second writer. Tiny TOCTOU window vs the listen; the lock
// file covers the elifantd-vs-elifantd case, this covers elifantd-vs-anything-else.
function portInUse(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    // EADDRINUSE = already bound; EACCES = a Windows WinNAT/Hyper-V excluded range (the
    // port is unusable for us either way). Treat both as "in use" so we never proceed to
    // open the brain and then have the listen fail the bind.
    probe.once('error', (e) => resolve(e.code === 'EADDRINUSE' || e.code === 'EACCES'));
    probe.once('listening', () => probe.close(() => resolve(false)));
    probe.listen(port, host);
  });
}

// SAFE now — we hold the singleton, so we can only ever be deleting the locks
// of a dead writer, never a live one.
function scrubStaleLocks(brainDir) {
  for (const name of ['.s.PGSQL.5432.lock.out', '.s.PGSQL.5432.lock', 'postmaster.pid']) {
    const p = path.join(brainDir, name);
    try { if (fs.existsSync(p)) { fs.unlinkSync(p); log('[elifantd] scrubbed stale lock', name); } } catch {}
  }
}

module.exports = { isAlive, readLockHolder, readRaw, lockHolderIsLive, acquireSingleton, reclaimBeforeBoot, setLockPort, releaseLock, portInUse, scrubStaleLocks };
