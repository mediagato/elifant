/**
 * elifantic/elifant#43, the three leftovers of the review of !13 (K5):
 *   1. a delete propagates under the default import policy (newer-wins), and an old live row cannot bring a deleted one back;
 *   2. a tombstone that arrives by import or merge is stored empty, and tombstones that predate K5 are emptied once at open;
 *   3. (documentation: the README says a delete keeps the SHA-256 of the old content; checked here so the sentence stays true).
 *
 * `updated_at` and `deleted_at` are second-precision stamps, so a test that needs one to be newer than the other waits past a
 * second between them.
 *
 * Run with: node --require ./test/_enable-internals.js --test test/delete-propagation.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../src/index.js');
const tar = require('../src/tar');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'brain-43-'));
const wait = (ms = 1100) => new Promise((r) => setTimeout(r, ms));
const row = async (f) => (await brain._internal.query('SELECT content, embedding IS NOT NULL AS has_vec, deleted_at, content_hash FROM memories WHERE filename = $1', [f])).rows[0];
const srow = async (k) => (await brain._internal.query('SELECT value, deleted_at, content_hash FROM state WHERE key = $1', [k])).rows[0];
function axisVec(axis) { const v = new Array(384).fill(0); v[axis] = 1; return v; }

// A (the sender) and B (the receiver) in their own folders; each step opens one, does its work, closes it.
async function on(dir, fn) { await brain.init(dir); try { return await fn(); } finally { await brain.close(); } }

async function fromA(dirA, dirB, setup) {
  const present = await on(dirA, async () => { await setup(); return brain.exportBrain(); });
  await on(dirB, () => brain.importBrain({ payload: present.payload, trust_sender: true }));
  return present;
}

// ── 1. propagation under newer-wins ─────────────────────────────────────────

test('newer-wins: a delete carries over (control: before the delete the import leaves the row)', async () => {
  const A = tmpDir(), B = tmpDir();
  await fromA(A, B, () => brain.setMemory('doc.md', 'shared text', 'test', 'instance', axisVec(2)));
  await wait();
  const stillThere = await on(A, () => brain.exportBrain());
  await on(B, async () => {
    await brain.importBrain({ payload: stillThere.payload, trust_sender: true, allow_replay: true });
    assert.ok(await brain.getMemory('doc.md'), 'CONTROL: no delete yet, the row stays');
  });
  const tomb = await on(A, async () => { await brain.deleteMemory('doc.md'); return brain.exportBrain(); });
  await on(B, async () => {
    await brain.importBrain({ payload: tomb.payload, trust_sender: true, allow_replay: true });
    assert.equal(await brain.getMemory('doc.md'), null);
    const r = await row('doc.md');
    assert.equal(r.content, '', 'stored empty');
    assert.equal(r.has_vec, false, 'and its vector is gone');
  });
});

test('newer-wins: an edit made on the receiver AFTER the delete still wins; the delete does not erase it', async () => {
  const A = tmpDir(), B = tmpDir();
  await fromA(A, B, () => brain.setMemory('doc.md', 'v1', 'test'));
  await wait();
  const tomb = await on(A, async () => { await brain.deleteMemory('doc.md'); return brain.exportBrain(); });
  await wait();
  await on(B, async () => {
    await brain.setMemory('doc.md', 'v2, edited after the delete elsewhere', 'test');
    await brain.importBrain({ payload: tomb.payload, trust_sender: true, allow_replay: true });
    assert.equal((await brain.getMemory('doc.md')).content, 'v2, edited after the delete elsewhere', 'the later edit survives');
  });
});

test('newer-wins: an OLD live copy cannot bring a deleted row back (control: a genuinely newer edit does)', async () => {
  const A = tmpDir(), B = tmpDir();
  const oldCopy = await fromA(A, B, () => brain.setMemory('doc.md', 'v1', 'test'));
  await wait();
  await on(B, async () => {
    await brain.deleteMemory('doc.md');
    await brain.importBrain({ payload: oldCopy.payload, trust_sender: true, allow_replay: true });
    assert.equal(await brain.getMemory('doc.md'), null, 'the older live row did not resurrect it');
  });
  await wait();
  const newer = await on(A, async () => { await brain.setMemory('doc.md', 'v2, written after B deleted', 'test'); return brain.exportBrain(); });
  await on(B, async () => {
    await brain.importBrain({ payload: newer.payload, trust_sender: true, allow_replay: true });
    assert.equal((await brain.getMemory('doc.md')).content, 'v2, written after B deleted', 'CONTROL: a newer edit does come back');
  });
});

test('newer-wins carries a state delete too', async () => {
  const A = tmpDir(), B = tmpDir();
  await fromA(A, B, () => brain.setState('pref', 'dark', 'test'));
  await wait();
  const tomb = await on(A, async () => { await brain.deleteState('pref'); return brain.exportBrain(); });
  await on(B, async () => {
    assert.ok(await brain.getState('pref'), 'CONTROL: present before');
    await brain.importBrain({ payload: tomb.payload, trust_sender: true, allow_replay: true });
    assert.equal(await brain.getState('pref'), null);
    assert.equal((await srow('pref')).value, '');
  });
});

// ── 2. tombstones keep no content ───────────────────────────────────────────

// What a tombstone made before K5 looks like: deleted, and the content still in the row.
async function oldStyleTombstone(filename, content) {
  await brain._internal.query('UPDATE memories SET content = $2 WHERE filename = $1', [filename, content]);
}

test('an incoming tombstone that carries content is stored empty, under newer-wins and under merge (hash kept)', async () => {
  for (const conflict of ['newer-wins', 'merge']) {
    const A = tmpDir(), B = tmpDir();
    await fromA(A, B, () => brain.setMemory('doc.md', 'secret text', 'test', 'instance', axisVec(3)));
    await wait();
    const hashBefore = await on(B, async () => (await row('doc.md')).content_hash);
    const tomb = await on(A, async () => {
      await brain.deleteMemory('doc.md');
      await oldStyleTombstone('doc.md', 'secret text');   // as an older build would have exported it
      return brain.exportBrain();
    });
    const carried = tar.unpack(tomb.payload).find((f) => f.name === 'memories.jsonl').content.toString('utf8');
    assert.match(carried, /secret text/, `CONTROL (${conflict}): the payload really carries the text`);
    await on(B, async () => {
      await brain.importBrain({ payload: tomb.payload, trust_sender: true, allow_replay: true, conflict });
      const r = await row('doc.md');
      assert.equal(r.content, '', `${conflict}: stored empty`);
      assert.ok(r.deleted_at, `${conflict}: and deleted`);
      assert.equal(r.content_hash, hashBefore, `${conflict}: the hash the merge reads is kept`);
    });
  }
});

test('tombstones that predate K5 are emptied once at open (control: a live row is untouched)', async () => {
  const dir = tmpDir();
  await on(dir, async () => {
    await brain.setMemory('gone.md', 'old deleted text', 'test', 'instance', axisVec(4));
    await brain.setMemory('live.md', 'still here', 'test', 'instance', axisVec(5));
    await brain.setState('gone', 'old value', 'test');
    await brain.setState('live', 'kept', 'test');
    await brain.deleteMemory('gone.md');
    await brain.deleteState('gone');
    // put back what a pre-K5 delete left: the content and the vector
    await oldStyleTombstone('gone.md', 'old deleted text');
    await brain._internal.query("UPDATE state SET value = 'old value' WHERE key = 'gone'");
    await brain._internal.query("UPDATE memories SET embedding = (SELECT embedding FROM memories WHERE filename = 'live.md') WHERE filename = 'gone.md'");
    assert.equal((await row('gone.md')).content, 'old deleted text', 'CONTROL: the old-style tombstone really holds text');
    assert.equal((await row('gone.md')).has_vec, true);
  });
  await on(dir, async () => {
    const g = await row('gone.md');
    assert.equal(g.content, '', 'emptied at open');
    assert.equal(g.has_vec, false);
    assert.ok(g.deleted_at);
    assert.equal((await srow('gone')).value, '');
    assert.equal((await row('live.md')).content, 'still here', 'a live row is untouched');
    assert.equal((await srow('live')).value, 'kept');
    assert.equal((await row('live.md')).has_vec, true);
  });
});

// ── 3. the README says what a delete keeps ──────────────────────────────────

test('the README says a delete keeps the hash of the old content (and the hash really is kept)', async () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(readme, /keeps the SHA-256 of the old content/);
  assert.match(readme, /check the guess against it/);
  const dir = tmpDir();
  await on(dir, async () => {
    await brain.setMemory('h.md', 'text to hash', 'test');
    const before = (await row('h.md')).content_hash;
    await brain.deleteMemory('h.md');
    assert.equal((await row('h.md')).content_hash, before, 'the sentence in the README is true');
  });
});
