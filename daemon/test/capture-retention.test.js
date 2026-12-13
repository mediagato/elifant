/**
 * Capture retention (capture-retention.js) and the daily snapshot it rides on (sched/snapshot.js). Which sources are
 * swept is configuration, and nothing is by default.
 *
 * Run with: node --test test/capture-retention.test.js   (from daemon/)
 */
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('@mediagato/elifant');
const config = require('../src/config');
const { runCaptureRetentionSweep } = require('../src/capture-retention');
const { catchUpSnapshot } = require('../src/sched/snapshot');

const RETENTION = [
  { source: 'tabdump', days: 14 },
  { source: 'extension', days: 90 },
  { source: 'ai-chat', days: 90 },
  { source: 'injected', days: 90 },
];

let dataDir;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-08-11T00:00:00.000Z');

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elifantd-retention-'));
  await brain.init(dataDir);
});

after(async () => {
  config.reset();
  try { await brain.close(); } catch {}
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
});

// addCapture dedupes same (source,type) rows by CONTENT (data), independent of ts — so every planted row needs
// distinguishing data, or a same-source/type pair silently collapses to one row regardless of age.
async function plant(source, type, ageDays, label, from = NOW) {
  await brain.addCapture({ source, type, data: { label, ageDays }, ts: new Date(from - ageDays * DAY_MS).toISOString() });
}
const labels = async () => (await brain.getCaptures({ limit: 100 })).map((c) => c.data.label).sort();

test('sweep reaps only what is stale AND in a swept source — never thoughts, never open asks, never fresh rows', async () => {
  // One planted row per case, exactly as the plan's own unit-test spec lists.
  await plant('tabdump', 'tab', 20, 'old-tabdump');              // 20d > 14d window -> REAPED
  await plant('tabdump', 'tab', 1, 'fresh-tabdump');             // 1d < 14d window -> kept
  await plant('thought', 'shelf', 400, 'old-thought');           // never swept regardless of age -> kept
  await plant('keeper', 'needs-decision', 400, 'old-needs-decision'); // never swept -> kept
  await plant('extension', 'chat', 100, 'old-extension');        // 100d > 90d window -> REAPED

  const before = await brain.getCaptures({ limit: 100 });
  assert.equal(before.length, 5, 'all five planted rows present before the sweep');

  const results = await runCaptureRetentionSweep(brain, { retention: RETENTION, now: NOW });

  // Every configured source gets a logged result, INCLUDING zero-reap entries
  // (ai-chat / injected have no planted rows here) — a zero swallowed by a log
  // gate is how a dead sweep goes unnoticed.
  assert.equal(results.length, RETENTION.length);
  const bySource = Object.fromEntries(results.map((r) => [r.source, r.reaped]));
  assert.equal(bySource.tabdump, 1, 'exactly the one stale tabdump row');
  assert.equal(bySource.extension, 1, 'exactly the one stale extension row');
  assert.equal(bySource['ai-chat'], 0, 'no ai-chat rows planted -> a real, logged zero');
  assert.equal(bySource['injected'], 0, 'no injected rows planted -> a real, logged zero');

  const after = await brain.getCaptures({ limit: 100 });
  const remainingKeys = after.map((c) => `${c.source}/${c.type}`).sort();
  assert.deepEqual(remainingKeys, ['keeper/needs-decision', 'tabdump/tab', 'thought/shelf'].sort(),
    `exactly the fresh-tabdump, thought, and needs-decision rows must survive; got: ${JSON.stringify(remainingKeys)}`);
});

test('the sweep is source-scoped, never a pure-time prune (would silently block recovery of unrelated sources)', async () => {
  // deleteCaptures only advances the merge watermark on a call with `until`
  // and NO source/type — i.e. exactly the shape this sweep must never issue.
  const originalDelete = brain.deleteCaptures;
  const calls = [];
  brain.deleteCaptures = async (opts) => { calls.push(opts); return 0; };
  try {
    await runCaptureRetentionSweep(brain, { retention: RETENTION, now: NOW });
  } finally {
    brain.deleteCaptures = originalDelete;
  }
  assert.equal(calls.length, RETENTION.length);
  for (const call of calls) {
    assert.ok(call.source, `every sweep call must scope by source, got: ${JSON.stringify(call)}`);
    assert.ok(call.until, `every sweep call must still carry a time bound, got: ${JSON.stringify(call)}`);
  }
});


test('the table is empty by default and an empty table deletes nothing', async () => {
  config.reset();
  assert.deepEqual(config.resolveRetention(), []);
  const had = await labels();
  await plant('ai-chat', 'chat', 4000, 'ancient-chat');
  assert.deepEqual(await runCaptureRetentionSweep(brain, { retention: config.resolveRetention(), now: NOW }), []);
  assert.deepEqual(await labels(), [...had, 'ancient-chat'].sort());
});

test('a table that is not { source, days } is refused: no entry can delete by age alone', () => {
  for (const bad of [{}, [{ days: 3 }], [{ source: '', days: 3 }], [{ source: 'x' }], [{ source: 'x', days: 0 }], [{ source: 'x', days: '9' }], [null]]) {
    config.reset();
    config.configure({ retention: bad });
    assert.throws(() => config.resolveRetention(), config.ConfigError, JSON.stringify(bad));
  }
  config.reset();
  config.configure({ retention: [{ source: 'x', days: 9, extra: 1 }] });
  assert.deepEqual(config.resolveRetention(), [{ source: 'x', days: 9 }], 'CONTROL');
});

test('the scheduled snapshot carries the sweep: one configured row reaps its source and no other; opted out, neither happens', async () => {
  config.reset();
  await plant('ai-chat', 'chat', 100, 'old-ai-chat', Date.now());
  await plant('extension', 'chat', 100, 'old-ext-2', Date.now());
  config.configure({ retention: [{ source: 'ai-chat', days: 90 }] });
  const snaps = async () => (await brain.listSnapshots({ trigger: 'schedule', limit: 10 })).length;

  await brain.setState('auto_snapshot_disabled', 'true', 'test');
  await catchUpSnapshot();
  assert.equal(await snaps(), 0, 'opted out: no snapshot');
  assert.ok((await labels()).includes('old-ai-chat'), 'and no sweep without one');

  await brain.setState('auto_snapshot_disabled', 'false', 'test');
  await catchUpSnapshot();
  assert.equal(await snaps(), 1);
  const left = await labels();
  assert.ok(!left.includes('old-ai-chat') && !left.includes('ancient-chat'), 'the configured source is swept');
  assert.ok(left.includes('old-ext-2'), 'CONTROL: another source is not');

  await catchUpSnapshot();
  assert.equal(await snaps(), 1, 'a recent scheduled snapshot is not missed');
});
