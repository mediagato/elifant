'use strict';
// The daemon startup wait (wait.js).
//
// The bug these exist for: the wait was a flat 12 s. Cold start crept 4 s -> 9 s -> 10.1 s -> 14.4 s as the brain grew,
// crossed the line, and a face showed "daemon failed to start" 2.4 seconds BEFORE the daemon logged "brain opened". The
// daemon then served all day. The first test below fails against that fixed-deadline implementation.
//
// The clock and sleep are injected, so a 90-second ceiling is exercised in microseconds and the suite stays instant.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { waitForDaemon, DEFAULTS } = require('../src/wait');

// Virtual clock: sleep() advances time instead of actually waiting.
function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    advance: (ms) => { t += ms; },
    get t() { return t; },
  };
}

test('waits out a slow-but-alive daemon that serves at 14.4s (the flat-timeout regression)', async () => {
  const clk = fakeClock();
  const HEALTHY_AT = 14400; // the real measured cold start that broke the 12s timeout
  const res = await waitForDaemon({
    isHealthy: async () => clk.now() >= HEALTHY_AT,
    isAlive: () => true,
    now: clk.now,
    sleep: clk.sleep,
  });
  assert.equal(res.ok, true, 'a live daemon that serves at 14.4s must be reported UP');
  assert.equal(res.reason, 'healthy');
  assert.ok(res.ms >= HEALTHY_AT, `should have waited past ${HEALTHY_AT}ms, waited ${res.ms}`);
  assert.ok(res.ms < DEFAULTS.startupCeilMs, 'and should not have burned the whole ceiling');
});

test('still succeeds on a fast daemon without waiting the ceiling', async () => {
  const clk = fakeClock();
  const res = await waitForDaemon({
    isHealthy: async () => clk.now() >= 600,
    isAlive: () => true,
    now: clk.now,
    sleep: clk.sleep,
  });
  assert.equal(res.ok, true);
  assert.ok(res.ms <= 1200, `fast start should return promptly, took ${res.ms}ms`);
});

test('fails FAST when the daemon process dies, instead of burning the ceiling', async () => {
  const clk = fakeClock();
  const DIED_AT = 900;
  const res = await waitForDaemon({
    isHealthy: async () => false,
    isAlive: () => clk.now() < DIED_AT,
    now: clk.now,
    sleep: clk.sleep,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'exited', 'a dead process is a genuine failure, not a timeout');
  assert.ok(res.ms < 2000, `should notice the exit promptly, took ${res.ms}ms`);
});

test('a live migration holds the door open well past the startup ceiling', async () => {
  const clk = fakeClock();
  const HEALTHY_AT = DEFAULTS.startupCeilMs * 3; // far beyond the normal ceiling
  let migratingCalls = 0;
  const res = await waitForDaemon({
    isHealthy: async () => clk.now() >= HEALTHY_AT,
    isMigrating: () => clk.now() < HEALTHY_AT,
    isAlive: () => true,
    onMigrating: () => { migratingCalls += 1; },
    now: clk.now,
    sleep: clk.sleep,
  });
  assert.equal(res.ok, true, 'a live Nose upgrade must not be killed by the startup ceiling');
  assert.equal(migratingCalls, 1, 'the face hook fires exactly once, not every poll');
});

test('a migrating daemon is not failed by the liveness check', async () => {
  // isAlive() is deliberately false here: during a migration the marker is the
  // authority. A migrating daemon must be treated as progress.
  const clk = fakeClock();
  const HEALTHY_AT = 30_000;
  const res = await waitForDaemon({
    isHealthy: async () => clk.now() >= HEALTHY_AT,
    isMigrating: () => clk.now() < HEALTHY_AT,
    isAlive: () => false,
    now: clk.now,
    sleep: clk.sleep,
  });
  assert.equal(res.ok, true);
});

test('a live-but-wedged daemon is still bounded by the startup ceiling', async () => {
  const clk = fakeClock();
  const res = await waitForDaemon({
    isHealthy: async () => false,   // never serves
    isAlive: () => true,            // but never dies either
    now: clk.now,
    sleep: clk.sleep,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'ceiling', 'must not hang a face forever');
  assert.ok(res.ms >= DEFAULTS.startupCeilMs);
  assert.ok(res.ms < DEFAULTS.startupCeilMs * 2, 'and must stop near the ceiling, not far past it');
});

test('a throwing onMigrating hook cannot break the wait', async () => {
  const clk = fakeClock();
  const HEALTHY_AT = 20_000;
  const res = await waitForDaemon({
    isHealthy: async () => clk.now() >= HEALTHY_AT,
    isMigrating: () => clk.now() < HEALTHY_AT,
    isAlive: () => true,
    onMigrating: () => { throw new Error('the face is gone'); },
    now: clk.now,
    sleep: clk.sleep,
  });
  assert.equal(res.ok, true);
});
