/**
 * Nose reconcile tests (src/nose.js).
 *
 * This is the DESTRUCTIVE path — a model swap re-dimensions the vector column (drops vectors, keeps content). The
 * load-bearing invariants are "NEVER drop vectors without a backup" and, added with the daemon, "never touch vectors this
 * build did not make, and never when the embedder cannot rebuild them". These tests drive reconcileNose with a MOCK brain
 * (no real PGlite, no ports, no live brain touched) so the orchestration — and especially the guards — are pinned
 * deterministically. Every refusal has a control that proceeds for exactly one different reason.
 *
 * Ported from the product's nose-upgrade tests, adapted to the guards: the old fixtures used a made-up model name
 * ('minilm-old') that a brain labelled with anything unknown now (correctly) leaves alone, so they use the stock MiniLM
 * label on an empty brain instead, which is the case the migration exists for.
 *
 * Run with: node --test test/nose.test.js   (from daemon/)
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { reconcileNose, readMigrationMarker, migrationMarkerPath, writeMigrationMarker, clearMigrationMarker,
        dirSizeBytes, freeBytes, pruneBrainBackups, MINILM_ID } = require('../src/nose.js');

// The bundled embedder, as nose.js sees it. `status` is what selfTest left; `disable` is what a guard calls.
function makeEmbed({ ok = true, error = null, version = '4' } = {}) {
  const e = {
    EMBED_DIM: 768, EMBED_MODEL_ID: 'nomic-embed-text-v1.5', EMBED_VERSION: version,
    status: () => ({ ok, error }),
    disabled: null,
    disable(reason) { e.disabled = reason; },
  };
  return e;
}
const EMBED = makeEmbed();

// A mock kernel tracking the calls reconcileNose makes. `closeThrows` simulates a failure inside the backup block (close OR
// copy — both land in the same catch). `memories` live rows, of which `embedded` hold a vector.
function makeBrain(meta, { closeThrows = false, noNoseApi = false, memories = 0, embedded = 0, readThrows = false } = {}) {
  const calls = { getEmbedMeta: 0, close: 0, init: 0, migrate: null, read: 0 };
  const b = { calls };
  if (!noNoseApi) {
    b.getEmbedMeta = async () => { calls.getEmbedMeta++; return meta; };
    b.migrateEmbedDim = async (dim, opts) => { calls.migrate = { dim, opts }; return 7; };
  }
  b.getAllMemories = async () => {
    calls.read++;
    if (readThrows) throw new Error('simulated read failure');
    return Array.from({ length: memories }, (_, i) => ({ filename: `m${i}.md` }));
  };
  b.getMemoriesNeedingEmbedding = async (limit) => Array.from({ length: Math.min(limit, memories - embedded) }, (_, i) => ({ filename: `m${i}.md` }));
  b.close = async () => { calls.close++; if (closeThrows) throw new Error('simulated backup-block failure'); };
  b.init = async () => { calls.init++; };
  return b;
}

// What the kernel records at init for EVERY brain: the MiniLM label, 384, version '1'.
const STOCK = { model: MINILM_ID, dim: 384, version: '1' };
const MIGRATED = { dim: 768, opts: { model: 'nomic-embed-text-v1.5', version: '4' } };

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'nose-test-')); }
function seedBrainDir(dir) {
  const brainDir = path.join(dir, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.writeFileSync(path.join(brainDir, 'data'), 'pretend memories');
  return brainDir;
}
const quiet = () => {};

// ── the ported cases ──────────────────────────────────────────────────────

test('migrates: backs the brain dir up, then re-dimensions, when the Nose differs', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const brain = makeBrain(STOCK);

  const r = await reconcileNose(dir, { brain, embed: EMBED, log: quiet });

  assert.equal(r.action, 'migrated');
  assert.equal(brain.calls.close, 1, 'closed PGlite to snapshot the dir');
  assert.equal(brain.calls.init, 1, 'reopened the brain after the backup');
  const backups = fs.readdirSync(dir).filter((n) => n.startsWith('brain.pre-nose-4-'));
  assert.equal(backups.length, 1, 'exactly one pre-nose backup created (tagged with EMBED_VERSION)');
  assert.equal(fs.readFileSync(path.join(dir, backups[0], 'data'), 'utf8'), 'pretend memories', 'backup preserved content');
  assert.deepEqual(brain.calls.migrate, MIGRATED, 're-dimensioned to the new Nose');
});

test('self-protect: ABORTS the re-dimension when the pre-migration backup fails', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const brain = makeBrain(STOCK, { closeThrows: true }); // backup block throws
  let fatal = false;

  const r = await reconcileNose(dir, { brain, embed: EMBED, log: quiet, onReopenFatal: () => { fatal = true; } });

  assert.equal(r.action, 'aborted');
  assert.equal(brain.calls.migrate, null, 'migrateEmbedDim was NOT called — vectors preserved (the load-bearing invariant)');
  assert.equal(brain.calls.init, 1, 'still reopened the brain (never leaves it closed)');
  assert.equal(fatal, false, 'reopen succeeded, so the fatal handler was not invoked');
});

test('fatal: invokes onReopenFatal when the brain cannot be reopened after the backup close', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const brain = makeBrain(STOCK);
  brain.init = async () => { throw new Error('reopen failed'); }; // reopen blows up
  let fatalCtx = null;

  await reconcileNose(dir, { brain, embed: EMBED, log: quiet, onReopenFatal: (ctx) => { fatalCtx = ctx; } });

  assert.equal(fatalCtx, 'after the Nose-upgrade backup', 'fatal handler called with the reopen context');
  assert.equal(brain.calls.migrate, null, 'no migration against a brain that could not be reopened');
});

test('no-op when the Nose already matches the build', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  // All three legs: model, dim and version.
  const brain = makeBrain({ dim: 768, model: 'nomic-embed-text-v1.5', version: '4' });

  const r = await reconcileNose(dir, { brain, embed: EMBED, log: quiet });

  assert.equal(r.action, 'current');
  assert.equal(brain.calls.close, 0, 'nothing closed');
  assert.equal(brain.calls.migrate, null, 'nothing migrated');
});

test('migrates when dim+model match but the version is OLDER (pipeline-only change still re-embeds)', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const brain = makeBrain({ dim: 768, model: 'nomic-embed-text-v1.5', version: '3' }, { memories: 5, embedded: 5 }); // dim/model current, version stale

  const r = await reconcileNose(dir, { brain, embed: EMBED, log: quiet });

  assert.equal(r.action, 'migrated');
  assert.equal(brain.calls.close, 1, 'a version-only mismatch still triggers the backup+migrate path');
  assert.deepEqual(brain.calls.migrate, MIGRATED, 're-recorded under the current version even though dim/model were already right');
});

test('fresh brain (no dir on disk): re-dimensions directly, no backup/close', async () => {
  const dir = tmp(); // no brain/ subdir
  const brain = makeBrain(STOCK);

  await reconcileNose(dir, { brain, embed: EMBED, log: quiet });

  assert.equal(brain.calls.close, 0, 'nothing to back up on a fresh brain');
  assert.deepEqual(brain.calls.migrate, MIGRATED, 'still records the new Nose');
});

test('skips harmlessly on a kernel too old for the Nose API', async () => {
  const dir = tmp();
  const brain = makeBrain(null, { noNoseApi: true }); // no getEmbedMeta / migrateEmbedDim
  const r = await reconcileNose(dir, { brain, embed: EMBED, log: quiet }); // must not throw
  assert.equal(r.action, 'skipped');
  assert.equal(brain.calls.migrate, null);
});

// ── migration marker ────────────────────────────────────────────────────────
// The marker lets a watcher tell "memory upgrading" from "daemon failed" while the brain is closed for the (potentially
// multi-GB) backup.

test('migration marker: present (with our pid) DURING the upgrade, cleared AFTER', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const brain = makeBrain(STOCK);
  let seenMidUpgrade = null;
  const origMigrate = brain.migrateEmbedDim;
  brain.migrateEmbedDim = async (d, o) => { seenMidUpgrade = readMigrationMarker(dir); return origMigrate(d, o); };

  await reconcileNose(dir, { brain, embed: EMBED, log: quiet });

  assert.ok(seenMidUpgrade, 'marker present while the brain is being re-dimensioned');
  assert.equal(seenMidUpgrade.pid, process.pid, 'marker records the migrating process pid');
  assert.equal(seenMidUpgrade.phase, 'nose-upgrade');
  assert.equal(readMigrationMarker(dir), null, 'marker cleared once the upgrade completes');
});

test('migration marker: cleared even when the backup fails and the migration aborts', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const brain = makeBrain(STOCK, { closeThrows: true });

  await reconcileNose(dir, { brain, embed: EMBED, log: quiet, onReopenFatal: quiet });

  assert.equal(brain.calls.migrate, null, 'aborted — no migrate');
  assert.equal(readMigrationMarker(dir), null, 'marker still cleared on the abort path (finally)');
});

test('migration marker: never written on the no-op (Nose already current) path', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const brain = makeBrain({ dim: 768, model: 'nomic-embed-text-v1.5', version: '4' }); // matches EMBED

  await reconcileNose(dir, { brain, embed: EMBED, log: quiet });

  assert.equal(readMigrationMarker(dir), null, 'no marker when nothing migrates');
});

test('readMigrationMarker: round-trips, and rejects empty/garbage/no-pid', async () => {
  const dir = tmp();
  assert.equal(readMigrationMarker(dir), null, 'absent -> null');
  writeMigrationMarker(dir, { phase: 'x' });
  const m = readMigrationMarker(dir);
  assert.equal(m.pid, process.pid); assert.equal(m.phase, 'x');
  fs.writeFileSync(migrationMarkerPath(dir), 'not json');
  assert.equal(readMigrationMarker(dir), null, 'garbage -> null');
  fs.writeFileSync(migrationMarkerPath(dir), JSON.stringify({ startedAt: 'x' })); // no pid
  assert.equal(readMigrationMarker(dir), null, 'no pid -> null');
  clearMigrationMarker(dir);
  assert.equal(readMigrationMarker(dir), null, 'cleared -> null');
});

// ── disk precheck + retention ───────────────────────────────────────────────

test('disk precheck: ABORTS the upgrade (brain never closed) when the volume cannot hold a backup', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const brain = makeBrain(STOCK);
  let warned = '';
  // Inject a near-zero free-space probe so the precheck trips deterministically.
  await reconcileNose(dir, { brain, embed: EMBED, freeBytes: () => 1, log: (m) => { warned += m + '\n'; } });

  assert.equal(brain.calls.close, 0, 'brain NOT closed — abort happened before any copy');
  assert.equal(brain.calls.migrate, null, 'NOT re-dimensioned — vectors preserved');
  assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith('brain.pre-nose-')).length, 0, 'no backup written');
  assert.match(warned, /NOT ENOUGH DISK/, 'surfaced a clear out-of-disk message');
  assert.equal(readMigrationMarker(dir), null, 'marker cleared on the disk-abort path too');
});

test('disk precheck: proceeds when free space is unmeasurable (null) — never blocks on a check we cannot run', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const brain = makeBrain(STOCK);
  await reconcileNose(dir, { brain, embed: EMBED, freeBytes: () => null, log: quiet });
  assert.equal(brain.calls.close, 1, 'closed + backed up despite an unknown free-space figure');
  assert.deepEqual(brain.calls.migrate, MIGRATED);
});

test('retention: a fresh pre-nose backup prunes older ones down to the most-recent 2', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  // Two pre-existing pre-nose backups (older timestamps sort first).
  for (const ts of ['2020-01-01T00-00-00-000Z', '2021-01-01T00-00-00-000Z']) {
    fs.mkdirSync(path.join(dir, `brain.pre-nose-1-${ts}`), { recursive: true });
  }
  const brain = makeBrain(STOCK);
  await reconcileNose(dir, { brain, embed: EMBED, log: quiet });

  const left = fs.readdirSync(dir).filter((n) => n.startsWith('brain.pre-nose-')).sort();
  assert.equal(left.length, 2, 'kept exactly 2 (the new backup + the most-recent prior)');
  assert.ok(left.some((n) => n.startsWith('brain.pre-nose-4-')), 'the just-made backup is kept');
  assert.ok(!left.includes('brain.pre-nose-1-2020-01-01T00-00-00-000Z'), 'the oldest was pruned');
});

test('dirSizeBytes / freeBytes / pruneBrainBackups: unit behavior', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a'), Buffer.alloc(1000));
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'b'), Buffer.alloc(500));
  assert.equal(dirSizeBytes(dir), 1500, 'sums files recursively');
  const fb = freeBytes(dir);
  assert.ok(fb === null || fb > 0, 'free space is a positive number or null');
  for (const ts of ['t1', 't2', 't3']) fs.mkdirSync(path.join(dir, `brain.broken-${ts}`));
  pruneBrainBackups(dir, 'brain.broken-', 1);
  const broken = fs.readdirSync(dir).filter((n) => n.startsWith('brain.broken-'));
  assert.deepEqual(broken, ['brain.broken-t3'], 'kept only the most-recent 1');
});

// ── the guards (new with the daemon) ────────────────────────────────────────

test('guard 1: with the embedder down the reconcile is skipped and the brain is not even read (CONTROL: with it up, it migrates)', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const brain = makeBrain(STOCK);
  const down = makeEmbed({ ok: false, error: 'the embedder model file is missing' });
  let said = '';
  const r = await reconcileNose(dir, { brain, embed: down, log: (m) => { said += m; } });
  assert.equal(r.action, 'skipped');
  assert.match(said, /the embedder model file is missing/, 'the reason is logged');
  assert.equal(brain.calls.getEmbedMeta, 0, 'the brain meta was not even read');
  assert.equal(brain.calls.close, 0);
  assert.equal(brain.calls.migrate, null);
  assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith('brain.pre-nose-')).length, 0, 'no backup either: nothing was touched');
  assert.equal(readMigrationMarker(dir), null);

  const up = await reconcileNose(dir, { brain: makeBrain(STOCK), embed: EMBED, log: quiet });
  assert.equal(up.action, 'migrated', 'CONTROL: the same brain with the embedder up is reconciled');
});

test('guard 2: a brain whose model this build never shipped keeps its vectors and disables the embedder with the exact reason', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const foreign = { model: 'acme/their-model', dim: 512, version: '9' };
  const brain = makeBrain(foreign, { memories: 4, embedded: 4 });
  const embed = makeEmbed();
  const r = await reconcileNose(dir, { brain, embed, log: quiet });
  assert.equal(r.action, 'left-alone');
  assert.equal(embed.disabled, 'this brain was embedded with acme/their-model (dim 512); the bundled embedder is not applied. Start with --adopt-nose to re-embed it');
  assert.equal(brain.calls.migrate, null);
  assert.equal(brain.calls.close, 0);

  const adopted = makeBrain(foreign, { memories: 4, embedded: 4 });
  const ra = await reconcileNose(dir, { brain: adopted, embed: makeEmbed(), adopt: true, log: quiet });
  assert.equal(ra.action, 'migrated', 'CONTROL: with --adopt-nose the same brain is re-embedded, backup first');
  assert.equal(adopted.calls.close, 1);
  assert.deepEqual(adopted.calls.migrate, MIGRATED);
});

test('guard 2: the kernel\'s default MiniLM label proves nothing: vectors in the brain, or a dim the owner changed, make it foreign', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  // Labelled MiniLM/384 but HOLDING vectors (someone filled it with their own through the kernel).
  const holds = makeBrain(STOCK, { memories: 3, embedded: 2 });
  const e1 = makeEmbed();
  assert.equal((await reconcileNose(dir, { brain: holds, embed: e1, log: quiet })).action, 'left-alone');
  assert.match(e1.disabled, /embedded with Xenova\/all-MiniLM-L6-v2 \(dim 384\)/);
  assert.equal(holds.calls.migrate, null);

  // Labelled MiniLM, no vectors, but re-dimensioned by its owner.
  const redim = makeBrain({ model: MINILM_ID, dim: 768, version: '1' }, { memories: 3, embedded: 0 });
  assert.equal((await reconcileNose(dir, { brain: redim, embed: makeEmbed(), log: quiet })).action, 'left-alone', 'a re-dimensioned brain is foreign even with no vectors yet');
  assert.equal(redim.calls.migrate, null);

  // CONTROLS, one reason each: no vectors at all and dim 384 is adopted without asking, with content or without.
  const empty = makeBrain(STOCK, { memories: 0 });
  assert.equal((await reconcileNose(dir, { brain: empty, embed: makeEmbed(), log: quiet })).action, 'migrated');
  const contentOnly = makeBrain(STOCK, { memories: 3, embedded: 0 });
  assert.equal((await reconcileNose(dir, { brain: contentOnly, embed: makeEmbed(), log: quiet })).action, 'migrated', 'content with no vectors is ours to embed');
  // And with --adopt-nose the vector-holding brain is taken.
  const adopt = makeBrain(STOCK, { memories: 3, embedded: 2 });
  assert.equal((await reconcileNose(dir, { brain: adopt, embed: makeEmbed(), adopt: true, log: quiet })).action, 'migrated');
});

test('guard 2: a brain that cannot be read to decide is left alone, never assumed ours', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const brain = makeBrain(STOCK, { readThrows: true });
  const embed = makeEmbed();
  const r = await reconcileNose(dir, { brain, embed, log: quiet });
  assert.equal(r.action, 'left-alone');
  assert.match(embed.disabled, /could not be read/);
  assert.equal(brain.calls.migrate, null);
});

test('guard 3: only forward, compared as integers; a newer build\'s brain is left alone and --adopt-nose overrides', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const line = (version) => ({ model: 'nomic-embed-text-v1.5', dim: 768, version });
  // '10' is newer than '4'. As strings '10' < '4', which would have migrated: this is the test that fails if it did.
  const newer = makeBrain(line('10'), { memories: 3, embedded: 3 });
  const embed = makeEmbed({ version: '4' });
  const r = await reconcileNose(dir, { brain: newer, embed, log: quiet });
  assert.equal(r.action, 'left-alone');
  assert.match(embed.disabled, /embedded by a newer build/);
  assert.match(embed.disabled, /--adopt-nose/, 'the status error says how to override');
  assert.equal(newer.calls.migrate, null);
  assert.equal(newer.calls.close, 0);

  // CONTROLS: the older version moves forward ('3' < '4'; and '9' < '10' when the bundled one is '10'), the override takes the newer.
  assert.equal((await reconcileNose(dir, { brain: makeBrain(line('3'), { memories: 3, embedded: 3 }), embed: makeEmbed({ version: '4' }), log: quiet })).action, 'migrated');
  assert.equal((await reconcileNose(dir, { brain: makeBrain(line('9'), { memories: 3, embedded: 3 }), embed: makeEmbed({ version: '10' }), log: quiet })).action, 'migrated', 'as integers 9 < 10 (as strings it is not)');
  assert.equal((await reconcileNose(dir, { brain: makeBrain(line('10'), { memories: 3, embedded: 3 }), embed: makeEmbed({ version: '4' }), adopt: true, log: quiet })).action, 'migrated', '--adopt-nose overrides the forward-only rule too');
  // A version that is not an integer is not "older": it is unreadable, so foreign.
  const odd = makeBrain(line('v2'), { memories: 3, embedded: 3 });
  assert.equal((await reconcileNose(dir, { brain: odd, embed: makeEmbed(), log: quiet })).action, 'left-alone');
});

test('the migration never passes snapshot:false (the kernel\'s pre-action snapshot stays on), and onMigrated is told what the embedder is', async () => {
  const dir = tmp();
  seedBrainDir(dir);
  const brain = makeBrain(STOCK);
  let told = null;
  await reconcileNose(dir, { brain, embed: EMBED, log: quiet, onMigrated: (info) => { told = info; } });
  assert.deepEqual(Object.keys(brain.calls.migrate.opts).sort(), ['model', 'version'], 'no snapshot option is passed');
  assert.deepEqual(told, { model: 'nomic-embed-text-v1.5', dim: 768, version: '4' });
  // A recorder that throws does not undo a migration that happened.
  const r = await reconcileNose(dir, { brain: makeBrain(STOCK), embed: EMBED, log: quiet, onMigrated: () => { throw new Error('stamp unwritable'); } });
  assert.equal(r.action, 'migrated');
});
