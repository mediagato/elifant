/**
 * Review of !19, item 2: a memory with no vector is not found by a query while the embedder is up, so whatever leaves one
 * behind starts the backfill. The embedder is replaced in process; no model, no native runtime.
 */
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const embed = require('../src/embed');
const { startDaemon, brain } = require('./_inproc');
const { embedOnSave } = require('../src/backfill');

const real = { status: embed.status, embedText: embed.embedText, waiting: embed.waiting, disable: embed.disable };
let d, up = false, failNext = 0, held = 0;
const vec = () => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));   // the dim of a fresh kernel brain
before(async () => {
  embed.status = () => ({ ok: up, error: null });
  embed.waiting = () => held;
  embed.embedText = async () => { if (failNext > 0) { failNext--; throw new Error('simulated embed failure'); } return vec(); };
  d = await startDaemon();
});
after(async () => { Object.assign(embed, real); await d.close(); });

const waitingRows = () => brain.countMemoriesNeedingEmbedding();
async function drained() {
  for (let i = 0; i < 100; i++) { if (await waitingRows() === 0) return true; await new Promise((r) => setTimeout(r, 100)); }
  return false;
}

test('a failed embed-on-save and one skipped past the queue cap are both picked up without a restart', async () => {
  up = false;
  await brain.setMemory('heron.md', 'the heron stands in the reservoir', 'test');
  assert.equal(await waitingRows(), 1, 'CONTROL: nothing embeds it while the embedder is not up');
  up = true; failNext = 1;
  await embedOnSave('heron.md', 'the heron stands in the reservoir');
  assert.ok(await drained(), 'the failed save was not picked up');
  await brain.setMemory('kiln.md', 'the kiln fires stoneware', 'test');
  held = embed.MAX_WAITING;
  await embedOnSave('kiln.md', 'the kiln fires stoneware');
  held = 0;
  assert.ok(await drained(), 'the skipped save was not picked up');
});

test('an import starts the backfill', async () => {
  up = false;
  await brain.setMemory('otter.md', 'the otter sleeps on the bank', 'test');
  const soul = await brain.exportBrain();
  await brain.deleteMemory('otter.md');
  assert.equal(await waitingRows(), 0, 'CONTROL: nothing is waiting before the import');
  up = true;
  const res = await d.request('/import?allow_replay=1&conflict=overwrite', { method: 'POST', headers: { 'content-type': 'application/x-tar', 'x-elifant': '1' }, body: soul.payload });
  assert.equal(res.status, 200, res.text);
  assert.ok(await drained(), 'the imported memory was not picked up');
});

test('POST /efp/rollback checks which embedder the brain records afterwards', async () => {
  const said = [];
  embed.disable = (why) => said.push(why);
  up = true;
  const snap = await d.json('/efp/snapshot', 'POST', { reason: 'round 4' });
  assert.equal(snap.status, 200, snap.text);
  assert.equal(said.length, 0, 'CONTROL: nothing switched it off before the rollback');
  const res = await d.json('/efp/rollback', 'POST', { snapshot_id: snap.json.snapshot_id });
  assert.equal(res.status, 200, res.text);
  assert.equal(said.length, 1, 'a brain labelled MiniLM/384 is not this embedder');
  assert.match(said[0], /MiniLM.*384/);
});
