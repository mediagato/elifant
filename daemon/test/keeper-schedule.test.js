/**
 * The Keeper's idle scheduler (sched/keeper.js).
 *
 * In-process against the real kernel on a temp brain, with synthetic vectors so no embedder is involved. Proves the
 * daemon half of the loop the kernel tests can't: activity holds the Keeper off, idleness lets it think, and the
 * thought lands in the capture feed.
 *
 * Run with: node --test test/keeper-schedule.test.js   (from daemon/)
 */
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { startDaemon, brain, config } = require('./_inproc');
const { tmp, freePort, boot, waitServe, waitExit, tail } = require('./_helpers');
const { startKeeper, stopKeeper } = require('../src/sched/keeper');
const { keeperIdleFor } = require('../src/activity');

let d;

const DIM = 384;
function normalize(v) {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}
function nearVec(axis, tilt) {
  const v = new Array(DIM).fill(0);
  v[axis] = 1.0;
  v[tilt] = 0.15;
  return normalize(v);
}

async function until(fn, ms = 15000, step = 100) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

before(async () => { d = await startDaemon({ displayName: 'Testname' }); });

after(async () => {
  await stopKeeper();
  await d.close();
});

test('activity holds the Keeper off; idleness lets it think; the capture feed fills', async () => {
  // Three like memories, vectors supplied directly — the queue is full.
  await brain.setMemory('a-garden.md', 'garden beds need weeding', 'test', 'instance', nearVec(0, 1));
  await brain.setMemory('b-garden.md', 'garden compost is ready', 'test', 'instance', nearVec(0, 2));
  await brain.setMemory('c-garden.md', 'garden gate squeaks', 'test', 'instance', nearVec(0, 3));
  assert.equal((await brain.keeperStatus()).queue, 3);

  startKeeper({ idleMs: 800, checkMs: 100 });

  // Keep "using the product": a keyholder action (state write) every 200ms
  // marks activity, so the idle window never opens and the Keeper must stay
  // out of the way.
  const base = apiBase();
  for (let i = 0; i < 5; i++) {
    await fetch(`${base}/state/keeper-test`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: `v${i}` }),
    });
    assert.ok(keeperIdleFor() < 800, 'a keyholder write resets the idle clock');
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal((await brain.keeperStatus()).queue, 3, 'while the keyholder is active, the Keeper does not think');

  // Ambient PERCEPTION is not action: a feeder heartbeating POST /capture
  // (live example: a tab watcher every ~70s) must NOT hold the Keeper off,
  // or a machine that is merely observed never gets to think.
  const idleBefore = keeperIdleFor();
  await fetch(`${base}/capture`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'test-feeder', type: 'heartbeat', data: { n: 1 } }),
  });
  assert.ok(keeperIdleFor() >= idleBefore, 'a capture POST must not reset the idle clock');

  // Go quiet. Within the idle window + a check interval the tick fires,
  // drains the queue, shelves the cluster, and says so where the ticker looks.
  const thought = await until(async () => {
    const s = await brain.keeperStatus();
    return s.queue === 0 && s.shelves === 1;
  });
  assert.ok(thought, 'idle tick drained the queue and shelved the cluster');

  const feed = await brain.getCaptures({ source: 'thought' });
  assert.ok(feed.length >= 1, 'the thought landed in the capture feed');
  assert.ok(typeof feed[0].data.thought === 'string' && feed[0].data.thought.length > 0);

  const status = await brain.keeperStatus();
  assert.ok(status.lastTick && status.lastTick.processed === 3, 'liveness receipt recorded durably');
});

test('stopKeeper disarms cleanly and startKeeper is idempotent', async () => {
  stopKeeper();
  startKeeper({ idleMs: 60000, checkMs: 60000 });
  startKeeper({ idleMs: 1, checkMs: 1 }); // second arm is a no-op — the first config stands
  stopKeeper();
  // Nothing to assert beyond "no throw, no timer leak" — the unref'd timers
  // cannot keep the test process alive, which the runner itself verifies.
});

// ── liveness: kill the Keeper, the daemon notices and says so ──
//
// The acceptance criterion is behavioural, so every assertion below goes
// through the surface a keyholder actually sees: GET /api/needs-decision, the
// Bell's feed, and POST /api/needs-decision/resolve, the route that closes an
// ask. Nothing here asserts on a timestamp field.

const SILENT_KEY = 'keeper-silent';
const REAL_TICK = brain.keeperTick;

function apiBase() { return `http://127.0.0.1:${d.port}`; }

async function bellAsk(key) {
  const r = await fetch(`${apiBase()}/api/needs-decision`);
  const feed = await r.json();
  return (feed.open || []).find((c) => c.key === key) || null;
}

async function bellResolve(key) {
  const r = await fetch(`${apiBase()}/api/needs-decision/resolve`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, resolution: 'noted' }),
  });
  return r.json();
}

async function gapRows() {
  return brain.getCaptures({ source: 'daemon', type: 'gap', limit: 50 });
}

// stopKeeper clears the interval but a beat already in flight still finishes —
// it passed its own is-this-already-open check before we disarmed, so its write
// can land a moment later. stopKeeper() returns that beat's completion, so
// awaiting it means the Bell being read is a settled one. (This used to be a
// fixed 200ms sleep, which a loaded runner outlasted -- see the next test.)
async function disarm() {
  await stopKeeper();
}

// The flake this replaced: with the
// 200ms sleep, a ring write that took longer than that landed after the test's
// resolve and re-opened the ask. That one stale ring failed the 'can never tick'
// test and then the positive controls of the two tests after it.
test('awaiting stopKeeper() waits out a ring already being written, so a resolve is never undone', async () => {
  await disarm();
  await bellResolve(SILENT_KEY);
  assert.equal(await bellAsk(SILENT_KEY), null, 'positive control: the Bell starts quiet');

  // A slow disk: every ring write takes 600ms, the way a pglite insert can on a busy runner.
  const realAdd = brain.addCapture;
  let ringWrites = 0;
  brain.addCapture = async (cap) => {
    if (cap && cap.source === 'daemon' && cap.data && cap.data.key === SILENT_KEY && !cap.data.resolved) {
      ringWrites += 1;
      await new Promise((r) => setTimeout(r, 600));
    }
    return realAdd.call(brain, cap);
  };
  delete brain.keeperTick;
  try {
    // Control: disarm WITHOUT waiting, resolve, and the in-flight ring lands afterwards.
    startKeeper({ idleMs: 10, checkMs: 50, silentAfterMs: 200 });
    assert.ok(await until(async () => ringWrites > 0), 'a ring write is in flight');
    stopKeeper();
    await bellResolve(SILENT_KEY);
    assert.ok(await until(async () => !!(await bellAsk(SILENT_KEY)), 3000),
      'control: without waiting, the late ring re-opens the ask the resolve just closed');

    await disarm();
    await bellResolve(SILENT_KEY);
    ringWrites = 0;
    startKeeper({ idleMs: 10, checkMs: 50, silentAfterMs: 200 });
    assert.ok(await until(async () => ringWrites > 0), 'a second ring write is in flight');
    await stopKeeper();
    await bellResolve(SILENT_KEY);
    await new Promise((r) => setTimeout(r, 900)); // longer than the slow write
    assert.equal(await bellAsk(SILENT_KEY), null, 'awaited: the ring landed first, so the resolve stands');
  } finally {
    brain.addCapture = realAdd;
    brain.keeperTick = REAL_TICK;
    await disarm();
    await bellResolve(SILENT_KEY);
  }
});

test('a Keeper that can never tick rings the Bell — and rings again if you close it while it is still dead', async () => {
  stopKeeper();
  assert.equal(await bellAsk(SILENT_KEY), null, 'positive control: the Bell is quiet before the Keeper dies');

  // Death #2: an older/mismatched kernel where no pass is schedulable at all.
  // This used to be a bare early return in _keeperPass while the daemon logged
  // 'keeper armed' — arming reported as success over a mind that could never
  // think. Arming must now admit it.
  delete brain.keeperTick;
  const armed = startKeeper({ idleMs: 10, checkMs: 50, silentAfterMs: 400 });
  assert.equal(armed.capable, false, 'arming reports that no pass is schedulable rather than claiming success');

  assert.ok(await until(async () => !!(await bellAsk(SILENT_KEY))),
    'the product noticed the Keeper is not running and said so');

  const ask = await bellAsk(SILENT_KEY);
  // who and the prompt use the configured display name, never a raw identifier like "the keeper".
  assert.equal(ask.who, 'Testname');
  // Describes, never scolds: last successful tick, elapsed silence, reason.
  assert.match(ask.prompt, /^Testname has not completed a background pass in /);
  assert.match(ask.prompt, /Last completed pass: /);
  assert.match(ask.prompt, /does not support background passes yet/);

  // The de-dupe trap: addCapture collapses a byte-identical consecutive payload
  // per (source, type), so a ring closed by the keyholder while the mind is
  // STILL dead must be able to come back. If it can't, resolving once silences
  // the alarm forever — which is the exact bug the liveness clock exists to kill.
  // Disarmed across the resolve so the assertion reads a settled Bell rather
  // than racing the next beat, which re-rings within ~50ms at this cadence.
  await disarm();
  await bellResolve(SILENT_KEY);
  assert.equal(await bellAsk(SILENT_KEY), null, 'the shipped resolve route closes it');

  startKeeper({ idleMs: 10, checkMs: 50, silentAfterMs: 400 });
  assert.ok(await until(async () => !!(await bellAsk(SILENT_KEY))),
    'still dead, so it still says so — closing it once must not silence it for good');

  await disarm();
  await bellResolve(SILENT_KEY);   // leave the Bell clean for the next test
  assert.equal(await bellAsk(SILENT_KEY), null);
  brain.keeperTick = REAL_TICK;
});

test('a Keeper that fails every pass rings — and closes its own ask when it recovers', async () => {
  await disarm();
  assert.equal(await bellAsk(SILENT_KEY), null, 'positive control: the Bell is quiet before the Keeper starts failing');

  // Death #1, the one a fail-closed tick hands back: the tick throws,
  // the catch writes a line to a log file nobody opens, and the UI keeps
  // showing a friendly idle state. Forever.
  brain.keeperTick = async () => { throw new Error('pglite: relation "memory_edges" does not exist'); };
  startKeeper({ idleMs: 10, checkMs: 50, silentAfterMs: 400 });

  assert.ok(await until(async () => !!(await bellAsk(SILENT_KEY))),
    'a pass that fails closed on every attempt is not allowed to be silent');
  const ask = await bellAsk(SILENT_KEY);
  assert.match(ask.prompt, /every scheduled pass has failed/);
  assert.match(ask.prompt, /relation "memory_edges" does not exist/, 'the reason travels with the ring');

  // The mind starts thinking again. An alarm reality has already answered is
  // just a second lie, so the daemon closes its own ask the way everything
  // else closes one — by appending a resolution on the same key.
  brain.keeperTick = REAL_TICK;
  assert.ok(await until(async () => (await bellAsk(SILENT_KEY)) === null),
    'recovery closes the ring without the keyholder having to');

  await disarm();
});

test('the mind remembers its own unconsciousness — daemon.gap, with a reason, and no false alarm', async () => {
  await disarm();
  assert.deepEqual(await gapRows(), [], 'positive control: nothing on record before the machine goes under');

  // A pass that SUCCEEDS and does nothing. This is death #3's control: an empty
  // pass and an absent pass used to look identical because the only log fired
  // on a non-empty receipt. Now an empty pass still zeroes the silence clock,
  // so the Bell must stay quiet through everything below.
  brain.keeperTick = async () => ({ at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), processed: 0 });

  // Let the durable pulse go stale by more than gapAfterMs. A test cannot wait
  // out the real 30-minute floor, so the floor is a tunable and this is the
  // fast-forward.
  await new Promise((r) => setTimeout(r, 500));
  startKeeper({ idleMs: 10, checkMs: 50, silentAfterMs: 400, gapAfterMs: 250 });

  // Boot side: the durable pulse predates this arm and no daemon was present
  // for the window. Whether that reads as 'crash' or 'power' depends on
  // os.uptime() — a machine that booted inside the window blames the power.
  // Both are the non-ringing class, which is the assertion that matters.
  assert.ok(await until(async () => (await gapRows()).length > 0),
    'a stale pulse at arm time is a window nobody was conscious for');
  const boot = (await gapRows())[0];
  assert.ok(boot.data.reason === 'crash' || boot.data.reason === 'power', `boot gap reason was '${boot.data.reason}'`);
  assert.ok(boot.data.from && boot.data.to && boot.data.ms > 0, 'the record carries the window it covers');

  // Runtime side. Suspension, from the daemon's point of view, is exactly this:
  // the process stops running while the wall clock keeps going. Blocking the
  // event loop reproduces it faithfully — and because this very timer fires on
  // the far side, the daemon knows it survived, which is what makes it 'sleep'
  // rather than a reboot.
  await new Promise((r) => setTimeout(r, 150));
  const t0 = Date.now();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  const blocked = Date.now() - t0;
  assert.ok(blocked >= 450, `control: the event loop really was blocked (${blocked}ms)`);

  // On a loaded runner an ordinary beat can land more than gapAfterMs (250ms here)
  // late and record a short 'sleep' of its own -- one did: a
  // 255ms gap, which the old find-the-first-sleep assertion then measured. The gap
  // under test is the one that spans the block, so wait for that one.
  const spans = (r) => r.data.reason === 'sleep' && r.data.ms >= 400;
  assert.ok(await until(async () => (await gapRows()).some(spans)),
    'a process that came back from a wall-clock jump records that it was out, for as long as it was out');

  // And none of it rang. A closed laptop with passes completing is not an
  // emergency, and the opportunity clock is capped at one beat so the half
  // second the machine spent under cannot be banked as silence it never spent
  // awake.
  assert.equal(await bellAsk(SILENT_KEY), null, 'sleep is recorded, not escalated');

  stopKeeper();
  brain.keeperTick = REAL_TICK;
});

// ── decay: off unless asked for ─────────────────────────────────────────────

test('decay: an idle pass leaves no decay tick by default (control: with decay on it does)', async () => {
  await stopKeeper();
  const passes = async () => ((await brain.keeperStatus()).lastTick || {}).at;
  const idlePass = async () => {
    const real = brain.keeperTick;
    let done = 0;
    brain.keeperTick = async (...a) => { const r = await real.apply(brain, a); done += 1; return r; };
    try {
      startKeeper({ idleMs: 10, checkMs: 50, silentAfterMs: 60000 });
      assert.ok(await until(async () => done >= 2), 'idle passes completed');
      await stopKeeper();
    } finally { brain.keeperTick = real; }
    assert.ok(await passes());
  };
  assert.equal((await brain.decayStatus()).lastTick, null, 'control: nothing has ticked');
  await idlePass();
  assert.equal((await brain.decayStatus()).lastTick, null, 'off: no tick after an idle pass');
  config.configure({ decay: true });
  try {
    await idlePass();
    assert.ok((await brain.decayStatus()).lastTick, 'on: the pass was followed by a decay tick');
  } finally { config.configure({ decay: false }); }
});
