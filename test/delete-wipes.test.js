/**
 * K5 (elifantic/elifant#40): delete empties the row and keeps the marker.
 *
 * `deleteMemory` and `deleteState` still write the tombstone (deleted_at, a bumped version vector) exactly as before,
 * and in the same statement empty the row: content '' and embedding NULL for a memory, value '' for a state key.
 * The marker the merge logic reads (filename or key, layer, trust_tier, the version vector, the hash columns) stays.
 * Snapshots taken before the delete keep the old content until they expire; rows the Keeper or Mind derived FROM the
 * memory are not rewritten. A Keeper question that quoted the memory is, because the quote is a plain copy.
 *
 * Run with: node --require ./test/_enable-internals.js --test test/delete-wipes.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../src/index.js');

const DIM = 384;
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'brain-k5-'));
function axisVec(axis) { const v = new Array(DIM).fill(0); v[axis] = 1; return v; }
const row = async (f) => (await brain._internal.query(
  'SELECT filename, content, embedding IS NOT NULL AS has_vec, layer, trust_tier, deleted_at, version_vector, content_hash FROM memories WHERE filename = $1', [f])).rows[0];
const srow = async (k) => (await brain._internal.query(
  'SELECT key, value, layer, trust_tier, deleted_at, version_vector, content_hash FROM state WHERE key = $1', [k])).rows[0];

test('deleteMemory empties the row and keeps the marker; every API read still treats it as absent (control: the row before the delete)', async () => {
  await brain.init(tmpDir());
  try {
    await brain.setMemory('secret.md', 'the thing I want gone', 'test', 'pattern', axisVec(3));
    const before = await row('secret.md');
    assert.equal(before.content, 'the thing I want gone', 'CONTROL: the content is there before');
    assert.equal(before.has_vec, true, 'CONTROL: and so is the vector');
    assert.equal(before.deleted_at, null);

    await brain.deleteMemory('secret.md');
    const after = await row('secret.md');
    assert.equal(after.content, '', 'content emptied');
    assert.equal(after.has_vec, false, 'embedding NULL');
    assert.ok(after.deleted_at, 'deleted_at set');
    assert.equal(after.layer, before.layer, 'the marker keeps layer');
    assert.equal(after.trust_tier, before.trust_tier, 'trust_tier');
    assert.equal(after.content_hash, before.content_hash, 'and the hash the merge reads');
    assert.notEqual(after.version_vector, before.version_vector, 'the version vector was bumped, as before');

    assert.equal(await brain.getMemory('secret.md'), null);
    assert.ok(!(await brain.getAllMemories()).some((m) => m.filename === 'secret.md'));
    assert.equal((await brain.searchMemories({ queryEmbedding: axisVec(3), k: 5 })).length, 0);
    assert.equal((await brain.searchMemories({ queryEmbedding: axisVec(3), queryText: 'thing', k: 5 })).length, 0);
  } finally { await brain.close(); }
});

test('deleteState empties the value and keeps the marker', async () => {
  await brain.init(tmpDir());
  try {
    await brain.setState('pref', 'dark mode', 'test');
    const before = await srow('pref');
    assert.equal(before.value, 'dark mode', 'CONTROL');
    await brain.deleteState('pref');
    const after = await srow('pref');
    assert.equal(after.value, '');
    assert.ok(after.deleted_at);
    assert.equal(after.content_hash, before.content_hash);
    assert.equal(after.trust_tier, before.trust_tier);
    assert.notEqual(after.version_vector, before.version_vector);
    assert.equal(await brain.getState('pref'), null);
    assert.ok(!(await brain.getAllState()).some((s) => s.key === 'pref'));
  } finally { await brain.close(); }
});

test('idempotent: a missing file and an existing tombstone are left alone (no second bump)', async () => {
  await brain.init(tmpDir());
  try {
    await brain.deleteMemory('never-was.md');
    await brain.deleteState('never-was');
    assert.equal(await row('never-was.md'), undefined, 'a missing file creates nothing');
    await brain.setMemory('a.md', 'x', 'test');
    await brain.deleteMemory('a.md');
    const once = await row('a.md');
    await brain.deleteMemory('a.md');
    const twice = await row('a.md');
    assert.equal(twice.version_vector, once.version_vector, 'no double bump');
    assert.equal(twice.deleted_at, once.deleted_at);
  } finally { await brain.close(); }
});

test('pruneTombstones still reaps the emptied row, and a later setMemory of the same filename is a live row', async () => {
  await brain.init(tmpDir());
  try {
    await brain.setMemory('a.md', 'x', 'test');
    await brain.deleteMemory('a.md');
    assert.equal(await brain.pruneTombstones({ olderThan: '2999-01-01T00:00:00Z' }), 1);
    assert.equal(await row('a.md'), undefined, 'gone');
    await brain.setMemory('a.md', 'back', 'test');
    assert.equal((await brain.getMemory('a.md')).content, 'back');
    // and without a prune: a resurrection over the emptied marker is live too
    await brain.setMemory('b.md', 'first', 'test');
    await brain.deleteMemory('b.md');
    await brain.setMemory('b.md', 'second', 'test');
    const b = await row('b.md');
    assert.equal(b.content, 'second');
    assert.equal(b.deleted_at, null);
  } finally { await brain.close(); }
});

test('a snapshot taken BEFORE the delete still holds the content (snapshots keep it until they expire)', async () => {
  await brain.init(tmpDir());
  try {
    await brain.setMemory('keepsake.md', 'content that a snapshot remembers', 'test');
    const snap = await brain.snapshot('before the delete');
    await brain.deleteMemory('keepsake.md');
    assert.equal((await row('keepsake.md')).content, '', 'the live row is empty');
    await brain.rollback(snap.snapshot_id, 'replace', { confirm: true });
    const back = await brain.getMemory('keepsake.md');
    assert.ok(back, 'the snapshot restored the row');
    assert.equal(back.content, 'content that a snapshot remembers', 'with its content: that is what "snapshots keep content" means');
  } finally { await brain.close(); }
});

// ── the delete still propagates ─────────────────────────────────────────────

async function exportOf(dir, setup) {
  await brain.init(dir);
  await setup();
  const exp = await brain.exportBrain();
  const ident = exp.manifest.substrate_identity;
  await brain.close();
  return { payload: exp.payload, ident };
}

test('the delete propagates under the merge policy: a peer holding the old present row ends with it deleted and empty; before the delete the same import leaves it present', async () => {
  // Brain A writes the row and exports it (the peer B will hold this present row).
  const dirA = tmpDir();
  await brain.init(dirA);
  await brain.setMemory('shared.md', 'shared and soon deleted', 'test', 'instance', axisVec(5));
  const present = await brain.exportBrain();
  await brain.close();

  // B imports the present row.
  const dirB = tmpDir();
  await brain.init(dirB);
  await brain.importBrain({ payload: present.payload, trust_sender: true, conflict: 'merge' });
  assert.equal((await brain.getMemory('shared.md')).content, 'shared and soon deleted');
  await brain.close();

  // A, with the delete not yet made, exports again: B's import leaves the row present (CONTROL).
  await brain.init(dirA);
  const stillPresent = await brain.exportBrain();
  await brain.close();
  await brain.init(dirB);
  await brain.importBrain({ payload: stillPresent.payload, trust_sender: true, conflict: 'merge', allow_replay: true });
  assert.ok(await brain.getMemory('shared.md'), 'CONTROL: before the delete, the import leaves the row present');
  await brain.close();

  // A deletes and exports: B's import carries the delete.
  await brain.init(dirA);
  await brain.deleteMemory('shared.md');
  const tomb = await brain.exportBrain();
  await brain.close();
  const lines = require('../src/tar').unpack(tomb.payload).find((f) => f.name === 'memories.jsonl').content.toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
  const exported = lines.find((r) => r.filename === 'shared.md');
  assert.equal(exported.content, '', 'what leaves A is the emptied marker, not the content');
  assert.ok(exported.deleted_at);

  await brain.init(dirB);
  try {
    await brain.importBrain({ payload: tomb.payload, trust_sender: true, conflict: 'merge', allow_replay: true });
    assert.equal(await brain.getMemory('shared.md'), null, 'the delete arrived and was not resurrected');
    assert.equal((await row('shared.md')).content, '', 'and on B the row is empty too');
  } finally { await brain.close(); }
});

// elifant#43 item 1 changed this test. It used to be "finding: under newer-wins a delete does not carry over a present row (the
// tombstone keeps the row's updated_at)": true before K5 and true after it, until #43. A tombstone now wins under newer-wins when its
// deleted_at is newer than the local row's updated_at. The full set of cases is in test/delete-propagation.test.js.
test('under newer-wins a delete now carries over a present row (elifant#43)', async () => {
  const dirA = tmpDir();
  await brain.init(dirA);
  await brain.setMemory('shared.md', 'shared', 'test');
  const present = await brain.exportBrain();
  await brain.close();
  const dirB = tmpDir();
  await brain.init(dirB);
  await brain.importBrain({ payload: present.payload, trust_sender: true });
  await brain.close();
  await new Promise((r) => setTimeout(r, 1100));   // the delete must be stamped after the row's own updated_at
  await brain.init(dirA);
  await brain.deleteMemory('shared.md');
  const tomb = await brain.exportBrain();
  await brain.close();
  await brain.init(dirB);
  try {
    const res = await brain.importBrain({ payload: tomb.payload, trust_sender: true, allow_replay: true });
    assert.equal(await brain.getMemory('shared.md'), null, 'the delete arrived under the default policy');
    assert.equal(res.imported.memories, 1);
    assert.equal((await row('shared.md')).content, '', 'and it is stored empty');
  } finally { await brain.close(); }
});

// ── copies of the text ──────────────────────────────────────────────────────

test('a Keeper question that quoted the memory loses the quote and the prompt; the other side\'s quote stays; unrelated questions are untouched', async () => {
  await brain.init(tmpDir());
  try {
    const q = (extra) => brain._internal.query(
      "INSERT INTO captures (source, type, ts, data) VALUES ('keeper','needs-decision',$1,$2::jsonb)", ['2026-12-01T00:00:00Z', JSON.stringify(extra)]);
    await q({ key: 'k1', who: 'the keeper', kind: 'near-duplicate', prompt: 'two notes say the same: "I owe the landlord 900" / "I owe landlord 900"',
      a: { filename: 'gone.md', excerpt: 'I owe the landlord 900' }, b: { filename: 'kept.md', excerpt: 'I owe landlord 900' } });
    await q({ key: 'manner:x', who: 'the keeper', kind: 'manner-mismatch', prompt: 'quotes gone.md',
      receipts: { pair: 'p', files: ['kept.md', 'gone.md'], excerpts: ['kept excerpt', 'gone excerpt'] } });
    await q({ key: 'k2', who: 'the keeper', kind: 'contradiction', prompt: 'about other things',
      a: { filename: 'x.md', excerpt: 'unrelated x' }, b: { filename: 'y.md', excerpt: 'unrelated y' } });
    await brain.setMemory('gone.md', 'I owe the landlord 900', 'test');
    await brain.deleteMemory('gone.md');

    const caps = (await brain._internal.query("SELECT data FROM captures WHERE source = 'keeper' ORDER BY id")).rows.map((r) => r.data);
    assert.equal(caps[0].a.excerpt, '', 'the deleted side\'s quote is gone');
    assert.equal(caps[0].b.excerpt, 'I owe landlord 900', 'the live side\'s quote stays');
    assert.ok(!caps[0].prompt.includes('landlord'), 'the prompt that embedded the quotes is replaced');
    assert.deepEqual(caps[1].receipts.excerpts, ['kept excerpt', ''], 'the aligned excerpt of the deleted file is blanked');
    assert.ok(!caps[1].prompt.includes('gone.md'));
    assert.equal(caps[2].a.excerpt, 'unrelated x', 'CONTROL: a question about other memories is untouched');
    assert.equal(caps[2].prompt, 'about other things');
  } finally { await brain.close(); }
});
