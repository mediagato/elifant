'use strict';
const os = require('node:os');
const brain = require('@mediagato/elifant');
const config = require('../config');
const bell = require('../bell');
const { markActivity, keeperIdleFor } = require('../activity');

// -- the Keeper's idle scheduler (the daemon half) ----------------------------
//
// The kernel's keeperTick() does the thinking (neighbour graph, shelves,
// thought captures, and the Mind's pass on its tail — see the kernel's
// src/keeper.js); this decides WHEN.
// Idle-triggered, not cron: the tick runs when the keyholder hasn't written or
// searched for idleMs, and the kernel's per-row queue means a missed night is
// a late night, never a lost one — there is no schedule to replay. Work is
// bounded per tick (the kernel's batch), so a burst of new memories drains
// over a few quiet minutes instead of one long stall. Runs wherever the brain
// owner runs (elifantd in daemon mode), exactly like the daily snapshot.
//
// LIVENESS — the mind's own silence has to ring. A prototype built to notice
// silence did not notice its own: its thought-loop stopped and nobody knew for
// nineteen days, because nothing watched the watcher. On a keyholder's laptop
// that is disqualifying — a mind that quietly
// stops thinking, with the UI still showing a friendly idle state, is worse
// than one that never thought. Three ways this scheduler could die quietly:
//
//   1. every pass throws. keeperTick() fails CLOSED, so the catch below would
//      otherwise be the whole story — one line in a log file nobody opens,
//      forever, with the product looking fine.
//   2. no pass is even schedulable. On a kernel without keeperTick() the pass
//      was a silent early return while the daemon logged 'keeper armed' — arming
//      reported as success when nothing could ever run.
//   3. a healthy EMPTY pass and a pass that never happened looked identical,
//      because the only log fired on a non-empty receipt.
//
// One clock answers all three: ACCUMULATED IDLE OPPORTUNITY with no completed
// pass. Not wall-clock silence — a keyholder who is genuinely busy all week
// legitimately produces no ticks, and ringing for that is the same crying-wolf
// error as ringing for a closed laptop. Opportunity accrues only while this
// daemon is awake AND past the idle gate, one beat at a time (capped at one
// beat, so a suspend cannot bank hours the machine never spent awake), and it
// zeroes the moment a pass completes — which is exactly what makes an empty
// pass visibly different from an absent one (case 3).
//
// The kernel's durable keeper_last_tick is finally READ, not merely written:
// at arm time it answers "when did this mind last actually think" across
// restarts (and is what the ring quotes back), and an advance in it zeroes the
// clock too, so a pass completed by some other brain owner still counts.
//
// The ring goes through the Bell exactly like every other ask — one stable
// key, closed by append — so there is no new UI and no new route.
// When the mind starts thinking again the daemon closes its own ask; an alarm
// that reality has already answered is just a second lie.

let _keeperTimer = null;
let _keeperCatchupTimer = null;
let _keeperRunning = false;

// Liveness state. Reset on every fresh arm, never by keyholder activity:
// opportunity ACCUMULATES, so a mind that is dead across many short quiet
// windows still reaches the threshold instead of being forgiven each time
// someone types.
let _keeperBeatBusy = false;
let _keeperBeatAt = 0;          // wall clock at the top of the previous beat
let _keeperOpportunityMs = 0;   // idle ms in which a pass could have completed and didn't
let _keeperPulseAt = null;      // ms epoch of the newest keeper_last_tick.at we have seen
let _keeperLastFailure = null;  // {message, at} — why the most recent attempt didn't complete
let _keeperRang = false;        // an open 'keeper-silent' ask exists and is ours to close

// Bumped by every start/stopKeeper call. stopKeeper() clears the interval so
// no NEW beat is scheduled, but it cannot reach into a beat that is already
// mid-flight (awaiting a real disk-backed keeperTick()/keeperStatus()/Bell
// call) -- clearInterval only stops future ticks. Under load that in-flight
// beat can finish AFTER a keyholder has disarmed and resolved the Bell, and
// without this counter it would still write its (now stale) verdict: a
// 'keeper-silent' ring landing after the ask was just closed, undoing the
// close it raced. Every write-site below re-checks its own captured
// generation against the live one immediately before the write it guards, so
// a beat that outlives its arm becomes inert instead of stale-but-active.
let _keeperGen = 0;

// One stable Bell key: repeat rings collapse into a single open entry
// (openDecisions keeps the newest row per key) and the shipped resolve route
// closes it without knowing anything about the Keeper.
const KEEPER_SILENT_KEY = 'keeper-silent';

function _humanMs(ms) {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${Math.max(1, s)}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minutes`;
  const h = ms / 3600000;
  return h < 48 ? `${h.toFixed(1)} hours` : `${(h / 24).toFixed(1)} days`;
}

// 'the mind remembers its own unconsciousness' — a first-person record of a
// window this daemon was not present for, with the evidence for why:
//
//   sleep — the daemon process SPANNED the gap (this very timer fired on the
//           far side of it), so the machine suspended under us. A closed lid.
//           No reboot is possible here: a reboot would have killed us.
//   power — a fresh daemon, and the OS booted after the last known pass: the
//           machine was off. (os.uptime() excludes suspend time on Windows, so
//           a long hibernate can read as a boot — both mean 'the machine was
//           not available', the same non-ringing class, so the ambiguity is
//           harmless for this purpose.)
//   crash — a fresh daemon, no reboot: the previous owner stopped while the OS
//           kept running.
//
// A gap NEVER rings on its own, including crash. From the daemon's side a
// crash is byte-identical to the keyholder quitting and relaunching, and
// interrupting someone over their own deliberate quit is the crying-wolf error
// this whole design is built to avoid. If the mind is still not thinking after
// the restart, the silence clock rings within one idle window — and THAT is
// the fact worth an interrupt.
//
// Deliberately distinct from anything a host may infer from how thick its
// captures are: that is a statement about what some watcher saw, not about the
// daemon. On the daemon's own consciousness, daemon.gap is the authoritative
// record.
async function _recordGap(reason, fromMs, toMs) {
  try {
    await brain.addCapture({
      source: 'daemon',
      type: 'gap',
      data: {
        reason,                                  // 'sleep' | 'crash' | 'power'
        entity: reason,                          // what a tally of captures keys on
        from: new Date(fromMs).toISOString(),
        to: new Date(toMs).toISOString(),
        ms: Math.max(0, toMs - fromMs),
      },
      // Two gaps of identical shape are a real repeat, not a re-post. The
      // timestamps above already differ, but leaning on payload drift to defeat
      // a de-dupe built to collapse repeats is a bug waiting for a quiet clock.
      allowDuplicate: true,
    });
    console.error(`[api] daemon gap recorded: ${reason}, ${_humanMs(toMs - fromMs)}`);
  } catch (e) {
    console.error('[api] could not record the daemon gap:', e.message);
  }
}

// Boot-side gap: the durable pulse is the only witness to what happened while
// no daemon was running. If it predates this arm by more than gapAfterMs, the
// mind was unconscious and we say so — classifying by whether the OS itself
// went down inside the window.
async function _recordBootGap(gapAfterMs) {
  let at = null;
  try {
    const st = await brain.keeperStatus();
    at = (st && st.lastTick && st.lastTick.at) ? Date.parse(st.lastTick.at) : null;
  } catch (e) {
    console.error('[api] could not read the keeper pulse at arm:', e.message);
    return;
  }
  if (!Number.isFinite(at)) return;              // never ticked — no gap to remember
  const now = Date.now();
  if (now - at < gapAfterMs) return;             // shorter than this is not an unconsciousness
  const bootMs = now - os.uptime() * 1000;
  await _recordGap(bootMs > at ? 'power' : 'crash', at, now);
}

async function _keeperPass(gen, label) {
  if (_keeperRunning) return;
  if (gen !== _keeperGen) return; // this arm was stopped/replaced before the pass began
  if (typeof brain.keeperTick !== 'function') {
    // Older / mismatched kernel — nothing to schedule. This used to be a bare
    // return, which is how arming got to report success while no pass could
    // ever run. Recorded instead, so the silence clock has a reason to quote.
    _keeperLastFailure = { message: 'this kernel exposes no keeperTick() — no pass is schedulable', at: new Date().toISOString() };
    return;
  }
  _keeperRunning = true;
  try {
    const r = await brain.keeperTick();
    // The arm we started under may have been stopped/replaced while that
    // await was in flight. A stale pass must not touch state a fresh arm (or
    // no arm at all) now owns -- zeroing _keeperOpportunityMs here would wipe
    // out silence the NEW generation has legitimately been accumulating.
    if (gen !== _keeperGen) return;
    // A pass COMPLETED. Empty or not, the mind is alive — that is the whole
    // difference between the three silent deaths and a quiet Tuesday.
    _keeperOpportunityMs = 0;
    _keeperLastFailure = null;
    if (r.processed || r.shelvesWritten || r.shelvesArchived || r.thoughts || r.prunedEdges) {
      console.error(`[api] keeper ${label}:`, JSON.stringify(r));
    }
    await _decayAfterPass(gen, label);
  } catch (e) {
    if (gen !== _keeperGen) return; // stale — see above
    _keeperLastFailure = { message: e.message, at: new Date().toISOString() };
    console.error('[api] keeper tick failed:', e.message);
  } finally {
    _keeperRunning = false;
  }
}

// Forgetting, off unless asked for (config `decay`, --decay): after a completed idle pass, one decay tick, if the
// kernel has it, with its receipt logged. A decay that fails is logged and is not the Keeper's silence: the pass completed.
async function _decayAfterPass(gen, label) {
  if (!config.resolveDecay() || typeof brain.decayTick !== 'function' || gen !== _keeperGen) return;
  try {
    console.error(`[api] decay after ${label}:`, JSON.stringify(await brain.decayTick()));
  } catch (e) {
    console.error('[api] decay tick failed:', e.message);
  }
}

function _silenceReason() {
  if (typeof brain.keeperTick !== 'function') {
    return 'this build does not support background passes yet, so none was ever scheduled';
  }
  if (_keeperLastFailure) return `every scheduled pass has failed — ${_keeperLastFailure.message}`;
  return 'passes were scheduled but none has completed';
}

// Ring the Bell. Describes, never scolds: the last completed pass, how much
// idle time has gone by without one, and why, with the receipts attached to the
// capture so the record survives the sentence.
async function _ringKeeperSilence(gen, silentMs) {
  // Already ringing? Then there is an open Bell entry and a second row tells
  // the keyholder nothing new. The check reads the SAME feed the Bell renders,
  // so a resolve genuinely re-opens the question while the mind is still
  // silent — this is the one place the close-by-append contract is read as well
  // as written.
  try {
    const feed = await bell.needsDecisionFeed();
    if ((feed.open || []).some((c) => c.key === KEEPER_SILENT_KEY)) { _keeperRang = true; return; }
  } catch (e) {
    // Can't read the Bell — ring anyway. A duplicate ask beats silence here.
    console.error('[api] keeper liveness could not read the Bell:', e.message);
  }

  // The feed read above is an await -- real time passes while it runs, and a
  // keyholder can stop/resolve/restart the keeper in that window. Checked
  // immediately before the write it guards (not any earlier): this is the
  // exact race that used to let a beat which started BEFORE a disarm write a
  // 'keeper-silent' ring AFTER the keyholder had just resolved it, because
  // clearInterval only stops the NEXT beat, never the one already running.
  if (gen !== _keeperGen) return;

  const lastIso = _keeperPulseAt ? new Date(_keeperPulseAt).toISOString() : null;
  const reason = _silenceReason();
  try {
    await brain.addCapture({
      source: 'daemon',
      type: bell.NEEDS_DECISION,
      data: {
        key: KEEPER_SILENT_KEY,
        who: config.resolveDisplayName(),
        prompt:
          `${config.resolveDisplayName()} has not completed a background pass in ${_humanMs(silentMs)} of idle time. ` +
          `Last completed pass: ${lastIso || 'none on record'}. Reason: ${reason}. ` +
          'Your memories are intact and searchable — what has stopped is the background pass ' +
          'that links them, writes shelves, and produces thoughts.',
        // receipts, so the ask is checkable rather than just alarming
        last_tick_at: lastIso,
        silent_for_ms: silentMs,
        reason,
        detail: _keeperLastFailure ? _keeperLastFailure.message : null,
        observed_at: new Date().toISOString(),
      },
      // The open-check above is the volume gate; this flag is what lets a
      // RE-ring land after the keyholder resolved the last one while the mind
      // stayed dead. addCapture measures a new write against the newest
      // (daemon, needs-decision) row — the previous ring — and collapses a
      // byte-identical one into it. The receipts below do drift (observed_at
      // always, silent_for_ms and the prompt's elapsed figure eventually), so
      // without this flag the second ring is not lost forever, only SUPPRESSED
      // until the payload happens to change: measured at ~1.3s under a 400ms
      // test threshold, and minutes at the shipped six-hour one. Leaning on
      // text drift to defeat a de-dupe built to collapse repeats is a bug
      // waiting for a quiet clock. Say what we mean instead.
      allowDuplicate: true,
    });
    _keeperRang = true;
    console.error(`[api] keeper silent for ${_humanMs(silentMs)} of idle time — rang the Bell`);
  } catch (e) {
    console.error('[api] keeper liveness could not ring the Bell:', e.message);
  }
}

// The mind is thinking again. Close our own ask the way everything else closes
// one: append a resolution row on the same key.
async function _closeKeeperRing(gen) {
  // Same staleness guard as the ring itself: a beat from a torn-down arm has
  // no business writing to the Bell on behalf of an arm the keyholder no
  // longer owns, even a benign-looking close.
  if (gen !== _keeperGen) return;
  try {
    await brain.addCapture({
      source: 'daemon',
      type: bell.NEEDS_DECISION,
      data: {
        key: KEEPER_SILENT_KEY,
        resolved: true,
        resolution: `${config.resolveDisplayName()} is completing background passes again`,
        resolved_by: 'the daemon',
        who: config.resolveDisplayName(),
        resolved_at: new Date().toISOString(),
      },
      allowDuplicate: true,
    });
    console.error('[api] keeper recovered — closed its own Bell entry');
  } catch (e) {
    console.error('[api] keeper recovered but the Bell entry could not be closed:', e.message);
  }
  _keeperRang = false;
}

async function _keeperLiveness(gen, silentAfterMs) {
  if (gen !== _keeperGen) return; // this arm was stopped/replaced before liveness ran
  // Nothing owed: either a pass just completed (which zeroes the clock) or the
  // keyholder has never been idle long enough for one to be due. Skipping the
  // status read here is deliberate — on a healthy machine this costs nothing.
  if (_keeperOpportunityMs === 0) {
    if (_keeperRang) await _closeKeeperRing(gen);
    return;
  }
  // Take the durable pulse. An advance means SOMETHING completed a pass — this
  // process or another brain owner — so the clock starts over either way.
  try {
    const st = await brain.keeperStatus();
    if (gen !== _keeperGen) return; // stopped/replaced while that read was in flight
    const at = (st && st.lastTick && st.lastTick.at) ? Date.parse(st.lastTick.at) : null;
    if (Number.isFinite(at) && (_keeperPulseAt == null || at > _keeperPulseAt)) {
      const first = _keeperPulseAt == null;
      _keeperPulseAt = at;
      // On the FIRST read we are only learning where the pulse already was —
      // that is a baseline, not a heartbeat, so it must not forgive silence we
      // have actually watched accumulate.
      if (!first) {
        _keeperOpportunityMs = 0;
        if (_keeperRang) await _closeKeeperRing(gen);
        return;
      }
    }
  } catch (e) {
    if (gen !== _keeperGen) return; // stale — see above
    // Reading the pulse is itself part of the mind's liveness; a failed read
    // leaves the clock running rather than silently forgiving the silence.
    _keeperLastFailure = { message: `keeperStatus failed: ${e.message}`, at: new Date().toISOString() };
  }
  if (_keeperOpportunityMs < silentAfterMs) return;
  await _ringKeeperSilence(gen, _keeperOpportunityMs);
}

async function _keeperBeat(gen, idleMs, checkMs, silentAfterMs, gapAfterMs) {
  if (_keeperBeatBusy) return;   // a slow beat skips the next one rather than stacking
  // clearInterval (stopKeeper) guarantees no NEW beat is scheduled once an arm
  // is torn down, but this closure could already be queued to run the instant
  // it was cleared. Cheap to check on entry even though the awaits below are
  // where a beat that WAS live at entry can go stale mid-flight -- each of
  // those re-checks its own gen immediately before it acts.
  if (gen !== _keeperGen) return;
  // The busy flag is this beat's own completion promise. stopKeeper() hands it
  // back so a caller can wait out a write this beat has ALREADY started: the
  // generation checks stop a stale beat from starting a write, but a ring that
  // passed its check just before the disarm is committed to landing, and it has
  // to land before the keyholder's resolve, not after it.
  let settle;
  _keeperBeatBusy = new Promise((resolve) => { settle = resolve; });
  try {
    const now = Date.now();
    const since = _keeperBeatAt ? now - _keeperBeatAt : checkMs;
    _keeperBeatAt = now;

    // A beat that arrives far later than it was scheduled means our own process
    // stopped running: the machine suspended under us. We are demonstrably
    // continuous across it (this callback fired), so the reason is 'sleep' by
    // construction — no os.uptime() guesswork needed.
    if (since >= gapAfterMs) await _recordGap('sleep', now - since, now);
    if (gen !== _keeperGen) return; // stopped/replaced while the gap record was in flight

    const idle = keeperIdleFor() >= idleMs;
    // Idle OPPORTUNITY, not wall clock, and capped at a single beat so the
    // suspend above contributes one beat rather than the eight hours it spanned.
    if (idle) _keeperOpportunityMs += Math.min(since, checkMs);
    if (idle) await _keeperPass(gen, 'idle tick');

    await _keeperLiveness(gen, silentAfterMs);
  } catch (e) {
    console.error('[api] keeper beat failed:', e.message);
  } finally {
    _keeperBeatBusy = false;
    settle();
  }
}

// silentAfterMs is measured in ACCUMULATED IDLE TIME, not wall clock: six hours
// of a quiet machine with nothing to show for it. A keyholder heads-down in
// their editor all week never reaches it, which is the point.
function startKeeper({
  idleMs = 10 * 60 * 1000,
  checkMs = 60 * 1000,
  silentAfterMs = 6 * 60 * 60 * 1000,
  gapAfterMs = 30 * 60 * 1000,   // shorter than this is not worth a record
} = {}) {
  if (_keeperTimer) return { armed: true, capable: typeof brain.keeperTick === 'function', already: true };
  // A fresh generation for a fresh arm. Every beat this interval schedules
  // captures this value via closure; stopKeeper() bumps _keeperGen again on
  // the way out, which is what lets a beat that outlives its arm notice.
  _keeperGen += 1;
  const gen = _keeperGen;
  _keeperBeatAt = 0;
  _keeperOpportunityMs = 0;
  _keeperPulseAt = null;
  _keeperLastFailure = null;
  _keeperRang = false;
  // Arming starts the idle clock fresh. Without this, idle time accrued
  // between module load (or a prior stopKeeper) and this call counts toward
  // idleMs on the very first beat, which can fire a pass before any real
  // inactivity has been observed under this arm.
  markActivity();

  const capable = typeof brain.keeperTick === 'function';
  if (!capable) {
    // Arming is not success. Say so here AND leave the clock running: the ring
    // is what actually reaches the keyholder.
    _keeperLastFailure = { message: 'this kernel exposes no keeperTick() — no pass is schedulable', at: new Date().toISOString() };
    console.error('[api] keeper armed but this kernel exposes no keeperTick() — no pass can run');
  }

  _keeperTimer = setInterval(() => { _keeperBeat(gen, idleMs, checkMs, silentAfterMs, gapAfterMs); }, checkMs);
  if (_keeperTimer.unref) _keeperTimer.unref(); // never keep the process alive just for this
  // What happened while nobody was running? Answered from the durable pulse.
  _recordBootGap(gapAfterMs).catch((e) => console.error('[api] boot gap check failed:', e.message));
  // Boot catch-up, same shape as the snapshot's: a daemon that just started on
  // a quiet machine shouldn't wait the full idle window to meet the backlog.
  // Tracked in _keeperCatchupTimer (and gen-guarded) so stopKeeper can cancel
  // it outright instead of leaving it to fire, unref'd but alive, up to three
  // minutes into whatever arm (or none) comes after this one.
  _keeperCatchupTimer = setTimeout(() => {
    if (gen === _keeperGen && keeperIdleFor() >= 3 * 60 * 1000) _keeperPass(gen, 'boot catch-up');
  }, 3 * 60 * 1000);
  if (_keeperCatchupTimer.unref) _keeperCatchupTimer.unref();
  return { armed: true, capable };
}

function stopKeeper() {
  // Bumped unconditionally, even if nothing is currently armed: a beat from a
  // PRIOR arm can still be mid-flight (awaiting a real keeperTick/keeperStatus/
  // Bell call) when this runs, since clearInterval only cancels the NEXT tick,
  // never the one already running. Bumping the generation is what lets that
  // beat notice, on its own, that it no longer owns anything to write to.
  _keeperGen += 1;
  if (_keeperTimer) { clearInterval(_keeperTimer); _keeperTimer = null; }
  if (_keeperCatchupTimer) { clearTimeout(_keeperCatchupTimer); _keeperCatchupTimer = null; }
  // The generation stops a stale beat from STARTING a write, not one it has
  // already started. Resolves once any beat in flight has finished, so a caller
  // that awaits this reads a settled Bell. Callers that don't care can ignore it.
  return _keeperBeatBusy || Promise.resolve();
}

module.exports = { startKeeper, stopKeeper };
