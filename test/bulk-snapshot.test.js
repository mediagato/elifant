/**
 * K4 (elifantic/elifant#37): a snapshot before every import, seed and re-dimension.
 *
 * The Elifantic spec says a snapshot MUST be taken before a blast-radius operation. importBrain, seedFromSpore
 * and migrateEmbedDim wrote without one. Each now takes a `pre-action` snapshot BEFORE its first write, fails
 * closed (a failed snapshot throws and nothing is written), and can be told `snapshot: false` by a host that
 * has just taken its own. A soul rejected before it writes takes none.
 *
 * To make a snapshot fail, a plain FILE is put where the snapshots directory would be created.
 *
 * Run with: node --test test/bulk-snapshot.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../src/index.js');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'brain-k4-'));
const preActions = async () => brain.listSnapshots({ trigger: 'pre-action' });

// A signed soul exported from a throwaway bowl.
async function soulFrom(name, file = 'from-sender.md') {
  await brain.init(tmpDir());
  await brain.setName(name);
  await brain.setMemory(file, `written by ${name}`, 'test', 'instance');
  const exp = await brain.exportBrain();
  await brain.close();
  return exp.payload;
}

async function localBowl() {
  await brain.init(tmpDir());
  await brain.setMemory('mine.md', 'mine, before anything is imported', 'test', 'instance');
}

// Block the snapshots directory: from now on snapshot() throws (mkdir on a path that is a file).
function breakSnapshots() {
  const dir = path.join(path.dirname(brain.dbPath()), 'snapshots');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.writeFileSync(dir, 'not a directory');
  return () => { fs.rmSync(dir, { force: true }); };
}

// ── importBrain ─────────────────────────────────────────────────────────────

test('import: one pre-action snapshot, taken before the write, named in the result; rolling back to it restores the pre-import rows', async () => {
  const payload = await soulFrom('Sender');
  await localBowl();
  try {
    assert.deepEqual(await preActions(), [], 'nothing before');
    const res = await brain.importBrain({ payload, trust_sender: true });
    assert.equal(res.imported.memories, 1);
    const snaps = await preActions();
    assert.equal(snaps.length, 1, 'exactly one pre-action snapshot');
    assert.equal(res.snapshot_id, snaps[0].snapshot_id, 'the receipt carries its id');
    assert.match(snaps[0].reason, /importBrain/);
    assert.ok(await brain.getMemory('from-sender.md'), 'the import landed');

    await brain.rollback(res.snapshot_id, 'replace', { confirm: true });
    assert.equal(await brain.getMemory('from-sender.md'), null, 'the snapshot predates the import: its row is gone');
    assert.ok(await brain.getMemory('mine.md'), 'and my own row is back/kept');
    assert.deepEqual(await brain.listKeyholders(), [], 'including the keyholder pin the import wrote');
  } finally { await brain.close(); }
});

test('import: a soul rejected before it writes takes no snapshot (control: an accepted one takes exactly one)', async () => {
  const payload = await soulFrom('Sender');
  await localBowl();
  try {
    await brain.importBrain({ payload, trust_sender: true });
    const after1 = (await preActions()).length;
    assert.equal(after1, 1, 'CONTROL: the accepted import added exactly one');

    // the same exact soul again is a replay: refused before any write
    await assert.rejects(brain.importBrain({ payload }), /looks like a replay/);
    assert.equal((await preActions()).length, after1, 'a replay adds none');

    // not a soul at all, and an unsigned-soul-refusal are rejected before any write too
    await assert.rejects(brain.importBrain({}), /payload required/);
    await assert.rejects(brain.importBrain({ payload: Buffer.from('not a tarball') }));
    assert.equal((await preActions()).length, after1, 'neither adds one');

    // and the accepted path still adds exactly one more when it is accepted again, on purpose
    await brain.importBrain({ payload, allow_replay: true });
    assert.equal((await preActions()).length, after1 + 1, 'CONTROL again: one more');
  } finally { await brain.close(); }
});

test('import: a soul whose signature is skipped (the other write path) is snapshotted once, before the row loops', async () => {
  const payload = await soulFrom('Skipper');
  await localBowl();
  try {
    const res = await brain.importBrain({ payload, signature_mode: 'skip' });
    assert.equal(res.signature_status, 'skipped');
    const snaps = await preActions();
    assert.equal(snaps.length, 1);
    assert.equal(res.snapshot_id, snaps[0].snapshot_id);
  } finally { await brain.close(); }
});

test('import: fail closed. With the snapshot made to fail, the import throws and the store is unchanged (control: snapshot:false imports through the same broken directory)', async () => {
  const payload = await soulFrom('Sender');
  await localBowl();
  try {
    const before = (await brain.getAllMemories()).map((m) => m.filename).sort();
    const unbreak = breakSnapshots();
    await assert.rejects(brain.importBrain({ payload, trust_sender: true }));
    assert.deepEqual((await brain.getAllMemories()).map((m) => m.filename).sort(), before, 'no memory was written');
    assert.deepEqual(await brain.listKeyholders(), [], 'and no keyholder was pinned: the high-water did not move');

    // CONTROL: the failure above was the snapshot's, not the import's. Same payload, same broken directory, opted out.
    const res = await brain.importBrain({ payload, trust_sender: true, snapshot: false });
    assert.equal(res.imported.memories, 1);
    assert.equal(res.snapshot_id, null);
    unbreak();
  } finally { await brain.close(); }
});

test('import: snapshot:false takes none and reports snapshot_id null', async () => {
  const payload = await soulFrom('Sender');
  await localBowl();
  try {
    const res = await brain.importBrain({ payload, snapshot: false });
    assert.equal(res.snapshot_id, null);
    assert.deepEqual(await preActions(), []);
  } finally { await brain.close(); }
});

// ── seedFromSpore ───────────────────────────────────────────────────────────

const SPORE = { memories: [{ filename: 'seeded.md', content: 'from the spore' }], state: [{ key: 'seeded_key', value: 'v' }] };

test('seed: a pre-action snapshot before the write, and a receipt on request; rolling back to it removes the seed', async () => {
  await localBowl();
  try {
    const bare = await brain.seedFromSpore({ memories: [{ filename: 'bare.md', content: 'x' }] });
    assert.equal(typeof bare, 'number', 'the default return is still the bare count');
    assert.equal((await preActions()).length, 1);

    const res = await brain.seedFromSpore(SPORE, { receipt: true });
    assert.equal(res.count, 2);
    const snaps = await preActions();
    assert.equal(snaps.length, 2);
    assert.ok(snaps.some((s) => s.snapshot_id === res.snapshot_id));
    assert.match(snaps.find((s) => s.snapshot_id === res.snapshot_id).reason, /seedFromSpore/);

    assert.ok(await brain.getMemory('seeded.md'));
    await brain.rollback(res.snapshot_id, 'replace', { confirm: true });
    assert.equal(await brain.getMemory('seeded.md'), null, 'the snapshot predates the seed');
    assert.ok(await brain.getMemory('bare.md'), 'but not the earlier one');
  } finally { await brain.close(); }
});

test('seed: fail closed (nothing written, not marked seeded), and snapshot:false is the control', async () => {
  await localBowl();
  try {
    const unbreak = breakSnapshots();
    await assert.rejects(brain.seedFromSpore(SPORE));
    assert.equal(await brain.getMemory('seeded.md'), null, 'nothing was written');
    assert.equal(await brain.isSeeded(), null, 'and the brain is not marked seeded');
    const res = await brain.seedFromSpore(SPORE, { snapshot: false, receipt: true });
    assert.equal(res.count, 2, 'CONTROL: opted out, the same seed lands through the same broken directory');
    assert.equal(res.snapshot_id, null);
    assert.deepEqual(await preActions(), []);
    unbreak();
  } finally { await brain.close(); }
});

test('seed: a missing payload is refused before any snapshot', async () => {
  await localBowl();
  try {
    await assert.rejects(brain.seedFromSpore(null), /sporeData required/);
    assert.deepEqual(await preActions(), []);
  } finally { await brain.close(); }
});

// ── migrateEmbedDim ─────────────────────────────────────────────────────────

test('re-dimension: a pre-action snapshot before the write, a receipt on request, and a bad dimension takes none', async () => {
  await localBowl();
  try {
    await assert.rejects(brain.migrateEmbedDim(0), /positive integer/);
    assert.deepEqual(await preActions(), [], 'a refused argument takes none');

    const res = await brain.migrateEmbedDim(768, { model: 'm', version: '1', receipt: true });
    assert.equal(res.count, 1);
    const snaps = await preActions();
    assert.equal(snaps.length, 1, 'CONTROL: a valid call takes exactly one');
    assert.equal(res.snapshot_id, snaps[0].snapshot_id);
    assert.match(snaps[0].reason, /migrateEmbedDim/);
    assert.equal((await brain.getEmbedMeta()).dim, 768);

    assert.equal(typeof (await brain.migrateEmbedDim(384)), 'number', 'the default return is still the bare count');
  } finally { await brain.close(); }
});

test('re-dimension: fail closed (the column and its recorded dimension are untouched), and snapshot:false is the control', async () => {
  await localBowl();
  try {
    const dimBefore = (await brain.getEmbedMeta()).dim;
    const unbreak = breakSnapshots();
    await assert.rejects(brain.migrateEmbedDim(768, { model: 'm', version: '1' }));
    assert.equal((await brain.getEmbedMeta()).dim, dimBefore, 'the recorded dimension did not move');
    const res = await brain.migrateEmbedDim(768, { model: 'm', version: '1', snapshot: false, receipt: true });
    assert.equal(res.snapshot_id, null, 'CONTROL: opted out, the same call goes through the same broken directory');
    assert.equal((await brain.getEmbedMeta()).dim, 768);
    unbreak();
  } finally { await brain.close(); }
});
