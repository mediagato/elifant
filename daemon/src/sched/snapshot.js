'use strict';
const brain = require('@mediagato/elifant');
const config = require('../config');
const { runCaptureRetentionSweep } = require('../capture-retention');

// -- daily auto-snapshot (Elifantic protocol v0.1) ----------------------------
//
// The spec MUSTs a daily auto-snapshot at a quiet local hour (default 4am) unless
// the keyholder opts out. Whoever owns the brain schedules exactly one of these —
// the singleton lock makes owners mutually exclusive, so the brain is never
// double-snapshotted. Opt-out: set state key `auto_snapshot_disabled` = 'true'.

let _dailySnapTimer = null;
let _dailySnapStopped = false;
function _msUntilNextLocalHour(hour) {
  const now = new Date();
  const next = new Date(now);
  next.setHours(hour, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next - now; // always < 24h, well within setTimeout's ~24.8d ceiling
}
async function _takeScheduledSnapshot(label) {
  try {
    let disabled = false;
    try { const s = await brain.getState('auto_snapshot_disabled'); disabled = !!(s && s.value === 'true'); } catch {}
    if (disabled) { console.error('[api] auto-snapshot skipped (opted out)'); return; }
    if (typeof brain.snapshot !== 'function') return;
    const r = await brain.snapshot(label, { trigger: 'schedule' });
    console.error('[api] auto-snapshot', r.snapshot_id, `${r.bytes}b`);
  } catch (e) { console.error('[api] auto-snapshot failed:', e.message); return; }

  // Capture retention sweep, riding the same cadence as the protective
  // snapshot above (so a reap is always preceded by a fresh restore point).
  // A sweep failure is logged and never allowed to look like a snapshot
  // failure — the two are independent operations sharing one trigger.
  try {
    await runCaptureRetentionSweep(brain, { retention: config.resolveRetention(), log: (m) => console.error(m) });
  } catch (e) { console.error('[api] capture-retention sweep failed:', e.message); }
}
async function _missedRecentSnapshot() {
  // True if no 'schedule' snapshot exists or the newest is > 26h old — i.e. the machine
  // was off/asleep at the 4am fire and the protective auto-snapshot silently never ran.
  try {
    if (typeof brain.listSnapshots !== 'function') return false;
    const last = await brain.listSnapshots({ trigger: 'schedule', limit: 1 });
    if (!last || !last.length) return true;
    const ageMs = Date.now() - Date.parse(last[0].exported_at);
    return !(ageMs >= 0 && ageMs < 26 * 3600 * 1000);
  } catch { return false; }
}
function startDailySnapshot({ hour = 4 } = {}) {
  if (_dailySnapTimer) return;
  _dailySnapStopped = false;
  const tick = async () => { await _takeScheduledSnapshot('daily auto-snapshot'); schedule(); };
  function schedule() {
    if (_dailySnapStopped) return;
    _dailySnapTimer = setTimeout(tick, _msUntilNextLocalHour(hour));
    if (_dailySnapTimer.unref) _dailySnapTimer.unref(); // never keep the process alive just for this
  }
  // Catch-up: a desktop-hours user (on 9am, off 6pm) is never awake at 4am, so a single
  // next-4am timer would fire literally never. If a recent scheduled snapshot is missing,
  // take one shortly after boot settles, then arm the 4am cadence. unref'd + stop-guarded.
  const catchup = setTimeout(async () => {
    if (_dailySnapStopped) return;
    if (await _missedRecentSnapshot()) await _takeScheduledSnapshot('catch-up auto-snapshot');
  }, 3 * 60 * 1000);
  if (catchup.unref) catchup.unref();
  schedule();
}
function stopDailySnapshot() {
  _dailySnapStopped = true;
  if (_dailySnapTimer) { clearTimeout(_dailySnapTimer); _dailySnapTimer = null; }
}

// Take a scheduled snapshot now if a recent one was missed. For a host to call when its
// machine resumes — a laptop asleep through 4am never fires the setTimeout, and
// the timer's delay can also be stretched across sleep, so resume is the reliable hook.
async function catchUpSnapshot() {
  try { if (await _missedRecentSnapshot()) await _takeScheduledSnapshot('catch-up auto-snapshot (resume)'); }
  catch (e) { console.error('[api] resume catch-up failed:', e.message); }
}

module.exports = { startDailySnapshot, stopDailySnapshot, catchUpSnapshot };
