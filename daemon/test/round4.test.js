/**
 * The five defects the cold read of !19 found, each with a control. No model and no native runtime: the embedder runs on a
 * stand-in for onnxruntime-node, so these are quick and run anywhere.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');

const { boot, freePort, waitServe, waitExit } = require('./_helpers');

const embed = require('../src/embed');
embed._testHooks.inThread = true;   // the stand-in is on this thread's require; the worker is embed-worker.test.js
const { tokenize } = require('../src/embed/tokenizer');
const { reconcileNose, recheckNose, MINILM_ID } = require('../src/nose');
const packed = require('../scripts/assert-packed');
const meta = require('../src/embed/model-meta');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'round4-'));
const quiet = () => {};
const STOCK = { model: MINILM_ID, dim: 384, version: '1' };

function fakeEmbed(version = '4') {
  const e = { EMBED_DIM: 768, EMBED_MODEL_ID: 'nomic-embed-text-v1.5', EMBED_VERSION: version, disabled: null };
  e.status = () => ({ ok: e.disabled === null, error: e.disabled });
  e.disable = (why) => { e.disabled = why; };
  return e;
}
function fakeBrain(m = STOCK, over = {}) {
  return {
    getEmbedMeta: async () => m,
    migrateEmbedDim: async () => 0,
    getAllMemories: async () => [],
    getMemoriesNeedingEmbedding: async () => [],
    close: async () => {},
    init: async () => {},
    ...over,
  };
}
function seeded() {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'brain'));
  fs.writeFileSync(path.join(dir, 'brain', 'data'), 'pretend memories');
  return dir;
}

test('1: every reconcile that does not finish switches the embedder off (CONTROL: migrated and current leave it on)', async () => {
  const fail = async () => { throw new Error('simulated'); };
  const cases = [
    ['not enough disk', fakeBrain(), { freeBytes: () => 0 }],
    ['no backup', fakeBrain(STOCK, { close: fail }), {}],
    ['re-dimension failed', fakeBrain(STOCK, { migrateEmbedDim: fail }), {}],
    ['getEmbedMeta failed', fakeBrain(STOCK, { getEmbedMeta: fail }), {}],
    ['kernel too old', fakeBrain(STOCK, { migrateEmbedDim: undefined }), {}],
  ];
  for (const [why, brain, over] of cases) {
    const e = fakeEmbed();
    const r = await reconcileNose(seeded(), { brain, embed: e, log: quiet, ...over });
    assert.equal(r.reason, why);
    assert.match(String(e.disabled), new RegExp(why), why);
  }
  const thrown = fakeEmbed();
  await assert.rejects(reconcileNose(seeded(), { brain: fakeBrain(), embed: thrown, log: (m) => { if (/Nose upgrade:/.test(m)) throw new Error('boom'); } }), /boom/);
  assert.match(String(thrown.disabled), /boom/);

  for (const m of [STOCK, { model: 'nomic-embed-text-v1.5', dim: 768, version: '4' }]) {
    const e = fakeEmbed();
    const r = await reconcileNose(seeded(), { brain: fakeBrain(m), embed: e, log: quiet });
    assert.ok(['migrated', 'current'].includes(r.action), r.action);
    assert.equal(e.disabled, null, r.action);
  }
});

test('1: after a rollback to a brain on another embedder it is switched off (CONTROL: on a matching brain it stays on)', async () => {
  const old = fakeEmbed();
  assert.equal((await recheckNose({ brain: fakeBrain(STOCK), embed: old })).action, 'disabled');
  assert.match(old.disabled, /MiniLM.*384/);
  const same = fakeEmbed();
  assert.equal((await recheckNose({ brain: fakeBrain({ model: 'nomic-embed-text-v1.5', dim: 768, version: '4' }), embed: same })).action, 'current');
  assert.equal(same.disabled, null);
});

test('3: the backup made just before the migration survives the prune when older versions sort after it', async () => {
  const dir = seeded();
  const older = ['brain.pre-nose-9-2020-01-01T00-00-00-000Z', 'brain.pre-nose-9-2021-01-01T00-00-00-000Z'];
  for (const n of older) fs.mkdirSync(path.join(dir, n));
  let atMigration;
  const brain = fakeBrain(STOCK, { migrateEmbedDim: async () => { atMigration = fs.readdirSync(dir).filter((n) => n.startsWith('brain.pre-nose-')).sort(); return 0; } });
  await reconcileNose(dir, { brain, embed: fakeEmbed('10'), log: quiet });
  assert.equal(atMigration.length, 2, atMigration.join(' '));
  assert.ok(atMigration.some((n) => n.startsWith('brain.pre-nose-10-')), `no fresh copy on disk: ${atMigration.join(' ')}`);
  assert.ok(atMigration.includes(older[1]), 'CONTROL: of the old ones the newer is kept');
});

test('4: waiting rows are counted, not loaded', async () => {
  const brain = fakeBrain(STOCK, {
    getAllMemories: async () => [{ filename: 'a.md' }],
    countMemoriesNeedingEmbedding: async () => 1,
    getMemoriesNeedingEmbedding: async () => { throw new Error('loaded the rows'); },
  });
  assert.equal((await reconcileNose(seeded(), { brain, embed: fakeEmbed(), log: quiet })).action, 'migrated');
});

test('4: reading in pieces gives the same tokens, the cut is said, and 16 MB costs no more than its start', () => {
  const unit = 'Héllo, 世界 wörld! (again) and。more\n';
  const one = tokenize(unit).tokens.slice(1, -1);
  const many = tokenize(unit.repeat(400), { maxLength: 8192 });
  assert.ok(unit.repeat(400).length > 3 * 4096, 'CONTROL: the text spans several pieces');
  assert.deepEqual(many.tokens.slice(1, -1), Array.from({ length: 400 }, () => one).flat().slice(0, 8190));
  assert.equal(tokenize('short').truncated, false);

  const blob = tokenize(`a ${'z'.repeat(20000)} b`);
  assert.deepEqual(blob.tokens, ['[CLS]', 'a', '[UNK]', 'b', '[SEP]']);
  assert.deepEqual(tokenize(`${'z'.repeat(4096)},${'z'.repeat(9000)}`).tokens, ['[CLS]', '[UNK]', ',', '[UNK]', '[SEP]']);

  const big = 'the kiln fires stoneware at noon. '.repeat(500000);
  const t0 = Date.now();
  const cut = tokenize(big, { maxLength: 2048 });
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
  assert.equal(cut.ids.length, 2048);
  assert.equal(cut.truncated, true);
  assert.deepEqual(embed.measure(big), { embedded_tokens: 2048, truncated: true });
});

test('5: disable releases the loaded session; waiting() counts embeds in hand', async () => {
  const load = Module._load;
  let released = 0, running = null;
  const session = {
    inputNames: [], outputNames: ['last_hidden_state'],
    run: async () => { if (running) await running; return {}; },
    release: async () => { released++; },
  };
  Module._load = function (request, ...rest) {
    if (request === 'onnxruntime-node') return { InferenceSession: { create: async () => session }, Tensor: class {} };
    return load.call(this, request, ...rest);
  };
  process.env.ELIFANT_MODEL_PATH = __filename;
  try {
    embed._reset();
    let finish;
    running = new Promise((r) => { finish = r; });
    const first = embed.embedText('one').catch((e) => e.message);
    const second = embed.embedText('two').catch((e) => e.message);
    assert.equal(embed.waiting(), 2);
    await new Promise((r) => setImmediate(r));
    embed.disable('switched off in a test');
    await new Promise((r) => setImmediate(r));
    assert.equal(released, 0, 'not while an inference is running on it');
    finish();
    await first;
    assert.equal(await second, 'switched off in a test', 'a queued embed does not run on a released session');
    await new Promise((r) => setImmediate(r));
    assert.equal(released, 1);
    assert.equal(embed.waiting(), 0);
  } finally {
    Module._load = load;
    delete process.env.ELIFANT_MODEL_PATH;
    embed._reset();
  }
});

test('5: assert-packed refuses a stray file under src/embed (CONTROL: the files that belong pass)', () => {
  const want = { path: `src/embed/${meta.MODEL_FILENAME}`, size: meta.SIZE_BYTES };
  const fine = [want, { path: 'src/embed/vocab.txt', size: 1 }, { path: 'src/embed/index.js', size: 1 }];
  assert.equal(packed.check(fine).path, want.path);
  for (const stray of [`src/embed/${meta.MODEL_FILENAME}.part`, 'src/embed/vocab.txt.bak']) {
    assert.throws(() => packed.check([...fine, { path: stray, size: 1 }]), /do not belong/, stray);
  }
});

test('5: a migration marker left by a daemon that died is cleared at boot', async () => {
  const dir = tmp();
  const marker = path.join(dir, 'elifantd.migrating');
  fs.writeFileSync(marker, JSON.stringify({ pid: 999999999, phase: 'nose-upgrade' }));
  const kids = [];
  const port = await freePort();
  try {
    assert.ok(fs.existsSync(marker), 'CONTROL: it is there before the boot');
    const child = boot(kids, dir, port, ['--no-nose']);
    await waitServe(child, port);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    for (const k of kids) k.kill('SIGTERM');
    for (const k of kids) await waitExit(k);
  }
});

test('5: git packs the vocabulary and tokenizer config byte for byte on every platform (CONTROL: another file is not marked)', () => {
  const root = path.join(__dirname, '..', '..');
  const attr = (f) => execFileSync('git', ['check-attr', 'text', '--', f], { cwd: root, encoding: 'utf8' }).trim().split(': ').pop();
  assert.equal(attr('daemon/src/embed/vocab.txt'), 'unset');
  assert.equal(attr('daemon/src/embed/tokenizer_config.json'), 'unset');
  assert.equal(attr('daemon/src/embed/index.js'), 'unspecified');
});
