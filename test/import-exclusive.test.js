/**
 * importBrain is one transaction of its own (elifant#69): what others write while it runs is not part of it, so its
 * rollback does not take their work with it. And a vector lands only on the row it was made from.
 *
 * Run with: ELIFANT_TEST_INTERNALS=1 node --test test/import-exclusive.test.js
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../src');

let dir, other, db, soul;
const vec = () => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
const names = async () => (await brain._internal.query('SELECT filename FROM memories WHERE deleted_at IS NULL ORDER BY filename')).rows.map((r) => r.filename);

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elifant-excl-a-'));
  other = fs.mkdtempSync(path.join(os.tmpdir(), 'elifant-excl-b-'));
  await brain.init(other);
  await brain.setMemory('from-elsewhere.md', 'a row the soul carries', 'test');
  soul = (await brain.exportBrain()).payload;
  await brain.close();
  db = await brain.init(dir);
});
after(async () => { await brain.close(); for (const d of [dir, other]) fs.rmSync(d, { recursive: true, force: true }); });

test('a save and a delete made while an import runs survive its rollback (control: the import alone applies)', async () => {
  await brain.setMemory('doomed.md', 'to be deleted during the import', 'test');
  const dump = db.dumpDataDir;
  let open;
  const inside = new Promise((r) => { open = r; });
  // Registered out here, so these calls are not the import's own.
  const others = inside.then(() => Promise.all([brain.setMemory('meanwhile.md', 'saved during the import', 'test'), brain.deleteMemory('doomed.md')]));
  db.dumpDataDir = async () => { open(); await new Promise((r) => setTimeout(r, 400)); throw new Error('boom: the snapshot failed'); };
  try {
    await assert.rejects(brain.importBrain({ payload: soul }), /boom/);
  } finally { db.dumpDataDir = dump; }
  await others;
  assert.deepEqual(await names(), ['meanwhile.md']);
  await brain.importBrain({ payload: soul });
  assert.deepEqual(await names(), ['from-elsewhere.md', 'meanwhile.md'], 'CONTROL');
});

test('an import after a replace rollback ends: the new instance routes its calls too', { timeout: 120000 }, async () => {
  const restore = await brain.snapshot('before the next import', { trigger: 'keyholder-explicit' });
  await brain.rollback(restore.snapshot_id, 'replace', { confirm: true });
  await brain.importBrain({ payload: soul, conflict: 'overwrite', allow_replay: true });
  assert.ok((await brain.getMemory('from-elsewhere.md')));
});

test('a vector made from an older text, or for a deleted row, is not stored (control: the current text is)', async () => {
  const has = async (f) => (await brain._internal.query('SELECT embedding IS NOT NULL AS v FROM memories WHERE filename = $1', [f])).rows[0].v;
  await brain.setMemory('edited.md', 'first text', 'test');
  await brain.setMemory('edited.md', 'second text', 'test');
  assert.equal(await brain.setMemoryEmbedding('edited.md', vec(), { ifContent: 'first text' }), false);
  assert.equal(await has('edited.md'), false);
  assert.equal(await brain.setMemoryEmbedding('edited.md', vec(), { ifContent: 'second text' }), true, 'CONTROL');
  assert.equal(await has('edited.md'), true);
  await brain.setMemory('gone.md', 'short lived', 'test');
  await brain.deleteMemory('gone.md');
  assert.equal(await brain.setMemoryEmbedding('gone.md', vec()), false);
  assert.equal(await has('gone.md'), false);
});

test('a transaction() asked for from inside an open import is refused at once, not waited for (elifant#74)', { timeout: 120000 }, async () => {
  await brain.close();
  const live = await brain.init(dir);   // the live instance: the rollback above replaced the one before() opened
  const dump = live.dumpDataDir;
  let got;
  live.dumpDataDir = async () => {
    got = await Promise.race([
      live.transaction(async () => 'ran').then((v) => v, (e) => e.message),
      new Promise((r) => setTimeout(() => r('still waiting after 5 s'), 5000)),
    ]);
    throw new Error('boom: stop here');
  };
  try { await assert.rejects(brain.importBrain({ payload: soul, allow_replay: true }), /boom/); } finally { live.dumpDataDir = dump; }
  assert.match(got, /inside an open import/);
  assert.equal(await live.transaction(async () => 'ran'), 'ran', 'CONTROL: outside an import it runs');
});
