/**
 * The Keeper — an oversized component is split, not skipped (0.27.0).
 *
 * Before this, a component over MAX_COHESION_COMPONENT_SIZE was flagged and
 * skipped. Skipping is not neutral: its shelf is no longer claimed, so it is
 * archived, no thought is emitted, and the librarian says nothing for as long
 * as the library stays that connected. Seen on a live brain: 1,400 chained
 * memories, every tick `oversizedComponentsFlagged: 1, thoughts: 0`.
 *
 * Pinned here, on synthetic geometry (no model):
 *   - splitOversized is pure and walks its ladder in order: a floor that does
 *     not cut is followed by the next one, and what never comes under the cap
 *     is handed back as unsplit;
 *   - through a real tick, a 542-member chained component becomes shelves of
 *     its real groups — at most MAX_NEW_SHELVES_FROM_SPLIT per tick, the rest
 *     deferred and written by later ticks;
 *   - a pair shed by the split is held, never sent to the Bell;
 *   - sources are untouched.
 *
 * Run with: node --test test/keeper-oversized.test.js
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
const F = keeper.FLOORS;

function normalize(v) {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}

// ── pure ─────────────────────────────────────────────────────────────────

test('splitOversized: the first floor that cuts separates the groups', () => {
  const edges = [
    { a: 'a1', b: 'a2', d: 0.05 }, { a: 'a2', b: 'a3', d: 0.06 },
    { a: 'b1', b: 'b2', d: 0.05 }, { a: 'b2', b: 'b3', d: 0.07 },
    { a: 'a3', b: 'b1', d: 0.25 }, // the one loose link that chains them
  ];
  const whole = keeper.components(edges)[0];
  assert.equal(whole.length, 6, 'control: under the bind floor this is one component');
  const frozen = JSON.stringify(edges);
  const { parts, unsplit } = keeper.splitOversized(whole, edges, 4);
  assert.deepEqual(parts, [['a1', 'a2', 'a3'], ['b1', 'b2', 'b3']]);
  assert.deepEqual(unsplit, []);
  assert.equal(JSON.stringify(edges), frozen, 'the edge list is not modified');
  assert.deepEqual(keeper.splitOversized(whole, edges, 4), { parts, unsplit }, 'same input, same answer');
});

test('splitOversized: a floor that does not cut is followed by the next rung', () => {
  // The chaining link sits at 0.20: under the first floor (0.22), over the second (0.18).
  const edges = [
    { a: 'a1', b: 'a2', d: 0.03 }, { a: 'a2', b: 'a3', d: 0.03 },
    { a: 'b1', b: 'b2', d: 0.03 }, { a: 'b2', b: 'b3', d: 0.03 },
    { a: 'a3', b: 'b1', d: 0.20 },
  ];
  const whole = keeper.components(edges)[0];
  assert.deepEqual(keeper.splitOversized(whole, edges, 4, [0.22]).unsplit, [whole], 'control: the first rung alone leaves it whole');
  const { parts, unsplit } = keeper.splitOversized(whole, edges, 4);
  assert.deepEqual(parts, [['a1', 'a2', 'a3'], ['b1', 'b2', 'b3']]);
  assert.deepEqual(unsplit, []);
});

test('splitOversized: what never comes under the cap is handed back, and loose members drop out', () => {
  const tight = [];
  const names = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'];
  for (let i = 0; i < names.length - 1; i++) tight.push({ a: names[i], b: names[i + 1], d: 0.01 });
  const still = keeper.splitOversized(names, tight, 4);
  assert.deepEqual(still.parts, []);
  assert.deepEqual(still.unsplit, [names], 'same-fact chains cannot be separated by any floor');

  // One member hangs on by a 0.26 edge only: under every floor it is alone, so it drops out.
  const edges = [
    { a: 'a1', b: 'a2', d: 0.02 }, { a: 'a2', b: 'a3', d: 0.02 }, { a: 'a3', b: 'a4', d: 0.02 },
    { a: 'a4', b: 'a5', d: 0.02 }, { a: 'a5', b: 'loose', d: 0.26 },
    { a: 'p1', b: 'p2', d: 0.02 }, { a: 'p2', b: 'a1', d: 0.25 },
  ];
  const whole = keeper.components(edges)[0];
  const { parts } = keeper.splitOversized(whole, edges, 6);
  assert.deepEqual(parts, [['a1', 'a2', 'a3', 'a4', 'a5'], ['p1', 'p2']], 'a two-member part is returned; the caller decides what a pair is worth');
  assert.ok(!parts.flat().includes('loose'));
});

test('the ladder runs from under the bind floor down to same-fact territory', () => {
  const rungs = F.OVERSIZED_SPLIT_FLOORS;
  assert.ok(rungs.length >= 2);
  assert.ok(rungs[0] < F.SHELF_BIND_FLOOR, 'the first rung is tighter than the floor that formed the component');
  for (let i = 1; i < rungs.length; i++) assert.ok(rungs[i] < rungs[i - 1], 'each rung is tighter than the last');
  assert.equal(rungs[rungs.length - 1], F.SHELF_EDGE_FLOOR, 'the last rung is the same-fact floor');
  assert.ok(Object.isFrozen(rungs));
});

// ── through a real tick ──────────────────────────────────────────────────

// 90 groups of six and one group of two, laid along a chain: members of a group
// sit ~0.02 apart, members of ADJACENT groups 0.18-0.21 apart (under the bind
// floor, so single-linkage chains all 542 into one component), members of any
// other two groups ~0.29 apart (not bound). Each row keeps its five group-mates
// and three rows of the neighbouring groups inside NEIGHBOUR_K.
const GROUPS = 90;
const PER_GROUP = 6;
const A2 = 0.70, B = 0.5, C = Math.sqrt(0.05);
function memberVec(g, k, eps = 0.15) {
  const v = new Array(DIM).fill(0);
  v[0] = Math.sqrt(A2);      // shared by every group
  v[1 + g] = B;              // this group's own axis
  v[2 + g] = C;              // leans into the next group's axis: the chain
  v[200 + k] = eps;          // this member's own tilt
  return normalize(v);
}
const fname = (g, k) => `g${String(g).padStart(2, '0')}-m${k}.md`;

test('a 542-member chained component becomes shelves of its real groups, a few per tick', async () => {
  // The geometry is the test's own positive control: if these do not hold, nothing below means anything.
  const d = (x, y) => keeper.cosDist(x, y);
  assert.ok(d(memberVec(3, 0), memberVec(3, 1)) < F.SHELF_EDGE_FLOOR, 'group-mates are tight');
  for (const [k1, k2] of [[0, 0], [0, 1]]) {
    const adj = d(memberVec(3, k1), memberVec(4, k2));
    assert.ok(adj < F.OVERSIZED_SPLIT_FLOORS[0] && adj >= F.OVERSIZED_SPLIT_FLOORS[1],
      `adjacent groups (${adj.toFixed(3)}) survive the first rung and are cut by the second`);
  }
  assert.ok(d(memberVec(3, 0), memberVec(7, 0)) >= F.SHELF_BIND_FLOOR, 'non-adjacent groups are not bound');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oversized-'));
  await brain.init(dir);
  for (let g = 0; g < GROUPS; g++) {
    for (let k = 0; k < PER_GROUP; k++) {
      await brain.setMemory(fname(g, k), `notebook page about subject${g} entry ${k}`, 'test', 'instance', memberVec(g, k));
    }
  }
  for (let k = 0; k < 2; k++) { // the pair at the end of the chain
    await brain.setMemory(fname(GROUPS, k), `notebook page about subject${GROUPS} entry ${k}`, 'test', 'instance', memberVec(GROUPS, k));
  }
  const total = GROUPS * PER_GROUP + 2;
  assert.ok(keeper.exceedsCohesionCap(total), 'control: the corpus is over the cap');
  const sourcesBefore = (await brain._internal.query(
    'SELECT filename, content, trust_tier, version_vector::text AS vv FROM memories ORDER BY filename')).rows;

  const r1 = await brain.keeperTick({ batch: total + 10, mind: false });
  assert.equal(r1.processed, total);
  assert.equal(r1.oversizedComponentsFlagged, 1, 'one component over the cap — the whole chain');
  assert.equal(r1.oversizedComponentsSplit, 1, 'and it was split');
  assert.equal(r1.oversizedComponentsUnsplit, 0);
  assert.equal(r1.shelvesWritten, F.MAX_NEW_SHELVES_FROM_SPLIT, 'the valve: only so many new shelves in one tick');
  assert.equal(r1.shelvesDeferred, GROUPS - F.MAX_NEW_SHELVES_FROM_SPLIT, 'the rest wait');
  assert.equal(r1.thoughts, F.MAX_NEW_SHELVES_FROM_SPLIT, 'one thought per shelf written');
  assert.equal(r1.pairsHeldFromSplit, 1, 'the pair shed by the split is held');
  assert.equal(r1.nearDups + r1.contradictions, 0, 'and never becomes a Bell ask');
  assert.equal((await brain.getCaptures({ source: 'keeper' })).length, 0, 'nothing rang');

  // Every shelf is one real group, whole.
  const shelves = (await brain._internal.query(
    "SELECT filename, content FROM memories WHERE synthesized_via = $1 AND deleted_at IS NULL AND archived = false",
    [keeper.SHELVING_VIA])).rows;
  assert.equal(shelves.length, F.MAX_NEW_SHELVES_FROM_SPLIT);
  for (const s of shelves) {
    const members = keeper.parseMembers(s.content);
    assert.equal(members.length, PER_GROUP, `${s.filename} holds one whole group`);
    assert.equal(new Set(members.map((m) => m.slice(0, 3))).size, 1, `${s.filename} holds one group only: ${members}`);
  }

  // The next tick has nothing new to read and still writes the next batch: nothing was lost by waiting.
  const r2 = await brain.keeperTick({ mind: false });
  assert.equal(r2.processed, 0);
  assert.equal(r2.shelvesWritten, F.MAX_NEW_SHELVES_FROM_SPLIT);
  assert.equal(r2.shelvesArchived, 0, 'the first batch is still claimed, not archived');
  assert.equal(r2.shelvesDeferred, GROUPS - 2 * F.MAX_NEW_SHELVES_FROM_SPLIT);
  assert.equal((await brain.keeperStatus()).shelves, 2 * F.MAX_NEW_SHELVES_FROM_SPLIT);

  const sourcesAfter = (await brain._internal.query(
    "SELECT filename, content, trust_tier, version_vector::text AS vv FROM memories WHERE synthesized_via IS NULL ORDER BY filename")).rows;
  assert.deepEqual(sourcesAfter, sourcesBefore, 'no source row changed: content, tier and causal history are as they were');
  await brain.close();
});
