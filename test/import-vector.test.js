/**
 * elifantic/elifant#51: an import that changes a memory's content drops the row's vector, as a save does. A kept vector
 * described the replaced text: the memory ranked by words it no longer held. conflict=merge already dropped it (control).
 *
 * Run with: node --require ./test/_enable-internals.js --test test/import-vector.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../src/index.js');

const DIM = 384;
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'brain-i51-'));
function axisVec(axis) { const v = new Array(DIM).fill(0); v[axis] = 1; return v; }
const row = async (f) => (await brain._internal.query(
  'SELECT content, embedding IS NOT NULL AS has_vec, neighbours_at FROM memories WHERE filename = $1', [f])).rows[0];
const watermark = (f) => brain._internal.query("UPDATE memories SET neighbours_at = '2026-01-01T00:00:00Z' WHERE filename = $1", [f]);
const waiting = async () => (await brain.getMemoriesNeedingEmbedding(10)).map((m) => m.filename).sort();
const nearest = async (axis) => (await brain.searchMemories({ queryEmbedding: axisVec(axis), k: 5 })).filter((h) => h.distance < 0.5).map((h) => h.filename);

// A soul holding `changed.md` and `same.md`, then this brain's copy of changed.md is rewritten and embedded: importing the
// soul puts the soul's words back over it.
async function soulThenLocalEdit() {
  await brain.setMemory('changed.md', 'herons nest by the weir', 'test');
  await brain.setMemory('same.md', 'the shed key hangs by the door', 'test');
  const soul = (await brain.exportBrain()).payload;
  await brain.setMemory('changed.md', 'invoices are due on friday', 'test');
  await brain.setMemoryEmbedding('changed.md', axisVec(1));
  await brain.setMemoryEmbedding('same.md', axisVec(2));
  await watermark('changed.md');
  await watermark('same.md');
  assert.deepEqual(await nearest(1), ['changed.md'], 'CONTROL: found by the vector of the words it holds now');
  return soul;
}

for (const conflict of ['overwrite', 'merge']) {
  test(`import, conflict=${conflict}: content that changes loses its vector and is found by the new words (control: unchanged content)`, async () => {
    await brain.init(tmpDir());
    try {
      let soul;
      if (conflict === 'overwrite') {
        soul = await soulThenLocalEdit();
      } else {
        // merge takes the incoming row when it is causally ahead: export the later words, then restore the earlier brain.
        await brain.setMemory('changed.md', 'invoices are due on friday', 'test');
        await brain.setMemory('same.md', 'the shed key hangs by the door', 'test');
        await brain.exportBrain(); // makes the signing key now, so the restore point holds the same one
        const early = await brain.snapshot('before the later words', { trigger: 'keyholder-explicit' });
        await brain.setMemory('changed.md', 'herons nest by the weir', 'test');
        soul = (await brain.exportBrain()).payload;
        await brain.rollback(early.snapshot_id, 'replace', { confirm: true });
        await brain.setMemoryEmbedding('changed.md', axisVec(1));
        await brain.setMemoryEmbedding('same.md', axisVec(2));
        await watermark('changed.md');
        await watermark('same.md');
      }
      assert.equal((await row('changed.md')).content, 'invoices are due on friday', 'CONTROL: before the import');

      await brain.importBrain({ payload: soul, conflict });

      const changed = await row('changed.md');
      assert.equal(changed.content, 'herons nest by the weir', 'the import replaced the words');
      assert.equal(changed.has_vec, false, 'the vector of the old words is gone');
      // merge writes drop the vector already, and the next embedding resets the watermark; the other policies reset it here.
      if (conflict === 'overwrite') assert.equal(changed.neighbours_at, null, 'and so is the neighbour watermark');
      assert.deepEqual(await nearest(1), [], 'not found by the old words\' vector');
      assert.deepEqual(await waiting(), ['changed.md'], 'it waits for the backfill; the unchanged one does not');
      const same = await row('same.md');
      assert.equal(same.has_vec, true, 'CONTROL: unchanged content keeps its vector');
      assert.ok(same.neighbours_at, 'and its watermark');

      await brain.setMemoryEmbedding('changed.md', axisVec(3));
      assert.deepEqual(await nearest(3), ['changed.md'], 'embedded again, it is found by the new words');
    } finally { await brain.close(); }
  });
}
