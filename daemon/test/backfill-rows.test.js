/**
 * The backfill and one bad row (elifant#69): a blank memory is embedded under its filename, a row that fails does not
 * stand in front of the others, and a late vector does not land on a rewritten or deleted row. The embedder is replaced in
 * process; no model, no native runtime.
 */
'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const embed = require('../src/embed');
const { startDaemon, brain } = require('./_inproc');
const { embedOnSave, startBackfill } = require('../src/backfill');

const real = { status: embed.status, embedText: embed.embedText };
const vec = () => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
let d, during = null;
const seen = [];
before(async () => {
  embed.status = () => ({ ok: true, error: null });
  d = await startDaemon();
});
after(async () => { Object.assign(embed, real); await d.close(); });
beforeEach(() => {
  seen.length = 0; during = null;
  embed.embedText = async (text) => {
    seen.push(text);
    if (!String(text).trim()) throw new Error('embedText: empty text');
    if (text.includes('POISON')) throw new Error('simulated: this row cannot be embedded');
    if (during) { const f = during; during = null; await f(); }
    return vec();
  };
});

const waiting = async () => (await brain.getMemoriesNeedingEmbedding(100)).map((r) => r.filename).sort();

test('a blank memory is embedded under its filename and a row that fails does not block the rest', async () => {
  await brain.setMemory('blank.md', ' ', 'test');
  await brain.setMemory('poison.md', 'POISON', 'test');
  await brain.setMemory('later.md', 'the ferry leaves at noon', 'test');
  const got = await startBackfill({ batch: 1, delayMs: 0 });
  assert.deepEqual(await waiting(), ['poison.md']);
  assert.deepEqual(got, { done: 2, failed: 1 });
  assert.ok(seen.includes('blank.md'));
  await brain.deleteMemory('poison.md');
});

test('a row rewritten while it is embedded keeps no vector of the old text (control: an undisturbed save gets one)', async () => {
  await brain.setMemory('calm.md', 'nobody touches this', 'test');
  await embedOnSave('calm.md', 'nobody touches this');
  assert.deepEqual(await waiting(), [], 'CONTROL');
  await brain.setMemory('busy.md', 'old words', 'test');
  during = () => brain.setMemory('busy.md', 'new words', 'test');
  await embedOnSave('busy.md', 'old words');
  assert.deepEqual(await waiting(), ['busy.md']);
  seen.length = 0;
  during = () => brain.setMemory('busy.md', 'newer words', 'test');
  await startBackfill({ delayMs: 0 });
  assert.deepEqual(seen, ['new words', 'newer words'], 'the backfill read it again and embedded what it says now');
  assert.deepEqual(await waiting(), []);
});

test('a broken pipeline still ends the run', async () => {
  for (let i = 0; i < 25; i++) await brain.setMemory(`bad-${i}.md`, `POISON ${i}`, 'test');
  const got = await startBackfill({ batch: 8, delayMs: 0 });
  assert.deepEqual(got, { done: 0, failed: 20 });
});
