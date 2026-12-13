/**
 * The embedder's memory bound (src/embed/index.js): one embed reads at most EMBED_MAX_TOKENS tokens, embeds never overlap,
 * and a cut is said. The native runtime is a stand-in here, so what is measured is what the model is HANDED; the last test
 * measures the real model's peak memory and is SKIPPED without it, never passed.
 *
 * Run with: node --test test/embed-bound.test.js   (from daemon/)
 */
'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');

const embed = require('../src/embed');
embed._testHooks.inThread = true;   // the stand-in is on this thread's require; the worker is embed-worker.test.js
const { tokenize } = require('../src/embed/tokenizer');

const REAL_MODEL = embed.modelPath();
const words = (n) => Array.from({ length: n }, (_, i) => `filler${i}`).join(' ');
const LONG = words(3000);

const realLoad = Module._load;
let savedPath, fed, running, mostAtOnce, failNext;
const fakeOrt = {
  Tensor: class { constructor(type, data, dims) { this.data = data; this.dims = dims; } },
  InferenceSession: {
    create: async () => ({
      inputNames: ['input_ids', 'attention_mask', 'token_type_ids'],
      outputNames: ['last_hidden_state'],
      run: async (feeds) => {
        const n = feeds.input_ids.dims[1];
        fed.push(n);
        running++; mostAtOnce = Math.max(mostAtOnce, running);
        await new Promise((r) => setTimeout(r, 15));
        running--;
        if (failNext) { failNext = false; throw new Error('stand-in inference failure'); }
        return { last_hidden_state: { data: new Float32Array(n * 768).fill(1) } };
      },
    }),
  },
};

beforeEach(() => {
  embed._reset();
  fed = []; running = 0; mostAtOnce = 0; failNext = false;
  savedPath = process.env.ELIFANT_MODEL_PATH;
  const dummy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bound-')), 'model.onnx');
  fs.writeFileSync(dummy, 'stand-in');
  process.env.ELIFANT_MODEL_PATH = dummy;
  Module._load = function (request, ...rest) { return request === 'onnxruntime-node' ? fakeOrt : realLoad.call(this, request, ...rest); };
});
afterEach(() => {
  Module._load = realLoad;
  if (savedPath === undefined) delete process.env.ELIFANT_MODEL_PATH; else process.env.ELIFANT_MODEL_PATH = savedPath;
  embed._reset();
});

test('an over-cap text is cut to the cap and measure() says so (control: a short one is whole)', async () => {
  assert.ok(tokenize(LONG).ids.length > embed.EMBED_MAX_TOKENS, 'the input really is over the cap');
  await embed.embedText(LONG);
  await embed.embedText('a short note');
  assert.equal(fed[0], embed.EMBED_MAX_TOKENS);
  assert.ok(fed[1] < 20, `got ${fed[1]}`);
  assert.deepEqual(embed.measure(LONG), { embedded_tokens: embed.EMBED_MAX_TOKENS, truncated: true });
  assert.deepEqual(embed.measure('a short note'), { embedded_tokens: fed[1], truncated: false });
});

test('embeds asked for at once run one at a time', async () => {
  await Promise.all([embed.embedText('one'), embed.embedText('two'), embed.embedText('three')]);
  assert.equal(fed.length, 3);
  assert.equal(mostAtOnce, 1);
});

test('a failed inference does not stop the queue', async () => {
  failNext = true;
  const [a, b] = await Promise.allSettled([embed.embedText('one'), embed.embedText('two')]);
  assert.equal(a.status, 'rejected');
  assert.equal(b.status, 'fulfilled');
});

test('over HTTP: the save result says a cut, /health says the cap (control: no claim before an embedder is up)', async () => {
  const { startDaemon } = require('./_inproc');
  const d = await startDaemon();
  try {
    const before = await d.json('/memory', 'POST', { filename: 'early.md', content: LONG });
    assert.deepEqual(before.json, { saved: 'early.md', length: LONG.length, trust_tier: 'tier-3-observed-external' });
    await embed.embedText('wake it');
    const long = await d.json('/memory', 'POST', { filename: 'long.md', content: LONG });
    assert.deepEqual(long.json, { saved: 'long.md', length: LONG.length, trust_tier: 'tier-3-observed-external', embedded_tokens: embed.EMBED_MAX_TOKENS, truncated: true });
    const short = await d.json('/memory', 'POST', { filename: 'short.md', content: 'the kiln fires at cone six' });
    assert.equal(short.json.truncated, false);
    assert.equal((await d.request('/health')).json.embedder.max_tokens, embed.EMBED_MAX_TOKENS);
  } finally { await d.close(); }
});

test('the real model: two over-cap embeds asked for at once peak under 2 GB',
  { skip: fs.existsSync(REAL_MODEL) ? false : 'the embedder model is not fetched (npm run fetch-model)' }, () => {
  const script = `
    const embed = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'embed'))});
    const long = Array.from({ length: 3000 }, (_, i) => 'filler' + i).join(' ');
    Promise.all([embed.embedText(long), embed.embedText(long)])
      .then(() => { console.log(JSON.stringify([process.resourceUsage().maxRSS, embed._childPeakKb()])); process.exit(0); })
      .catch((e) => { console.error(e.message); process.exit(1); });`;
  const env = { ...process.env };
  delete env.ELIFANT_MODEL_PATH;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env, timeout: 300000 });
  assert.equal(r.status, 0, r.stderr);
  // The model is in the embedder's child process, so the embedder's size is the two peaks together.
  const [own, child] = JSON.parse(r.stdout.trim().split('\n').pop()).map((kb) => Math.round(kb / 1024));
  console.log(`# peak RSS: this process ${own} MB, the embedder's child ${child} MB, together ${own + child} MB`);
  // CONTROL: the child's peak was really read. Without the model in it, it would be far under this.
  assert.ok(child > 100, `the child's peak RSS ${child} MB`);
  assert.ok(own + child < 2048, `peak RSS together ${own + child} MB`);
});
