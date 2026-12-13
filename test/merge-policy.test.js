/**
 * Continuity fix (Phase 0) — the causal `merge` conflict policy in importBrain.
 *
 * Two "devices" are simulated as two brain dirs with distinct substrate_identities;
 * one exports, the other imports with conflict:'merge'. Proves: version-vector
 * domination fast-forwards, a dominated import is skipped, deletes propagate as
 * tombstones, concurrent edits surface as conflict copies (never a silent clobber),
 * delete-vs-edit keeps the edit, and re-applying an export converges (no-op).
 *
 * Run with: node --test test/
 *
 * Since F06 (2026-11-27) a sender the keyholder has not trusted only ADDS rows: it
 * never replaces or deletes a more-trusted local row. These two dirs model the SAME
 * keyholder's two devices, so the tests that need A to replace or delete B's own rows
 * (or the reverse) vouch for the other device with trust_sender:true, as a real
 * device pairing would. The untrusted case is pinned in redteam-bypass.test.js.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../src/index.js');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'brain-merge-test-')); }

test('merge: a dominating version fast-forwards; a dominated one is skipped', async () => {
  const a = tmpDir(), b = tmpDir();
  try {
    await brain.init(a);
    await brain.setMemory('m.md', 'v1');
    const exp1 = (await brain.exportBrain()).payload;     // {A:1}
    await brain.setMemory('m.md', 'v2');
    const exp2 = (await brain.exportBrain()).payload;     // {A:2} dominates {A:1}
    await brain.close();

    await brain.init(b);
    await brain.importBrain({ payload: exp1, conflict: 'merge' });
    assert.equal((await brain.getMemory('m.md')).content, 'v1', 'first sync lands v1');

    const r = await brain.importBrain({ payload: exp2, conflict: 'merge', allow_replay: true });
    assert.equal((await brain.getMemory('m.md')).content, 'v2', 'incoming dominates → fast-forward');
    assert.equal(r.conflict_copies, 0, 'domination is never a conflict');

    await brain.importBrain({ payload: exp1, conflict: 'merge', allow_replay: true });
    assert.equal((await brain.getMemory('m.md')).content, 'v2', 'dominated re-import skipped, no regress');
    await brain.close();
  } finally { fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true }); }
});

test('merge: a delete propagates as a tombstone (dominates a stale present row)', async () => {
  const a = tmpDir(), b = tmpDir();
  try {
    await brain.init(a);
    await brain.setMemory('d.md', 'present');
    const exp1 = (await brain.exportBrain()).payload;
    await brain.deleteMemory('d.md');                     // {A:2} tombstone
    const exp2 = (await brain.exportBrain()).payload;
    await brain.close();

    await brain.init(b);
    await brain.importBrain({ payload: exp1, conflict: 'merge', trust_sender: true });
    assert.ok(await brain.getMemory('d.md'), 'present after first sync');
    await brain.importBrain({ payload: exp2, conflict: 'merge', allow_replay: true });
    assert.equal(await brain.getMemory('d.md'), null, 'delete propagated → gone, not resurrected');
    await brain.close();
  } finally { fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true }); }
});

test('merge: concurrent edits → winner keeps the key, loser preserved as a conflict copy + surfaced', async () => {
  const a = tmpDir(), b = tmpDir();
  try {
    await brain.init(a);
    await brain.setMemory('shared.md', 'alpha from A');    // {A:1}
    const expA = (await brain.exportBrain()).payload;
    await brain.close();

    await brain.init(b);
    await brain.setMemory('shared.md', 'beta from B');      // {B:1} — concurrent, divergent
    const res = await brain.importBrain({ payload: expA, conflict: 'merge', trust_sender: true });
    assert.equal(res.conflicts, 1);
    assert.equal(res.conflict_copies, 1, 'loser preserved as a copy');

    const names = (await brain.getAllMemories()).map((m) => m.filename).filter((n) => n.startsWith('shared.md'));
    assert.equal(names.length, 2, 'both versions retained (winner + conflict copy)');
    assert.ok(names.includes('shared.md'), 'winner holds the canonical key');
    assert.ok(names.some((n) => /^shared\.md\.conflict-[0-9a-f]{8}$/.test(n)), 'loser under a deterministic .conflict-<hash> key');

    const caps = await brain.getCaptures({ type: 'conflict' });
    assert.ok(caps.length >= 1, 'conflict surfaced into the event stream, never silent');
    await brain.close();
  } finally { fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true }); }
});

// Regression: a steering edit-vs-edit conflict where the LOCAL row loses used to
// crash the entire import — the merge SELECT dropped `name`, so writing the local
// loser as a conflict-copy inserted name=NULL (steering.name is NOT NULL) → the
// transaction rolled back and NOTHING synced. Force incoming-wins so the local row
// is the loser copy, and prove the import succeeds with full-fidelity preservation.
test('merge: steering conflict where the LOCAL row loses does not abort the import (name preserved)', async () => {
  const a = tmpDir(), b = tmpDir();
  // Insert a steering row directly (no public create API) with a chosen VV + hash.
  async function putSteering(id, name, content, vvKey) {
    const ch = brain._internal.sha256(content);
    await brain._internal.query(
      `INSERT INTO steering (id,name,content,mode,match_pattern,priority,enabled,layer,created_at,updated_at,trust_tier,version_vector,content_hash,deleted_at)
       VALUES ($1,$2,$3,'always',NULL,0,true,'instance','2026-07-02T00:00:00Z','2026-07-02T00:00:00Z','tier-1-keyholder-direct',$4,$5,NULL)`,
      [id, name, content, JSON.stringify({ [vvKey]: 1 }), ch]
    );
  }
  try {
    // Pick contents so the INCOMING (A) hashes greater → A wins → the LOCAL (B) row
    // becomes the conflict-copy loser (the exact crash path).
    const c1 = 'steering body ALPHA', c2 = 'steering body BETA';
    const [incContent, locContent] =
      brain._internal.sha256(c1) > brain._internal.sha256(c2) ? [c1, c2] : [c2, c1];

    await brain.init(a);
    await putSteering('s1', 'Rule From A', incContent, 'idA');
    const expA = (await brain.exportBrain()).payload;
    await brain.close();

    await brain.init(b);
    await putSteering('s1', 'Rule From B', locContent, 'idB'); // concurrent VV → edit-vs-edit
    // Before the fix this threw "null value in column name ... violates not-null".
    const res = await brain.importBrain({ payload: expA, conflict: 'merge', trust_sender: true });
    assert.equal(res.conflict_copies, 1, 'local loser preserved as a conflict copy (import did not abort)');

    const rows = (await brain._internal.query('SELECT id, name, content FROM steering ORDER BY id')).rows;
    // winner holds s1 with A's content; loser copy holds B's ORIGINAL name + content.
    const winner = rows.find((r) => r.id === 's1');
    const copy = rows.find((r) => /^s1\.conflict-[0-9a-f]{8}$/.test(r.id));
    assert.ok(winner && winner.content === incContent, 'winner keeps the canonical id with incoming content');
    assert.ok(copy, 'a deterministic .conflict-<hash> copy exists');
    assert.equal(copy.name, 'Rule From B', 'loser copy preserved the keyholder name (was NULL → crash)');
    assert.equal(copy.content, locContent, 'loser copy preserved the local content');
    assert.ok(rows.every((r) => r.name), 'no steering row has a NULL name');
    await brain.close();
  } finally { fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true }); }
});

test('merge: concurrent delete-vs-edit keeps the edit (never lose content to a delete)', async () => {
  const a = tmpDir(), b = tmpDir();
  try {
    await brain.init(a);
    await brain.setMemory('m.md', 'base');
    const base = (await brain.exportBrain()).payload;
    await brain.close();

    await brain.init(b);
    await brain.importBrain({ payload: base, conflict: 'merge' });  // B: m.md=base {A:1}
    await brain.setMemory('m.md', 'B-edit');                        // {A:1,B:1}
    const bEdit = (await brain.exportBrain()).payload;
    await brain.close();

    await brain.init(a);                                           // A still has m.md {A:1}
    await brain.deleteMemory('m.md');                              // {A:2} tombstone
    await brain.importBrain({ payload: bEdit, conflict: 'merge', allow_replay: true, trust_sender: true });
    const got = await brain.getMemory('m.md');
    assert.ok(got, 'the edit survived a concurrent delete');
    assert.equal(got.content, 'B-edit');
    await brain.close();
  } finally { fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true }); }
});

test('merge: re-applying the same export converges (second apply is a no-op)', async () => {
  const a = tmpDir(), b = tmpDir();
  try {
    await brain.init(a);
    await brain.setMemory('x.md', 'data');
    const exp = (await brain.exportBrain()).payload;
    await brain.close();

    await brain.init(b);
    const r1 = await brain.importBrain({ payload: exp, conflict: 'merge' });
    assert.equal(r1.imported.memories, 1, 'first apply takes the row');
    const r2 = await brain.importBrain({ payload: exp, conflict: 'merge', allow_replay: true });
    assert.equal(r2.imported.memories, 0, 'identical lineage → skipped');
    assert.equal(r2.conflict_copies, 0, 'no phantom conflict on re-apply');
    await brain.close();
  } finally { fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true }); }
});
