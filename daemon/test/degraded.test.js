/**
 * The daemon without an embedder (D4): it starts, says why, saves, answers what it still can, and NEVER changes a vector.
 *
 * The product's daemon would not boot at all without its embedder (the API module required it at load, and that needs a
 * native module and a 137 MB model). A public daemon has to start anyway, and it must never destroy a brain's vectors on
 * the way. Each refusal below has a control that proceeds for exactly one different reason.
 *
 * Needs the real model (`npm run fetch-model`) only for the tests marked so; those are SKIPPED without it, never passed.
 *
 * Run with: node --test test/degraded.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { startDaemon, brain } = require('./_inproc');
const { tmp, freePort, boot, waitServe, waitExit, tail } = require('./_helpers');
const embed = require('../src/embed');
const { reconcileNose } = require('../src/nose');

const TOOL = path.join(__dirname, '_brain-tool.js');
const HAS_MODEL = fs.existsSync(embed.modelPath());
const NO_MODEL = { skip: HAS_MODEL ? false : 'the embedder model is not fetched (npm run fetch-model)' };
const axis384 = (i) => { const v = new Array(384).fill(0); v[i] = 1; return v; };

function req(port, p, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, agent: false,
      headers: body === undefined ? {} : { 'content-type': 'application/json' } }, (res) => {
      let t = ''; res.on('data', (c) => (t += c));
      res.on('end', () => { let json; try { json = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json, text: t }); });
    });
    r.on('error', reject); r.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const tool = (mode, dir) => {
  const r = spawnSync(process.execPath, [TOOL, mode, dir], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

const kids = [];
const dirs = [];
after(async () => {
  for (const k of kids) { try { k.kill('SIGTERM'); await waitExit(k, 10000); } catch {} }
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

// Boot the REAL daemon on a brain made by the helper (vectors in it), with the given flags and environment.
async function bootOn(dir, args, env = {}) {
  const port = await freePort();
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  let child;
  try { child = boot(kids, dir, port, ['--adopt-brain', ...args]); }
  finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  assert.ok(await waitServe(child, port), 'the daemon came up' + tail(child));
  return { child, port };
}
async function stop(child) { child.kill('SIGTERM'); await waitExit(child, 20000); }

// ── a real daemon, embedder off ─────────────────────────────────────────────

test('booted with --no-nose: health is ok, embedder.ok is false, a save works, /embed is 503, a search with queryEmbedding works, words still find it', async () => {
  const dir = tmp('elifantd-nonose-'); dirs.push(dir);
  tool('make', dir);
  const { child, port } = await bootOn(dir, ['--no-nose']);
  try {
    const h = await req(port, '/health');
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);
    assert.equal(h.json.embedder.ok, false);
    assert.match(h.json.embedder.error, /--no-nose/);

    const saved = await req(port, '/memory', { method: 'POST', body: { filename: 'kiln.md', content: 'I fire stoneware to cone 6 in an electric kiln' } });
    assert.equal(saved.status, 200, saved.text);

    const emb = await req(port, '/embed', { method: 'POST', body: { text: 'hello' } });
    assert.equal(emb.status, 503);
    assert.match(emb.json.error, /^embedder unavailable: /);

    const byVector = await req(port, '/memories/search', { method: 'POST', body: { queryEmbedding: axis384(1), k: 1 } });
    assert.equal(byVector.status, 200, byVector.text);
    assert.equal(byVector.json.hits[0].filename, 'b.md', 'the vector the caller made finds the memory that holds it');
    assert.equal(byVector.json.degraded, undefined, 'a vector search is not degraded');

    const byWords = await req(port, '/memories/search', { method: 'POST', body: { query: 'stoneware kiln' } });
    assert.equal(byWords.status, 200, byWords.text);
    assert.equal(byWords.json.degraded, 'lexical-only');
    assert.match(byWords.json.reason, /--no-nose/);
    assert.equal(byWords.json.hits[0].filename, 'kiln.md', 'a word search finds the memory saved with no vector');
    assert.equal(byWords.json.hits[0].lexical, true);

    // CONTROL: the harness can fail. Neither a query nor a vector is a plain 400.
    assert.equal((await req(port, '/memories/search', { method: 'POST', body: {} })).status, 400);
  } finally { await stop(child); }
});

test('booted with the model file missing: the same, and the brain\'s embed meta and vectors are untouched', async () => {
  const dir = tmp('elifantd-nomodel-'); dirs.push(dir);
  tool('make', dir);
  const before = tool('read', dir);
  const { child, port } = await bootOn(dir, [], { ELIFANT_MODEL_PATH: path.join(dir, 'no-such-model.onnx') });
  try {
    const h = await req(port, '/health');
    assert.equal(h.json.ok, true);
    assert.equal(h.json.embedder.ok, false);
    assert.match(h.json.embedder.error, /model file is missing/);
    assert.equal((await req(port, '/memory', { method: 'POST', body: { filename: 'x.md', content: 'saved while degraded' } })).status, 200);
    assert.equal((await req(port, '/embed', { method: 'POST', body: { text: 'hi' } })).status, 503);
    assert.equal((await req(port, '/memories/search', { method: 'POST', body: { queryEmbedding: axis384(2), k: 1 } })).json.hits[0].filename, 'c.md');
  } finally { await stop(child); }
  const afterRun = JSON.parse(tool('read', dir));
  const was = JSON.parse(before);
  assert.deepEqual(afterRun.meta, was.meta, 'the recorded embedder identity is exactly what it was');
  assert.deepEqual(afterRun.hits, was.hits, 'every vector still finds its memory at distance 0');
  assert.equal(afterRun.needing, was.needing + 1, 'only the memory saved while degraded waits for a vector; the other three kept theirs');
  assert.equal(was.meta.dim, 384, 'CONTROL: the brain really was the stock 384-dim one, so "untouched" is not "never had vectors"');
  assert.ok(was.hits.every((h) => h[1] === '0.000000'), 'CONTROL: and each of its three vectors found itself');
});

test('with the model present the same kind of brain is reconciled (CONTROL for the two above)', NO_MODEL, async () => {
  const dir = tmp('elifantd-withmodel-'); dirs.push(dir);
  // Content with NO vectors, labelled with the kernel's default: ours to embed without asking.
  const make = spawnSync(process.execPath, ['-e', `const b=require('@mediagato/elifant');(async()=>{await b.init(${JSON.stringify(dir)});await b.setMemory('p.md','I fire stoneware to cone 6 in an electric kiln','t');await b.close();})()`], { encoding: 'utf8' });
  assert.equal(make.status, 0, make.stderr);
  const { child, port } = await bootOn(dir, []);
  try {
    const h = await req(port, '/health');
    assert.equal(h.json.embedder.ok, true, JSON.stringify(h.json.embedder));
    const deadline = Date.now() + 120000;
    let hits;
    while (Date.now() < deadline) {
      hits = (await req(port, '/memories/search', { method: 'POST', body: { query: 'pottery oven temperature', k: 1 } })).json;
      if (hits && hits.hits && hits.hits[0] && hits.hits[0].filename === 'p.md' && !hits.degraded) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(hits.hits[0].filename, 'p.md', 'the backfill embedded it and a different-words query finds it');
  } finally { await stop(child); }
  const meta = JSON.parse(tool('read', dir)).meta;
  assert.deepEqual([meta.model, meta.dim, meta.version], ['nomic-embed-text-v1.5', 768, '4']);
});

test('with the model present, a stock-labelled brain that holds vectors survives a daemon boot untouched; with --adopt-nose it is re-embedded', NO_MODEL, async () => {
  // The amendment's exact case: built by the kernel alone, vectors written with setMemoryEmbedding (tool 'make'), the label
  // never touched, so it reads as stock. The embedder is up here, so the only thing between these vectors and a drop is guard 2.
  const dir = tmp('elifantd-stockvec-'); dirs.push(dir);
  tool('make', dir);
  const before = JSON.parse(tool('read', dir));
  const first = await bootOn(dir, []);
  try {
    const h = await req(first.port, '/health');
    assert.equal(h.json.embedder.ok, false, 'the embedder is held off for this run');
    assert.match(h.json.embedder.error, /^this brain was embedded with Xenova\/all-MiniLM-L6-v2 \(dim 384\).*--adopt-nose/);
  } finally { await stop(first.child); }
  const kept = JSON.parse(tool('read', dir));
  assert.deepEqual(kept, before, 'meta, vector count and every vector are exactly as they were');

  // CONTROL: the same brain with --adopt-nose is re-embedded.
  const second = await bootOn(dir, ['--adopt-nose']);
  try {
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      const h = await req(second.port, '/health');
      if (h.json.embedder.ok) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal((await req(second.port, '/health')).json.embedder.ok, true);
    // The embedder is up before the backfill has run, and the daemon answers while it runs: wait for the backfill to say it
    // is over before stopping. Its log line, not a second process opening the brain the daemon still holds.
    const over = /backfill (complete: [1-9]\d* embedded|aborting)/;
    while (Date.now() < deadline && !over.test(second.child._stderr)) await new Promise((r) => setTimeout(r, 500));
    assert.match(second.child._stderr, over, 'the backfill finished' + tail(second.child));
  } finally { await stop(second.child); }
  const after = JSON.parse(tool('read', dir));
  assert.deepEqual([after.meta.model, after.meta.dim, after.meta.version], ['nomic-embed-text-v1.5', 768, '4']);
  assert.equal(after.needing, 0, 'the backfill re-embedded all three');
});

// ── the reconcile on a real kernel brain (the embedder is faked ok; the guards are about the BRAIN) ───────

function fakeEmbed() {
  const e = { EMBED_DIM: 768, EMBED_MODEL_ID: 'nomic-embed-text-v1.5', EMBED_VERSION: '4', status: () => ({ ok: true, error: null }), disabled: null, disable(r) { e.disabled = r; } };
  return e;
}

test('a brain labelled with the kernel\'s default model that holds vectors keeps them; with --adopt-nose they are dropped for re-embedding (real kernel)', async () => {
  const dir = tmp('elifantd-foreign-'); dirs.push(dir);
  await brain.init(dir);
  try {
    // Built by the kernel alone: vectors written with setMemoryEmbedding, the label never touched. It reads as stock.
    for (let i = 0; i < 3; i++) {
      await brain.setMemory(`f${i}.md`, `foreign vector memory ${i}`, 'test');
      await brain.setMemoryEmbedding(`f${i}.md`, axis384(i));
    }
    const meta0 = await brain.getEmbedMeta();
    assert.deepEqual([meta0.model, meta0.dim], ['Xenova/all-MiniLM-L6-v2', 384], 'it really does read as stock');

    const e1 = fakeEmbed();
    const r = await reconcileNose(dir, { brain, embed: e1, log: () => {} });
    assert.equal(r.action, 'left-alone');
    assert.match(e1.disabled, /^this brain was embedded with Xenova\/all-MiniLM-L6-v2 \(dim 384\)/);
    assert.deepEqual(await brain.getEmbedMeta(), meta0, 'the meta is unchanged');
    assert.equal((await brain.getMemoriesNeedingEmbedding(10)).length, 0, 'every vector survived');
    assert.equal((await brain.searchMemories({ queryEmbedding: axis384(1), queryText: null, k: 1 }))[0].filename, 'f1.md');

    // CONTROL: the same brain with --adopt-nose is re-embedded: backup, then the vectors are dropped to be rebuilt.
    const e2 = fakeEmbed();
    const ra = await reconcileNose(dir, { brain, embed: e2, adopt: true, log: () => {} });
    assert.equal(ra.action, 'migrated');
    assert.equal(e2.disabled, null);
    const meta1 = await brain.getEmbedMeta();
    assert.deepEqual([meta1.model, meta1.dim, meta1.version], ['nomic-embed-text-v1.5', 768, '4']);
    assert.equal((await brain.getMemoriesNeedingEmbedding(10)).length, 3, 'now all three wait for a vector');
    assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('brain.pre-nose-4-')), 'and a copy of the brain was taken first');
    assert.equal((await brain.getMemory('f1.md')).content, 'foreign vector memory 1', 'content is never touched');
  } finally { try { await brain.close(); } catch {} }
});

// ── the routes' degraded contract (in process) ──────────────────────────────

test('with the embedder down: words get a lexical answer, a missing kernel capability is a 503, and relevance is tagged by tier', async () => {
  const d = await startDaemon();
  embed.disable('test: embedder off');
  try {
    assert.equal((await d.json('/memory', 'POST', { filename: 'kiln.md', content: 'I fire stoneware to cone 6 in an electric kiln' })).status, 200);

    const words = await d.json('/memories/search', 'POST', { query: 'stoneware kiln' });
    assert.equal(words.status, 200, words.text);
    assert.equal(words.json.degraded, 'lexical-only');
    assert.equal(words.json.reason, 'test: embedder off');
    assert.equal(words.json.hits[0].filename, 'kiln.md');

    const strict = await d.json('/memories/search', 'POST', { query: 'stoneware kiln', tier: 'strict' });
    const loose = await d.json('/memories/search', 'POST', { query: 'stoneware kiln', tier: 'loose' });
    assert.equal(strict.json.hits[0].relevant, false, 'a word match alone is never relevant enough for ambient use');
    assert.equal(loose.json.hits[0].relevant, true, 'CONTROL: and it is for a keyholder\'s own search');
    assert.equal(strict.json.degraded, 'lexical-only');

    // A kernel without the text-only search: 503 with the reason, the same shape /embed uses.
    const had = brain.SEARCH_TEXT_ONLY;
    brain.SEARCH_TEXT_ONLY = undefined;
    try {
      const no = await d.json('/memories/search', 'POST', { query: 'stoneware kiln' });
      assert.equal(no.status, 503);
      assert.deepEqual(no.json, { error: 'embedder unavailable: test: embedder off' });
    } finally { brain.SEARCH_TEXT_ONLY = had; }
    assert.equal((await d.json('/memories/search', 'POST', { query: 'stoneware kiln' })).status, 200, 'CONTROL: restored, it answers again');

    const e = await d.json('/embed', 'POST', { text: 'x' });
    assert.equal(e.status, 503);
    assert.deepEqual(e.json, { error: 'embedder unavailable: test: embedder off' });

    // A vector the caller made still works with the embedder down; an empty query is not a word search.
    assert.equal((await d.json('/memories/search', 'POST', { queryEmbedding: axis384(0), k: 1 })).status, 200);
    assert.equal((await d.json('/memories/search', 'POST', { query: '   ' })).status, 503, 'whitespace is not a search');

    const h = await d.request('/health');
    assert.deepEqual(h.json.embedder, { ok: false, model: 'nomic-embed-text-v1.5', dim: 768, version: '4', error: 'test: embedder off', max_tokens: 2048 });
  } finally { embed._reset(); await d.close(); }
});

test('with the native runtime missing, /health says what to do about it (a stand-in makes the require throw)', async () => {
  const Module = require('node:module');
  const dummy = path.join(tmp('elifantd-nonative-'), 'model.onnx');
  fs.writeFileSync(dummy, 'not a model');
  dirs.push(path.dirname(dummy));
  const realLoad = Module._load;
  const keep = process.env.ELIFANT_MODEL_PATH;
  process.env.ELIFANT_MODEL_PATH = dummy;
  Module._load = function (request, ...rest) {
    if (request === 'onnxruntime-node') throw new Error("Cannot find module 'onnxruntime-node'");
    return realLoad.call(this, request, ...rest);
  };
  embed._reset();
  embed._testHooks.inThread = true;
  const d = await startDaemon();
  try {
    const st = await embed.selfTest();
    assert.equal(st.ok, false);
    const h = await d.request('/health');
    assert.equal(h.json.ok, true, 'the daemon is up without its embedder');
    assert.equal(h.json.embedder.ok, false);
    assert.match(h.json.embedder.error, /ONNXRUNTIME_NODE_INSTALL_CUDA=skip/, 'the remedy is in /health');
    assert.match(h.json.embedder.error, /Loader said: Cannot find module/);
    const emb = await d.json('/embed', 'POST', { text: 'hi' });
    assert.equal(emb.status, 503);
    assert.match(emb.json.error, /^embedder unavailable: the native runtime/);
  } finally {
    Module._load = realLoad;
    if (keep === undefined) delete process.env.ELIFANT_MODEL_PATH; else process.env.ELIFANT_MODEL_PATH = keep;
    embed._testHooks.inThread = false;
    embed._reset();
    await d.close();
  }
});

test('with the real model: save "I fire stoneware to cone 6 in an electric kiln", search "pottery oven temperature", that row is the top hit', NO_MODEL, async () => {
  const d = await startDaemon();
  try {
    const st = await embed.selfTest();
    assert.equal(st.ok, true, st.error);
    // What main() does before it serves: reconcile the brain to this embedder. A bare in-process daemon has a fresh 384-dimension
    // brain, which refuses this model's 768-dimension vectors until it is migrated (this test had no such step, and so never ran
    // for real: embed-on-save failed with "expected 384 dimensions, not 768" and the search found nothing).
    const rc = await reconcileNose(d.dir, { brain, embed, log: () => {} });
    assert.equal(rc.action, 'migrated', JSON.stringify(rc));
    // The hook the daemon installs in main(): embed on save.
    const { embedOnSave } = require('../src/backfill');
    const cfg = require('../src/config');
    cfg.configure({ hooks: { onMemorySaved: embedOnSave } });
    await d.json('/memory', 'POST', { filename: 'kiln.md', content: 'I fire stoneware to cone 6 in an electric kiln' });
    await d.json('/memory', 'POST', { filename: 'other.md', content: 'The garden tomatoes are ripening early this year' });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && (await brain.getMemoriesNeedingEmbedding(10)).length) await new Promise((r) => setTimeout(r, 200));
    const res = await d.json('/memories/search', 'POST', { query: 'pottery oven temperature', k: 2 });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.degraded, undefined);
    assert.equal(res.json.hits[0].filename, 'kiln.md');
  } finally { await d.close(); }
});
