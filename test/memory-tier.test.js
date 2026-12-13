/**
 * setMemoryTier — re-file a row under another trust tier and change nothing else (0.27.0).
 *
 * A library that has been filing observed logs as the keyholder's own words needs a way to say so
 * after the fact. A re-save through setMemory would do it, and would also stamp every row as written
 * today. Pinned here:
 *   - only trust_tier moves: content, dates, author, embedding, neighbours and causal history do not;
 *   - the stated-write-tier rules hold: tier-2 and unknown names refused, raising needs `raise`;
 *   - a derived row is refused;
 *   - the Keeper stops shelving rows that are no longer the keyholder's words, and meets a row
 *     raised back into them.
 *
 * Run with: node --test test/memory-tier.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../src/index.js');
const keeper = require('../src/keeper.js');

const DIM = 384;
const T1 = 'tier-1-keyholder-direct';
const T3 = 'tier-3-observed-external';

function nearVec(axis, tilt, eps = 0.15) {
  const v = new Array(DIM).fill(0);
  v[axis] = 1;
  v[tilt] = eps;
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / n);
}
const ROW = 'SELECT filename, content, updated_by, updated_at, layer, version_vector, content_hash, trust_tier, ' +
  'embedding::text AS vec, neighbours_at FROM memories WHERE filename = $1';
async function row(name) { return (await brain._internal.query(ROW, [name])).rows[0]; }

test('setMemoryTier: only the tier moves; the rules for stating a tier hold', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-'));
  await brain.init(dir);
  await brain.setMemory('log-a.md', 'the nightly job copied four files', 'feed', 'instance', nearVec(0, 1));
  await brain.keeperTick({ mind: false }); // so neighbours_at is set and can be seen NOT to change
  const before = await row('log-a.md');
  assert.equal(before.trust_tier, T1, 'control: a plain save is filed as the keyholder\'s own words');
  assert.ok(before.neighbours_at, 'control: the Keeper has read it');

  assert.deepEqual(await brain.setMemoryTier('log-a.md', T3), { filename: 'log-a.md', from: T1, to: T3, changed: true });
  const after = await row('log-a.md');
  assert.equal(after.trust_tier, T3);
  assert.deepEqual({ ...after, trust_tier: null }, { ...before, trust_tier: null },
    'content, author, dates, layer, causal history, hash, embedding and neighbour watermark are untouched');

  assert.deepEqual(await brain.setMemoryTier('log-a.md', T3), { filename: 'log-a.md', from: T3, to: T3, changed: false },
    'saying the same tier again is a no-op');

  await assert.rejects(() => brain.setMemoryTier('log-a.md', T1), /refusing to raise/, 'observed content is never lifted by accident');
  assert.equal((await row('log-a.md')).trust_tier, T3, 'a refused raise changes nothing');
  await assert.rejects(() => brain.setMemoryTier('log-a.md', 'tier-2-synthesized'), /Mind owns it/);
  await assert.rejects(() => brain.setMemoryTier('log-a.md', 'tier-9'), /unknown trust tier/);
  await assert.rejects(() => brain.setMemoryTier('log-a.md'), /tier name is required/);
  await assert.rejects(() => brain.setMemoryTier('no-such.md', T3), /no live memory/);

  const raised = await brain.setMemoryTier('log-a.md', T1, { raise: true });
  assert.deepEqual(raised, { filename: 'log-a.md', from: T3, to: T1, changed: true });
  const back = await row('log-a.md');
  assert.equal(back.neighbours_at, null, 'a row raised into the keyholder\'s words re-enters the Keeper\'s queue');
  assert.equal(back.updated_at, before.updated_at, 'and still keeps its date');
  await brain.close();
});

test('setMemoryTier: re-filed rows leave their shelf; a derived row cannot be re-filed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-'));
  await brain.init(dir);
  await brain.setMemory('garden-tomatoes.md', 'the garden tomatoes are ripening early this year', 'test', 'instance', nearVec(0, 1));
  await brain.setMemory('garden-compost.md', 'turned the garden compost, needs two more weeks', 'test', 'instance', nearVec(0, 2));
  await brain.setMemory('garden-fence.md', 'the garden fence post by the gate is rotting', 'test', 'instance', nearVec(0, 3));
  const r1 = await brain.keeperTick({ mind: false });
  assert.equal(r1.shelvesWritten, 1, 'control: three like memories of the keyholder\'s make one shelf');
  const shelf = (await brain.getCaptures({ source: 'thought' }))[0].data.shelf;

  await assert.rejects(() => brain.setMemoryTier(shelf, T3), /derived row/, 'a shelf\'s tier is the Keeper\'s');

  for (const f of ['garden-tomatoes.md', 'garden-compost.md', 'garden-fence.md']) await brain.setMemoryTier(f, T3);
  const r2 = await brain.keeperTick({ mind: false });
  assert.equal(r2.shelvesArchived, 1, 'the shelf of rows that are no longer the keyholder\'s words is retired');
  assert.ok(r2.prunedEdges >= 3, `their edges are dropped (${r2.prunedEdges})`);
  assert.equal((await brain.keeperStatus()).shelves, 0);
  assert.equal((await brain.keeperStatus()).edges, 0);
  for (const f of ['garden-tomatoes.md', 'garden-compost.md', 'garden-fence.md']) {
    assert.ok((await brain.getMemory(f)).content.length > 0, `${f} itself is still there`);
  }
  assert.equal(keeper.parseMembers((await row(shelf)).content).length, 3, 'the retired shelf still names what it held');
  await brain.close();
});
