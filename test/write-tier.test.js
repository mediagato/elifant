/**
 * K3 (elifantic/elifant#36): a write can say whose words it carries.
 *
 * Until now `setMemory` took no tier, so everything written through the API was stored as the keyholder's own
 * words (tier-1), whoever wrote it, and an AI client's memory was promoted as if the keyholder had typed it.
 * `setMemory` and `setState` now take `{ trustTier, raise }` as their last argument, and `addCapture` a `trustTier`.
 * Omitted, behaviour is exactly what it was.
 *
 * Run with: node --require ./test/_enable-internals.js --test test/write-tier.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../src/index.js');

const T1 = 'tier-1-keyholder-direct';
const T2 = 'tier-2-synthesized';
const T3 = 'tier-3-observed-external';
const T4 = 'tier-4-raw-exhaust';
const DIM = 384;
const DAY = 86400000;

async function fresh() { await brain.init(fs.mkdtempSync(path.join(os.tmpdir(), 'brain-k3-'))); }
const memTier = async (f) => ((await brain._internal.query('SELECT trust_tier FROM memories WHERE filename = $1', [f])).rows[0] || {}).trust_tier;
const stateTier = async (k) => ((await brain._internal.query('SELECT trust_tier FROM state WHERE key = $1', [k])).rows[0] || {}).trust_tier;

function normalize(v) { const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)); return n === 0 ? v : v.map((x) => x / n); }
function nearVec(axis, tilt) { const v = new Array(DIM).fill(0); v[axis] = 1; v[tilt] = 0.15; return normalize(v); }

test('TRUST_TIERS is the four names, most trusted first, and cannot be edited', () => {
  assert.deepEqual([...brain.TRUST_TIERS], [T1, T2, T3, T4]);
  assert.ok(Object.isFrozen(brain.TRUST_TIERS));
});

test('a write with a lower tier is stored with it; with no tier it is tier-1 (control)', async () => {
  await fresh();
  try {
    await brain.setMemory('observed.md', 'an AI client wrote this', 'client', 'instance', null, { trustTier: T3 });
    await brain.setMemory('mine.md', 'I wrote this', 'me');
    assert.equal(await memTier('observed.md'), T3);
    assert.equal(await memTier('mine.md'), T1, 'CONTROL: the same call with no tier is today\'s tier-1');
    // the embedding branch of setMemory states it too
    await brain.setMemory('with-vec.md', 'embedded and observed', 'client', 'instance', nearVec(1, 2), { trustTier: T4 });
    assert.equal(await memTier('with-vec.md'), T4);
    assert.equal(await memTier('mine.md'), T1);
  } finally { await brain.close(); }
});

test('a memory written with a lower tier is not a promotion candidate (control: the same memories with no tier are)', async () => {
  async function corpus(options) {
    await fresh();
    const T = Date.now();
    for (let i = 0; i < 5; i++) {
      const fn = `garden-${i}.md`;
      await brain.setMemory(fn, `garden note ${i} about the garden beds and compost`, 'test', 'instance', nearVec(0, i + 1), options);
      await brain._internal.query('UPDATE memories SET updated_at = $1 WHERE filename = $2', [new Date(T - (4 - i) * 2.25 * DAY).toISOString(), fn]);
    }
    const r = await brain.keeperTick({ mind: { now: new Date(T).toISOString() } });
    await brain.close();
    return r.mind;
  }
  const observed = await corpus({ trustTier: T3 });
  assert.equal(observed.upserted, 0, 'observed content never becomes a pattern');
  assert.equal(observed.promoted, 0);
  const own = await corpus(undefined);
  assert.equal(own.upserted, 1, 'CONTROL: the same five memories written as the keyholder\'s own words form one pattern');
  assert.equal(own.promoted, 1);
});

test('a later write with no tier keeps the lower one; a lower one lowers further; the same tier is fine', async () => {
  await fresh();
  try {
    await brain.setMemory('a.md', 'v1', 'client', 'instance', null, { trustTier: T3 });
    await brain.setMemory('a.md', 'v2: rewritten, states nothing', 'client');
    assert.equal(await memTier('a.md'), T3, 'an update that states none keeps what the row has');
    await brain.setMemory('a.md', 'v3', 'client', 'instance', null, { trustTier: T4 });
    assert.equal(await memTier('a.md'), T4, 'lower again: lowered');
    await brain.setMemory('a.md', 'v4', 'client', 'instance', null, { trustTier: T4 });
    assert.equal(await memTier('a.md'), T4, 'the same tier: unchanged');
    // a tier-1 row written by the keyholder is lowered by a write that says it is observed
    await brain.setMemory('mine.md', 'mine', 'me');
    await brain.setMemory('mine.md', 'overwritten by a client', 'client', 'instance', null, { trustTier: T3 });
    assert.equal(await memTier('mine.md'), T3);
    // and a tombstoned row keeps its tier on resurrection when none is stated
    await brain.deleteMemory('a.md');
    await brain.setMemory('a.md', 'back', 'client');
    assert.equal(await memTier('a.md'), T4);
  } finally { await brain.close(); }
});

test('raising needs raise:true: without it the write throws and the row is untouched; with it the row is raised', async () => {
  await fresh();
  try {
    await brain.setMemory('a.md', 'observed v1', 'client', 'instance', null, { trustTier: T3 });
    await assert.rejects(brain.setMemory('a.md', 'observed v2', 'client', 'instance', null, { trustTier: T1 }), /raise/);
    assert.equal(await memTier('a.md'), T3, 'still observed');
    assert.equal((await brain.getMemory('a.md')).content, 'observed v1', 'and the content was not written either');
    await brain.setMemory('a.md', 'vouched', 'me', 'instance', null, { trustTier: T1, raise: true });
    assert.equal(await memTier('a.md'), T1, 'CONTROL: the same write with raise:true raises it');
    assert.equal((await brain.getMemory('a.md')).content, 'vouched');
  } finally { await brain.close(); }
});

test('an unknown tier name throws, and so does tier-2 (the Mind owns it); nothing is written', async () => {
  await fresh();
  try {
    for (const bad of ['tier-9-made-up', 'observed', '', 3, {}, T2]) {
      await assert.rejects(brain.setMemory('x.md', 'x', 'client', 'instance', null, { trustTier: bad }), /trust tier/, JSON.stringify(bad));
      await assert.rejects(brain.setState('x', 'x', 'client', { trustTier: bad }), /trust tier/, 'state ' + JSON.stringify(bad));
    }
    assert.equal(await brain.getMemory('x.md'), null, 'no row appeared');
    assert.equal(await brain.getState('x'), null);
    await assert.rejects(brain.setMemory('x.md', 'x', 'client', 'instance', null, { trustTier: T2 }), /Mind owns it/);
    await brain.setMemory('x.md', 'x', 'client', 'instance', null, { trustTier: T3 });
    assert.equal(await memTier('x.md'), T3, 'CONTROL: a valid name is accepted');
  } finally { await brain.close(); }
});

test('setState states a tier the same way', async () => {
  await fresh();
  try {
    await brain.setState('k', 'v1', 'client', { trustTier: T3 });
    assert.equal(await stateTier('k'), T3);
    await brain.setState('own', 'v', 'me');
    assert.equal(await stateTier('own'), T1, 'CONTROL: no tier is tier-1');
    await brain.setState('k', 'v2', 'client');
    assert.equal(await stateTier('k'), T3, 'an update that states none keeps it');
    await assert.rejects(brain.setState('k', 'v3', 'client', { trustTier: T1 }), /raise/);
    assert.equal((await brain.getState('k')).value, 'v2', 'the refused raise wrote nothing');
    await brain.setState('k', 'v4', 'me', { trustTier: T1, raise: true });
    assert.equal(await stateTier('k'), T1);
    await brain.setState('own', 'v2', 'client', { trustTier: T4 });
    assert.equal(await stateTier('own'), T4, 'lowered');
  } finally { await brain.close(); }
});

test('addCapture states a tier in the capture\'s data; none given leaves the data as it was', async () => {
  await fresh();
  try {
    await brain.addCapture({ source: 'feed', type: 'visit', data: { url: 'https://example.test/a' }, trustTier: T3 });
    await brain.addCapture({ source: 'feed', type: 'visit2', data: { url: 'https://example.test/b' } });
    await brain.addCapture({ source: 'feed', type: 'bare', trustTier: T4 });
    const rows = await brain.getCaptures({ source: 'feed' });
    const by = Object.fromEntries(rows.map((r) => [r.type, r.data]));
    assert.deepEqual(by.visit, { url: 'https://example.test/a', trust_tier: T3 });
    assert.deepEqual(by.visit2, { url: 'https://example.test/b' }, 'CONTROL: no tier, no trust_tier key');
    assert.deepEqual(by.bare, { trust_tier: T4 }, 'no data given: the tier alone is the data');
    await assert.rejects(brain.addCapture({ source: 'feed', trustTier: 'tier-9' }), /unknown trust tier/);
    await assert.rejects(brain.addCapture({ source: 'feed', trustTier: T2 }), /Mind owns it/);
    await assert.rejects(brain.addCapture({ source: 'feed', data: [1, 2], trustTier: T3 }), /object/);
    assert.equal((await brain.getCaptures({ source: 'feed' })).length, 3, 'the refused ones wrote nothing');
  } finally { await brain.close(); }
});
