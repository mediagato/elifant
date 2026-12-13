/**
 * The embedder loads lazily and fails soft (src/embed/index.js): nothing requires onnxruntime-node or opens the model before
 * the first embed, a failed load is remembered with its error text and is not retried in a loop, and status() always says
 * where it stands.
 *
 * Run with: node --test test/embed-lazy.test.js   (from daemon/)
 */
'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const embed = require('../src/embed');
embed._testHooks.inThread = true;   // the stand-in is on this thread's require; the worker is embed-worker.test.js

// Record every module request, so "nothing required onnxruntime-node" is something measured and not assumed.
const requested = [];
const realLoad = Module._load;
let savedPath;
beforeEach(() => {
  embed._reset();
  requested.length = 0;
  savedPath = process.env.ELIFANT_MODEL_PATH;
  Module._load = function (request, ...rest) { requested.push(request); return realLoad.call(this, request, ...rest); };
});
afterEach(() => {
  Module._load = realLoad;
  if (savedPath === undefined) delete process.env.ELIFANT_MODEL_PATH; else process.env.ELIFANT_MODEL_PATH = savedPath;
  embed._reset();
});

const missing = () => path.join(os.tmpdir(), `no-such-model-${process.pid}-${Date.now()}.onnx`);
const touchedOnnx = () => requested.some((r) => r === 'onnxruntime-node' || r.startsWith('onnxruntime-node/'));

test('requiring the module, asking its status and distilling text never touch onnxruntime-node or the model', () => {
  const fresh = require('../src/embed');
  fresh.status();
  fresh.embeddableText('# a title\n\nsome body text that is long enough');
  assert.equal(touchedOnnx(), false);
  assert.deepEqual(embed.status(), { ok: false, model: 'nomic-embed-text-v1.5', dim: 768, version: '4', error: null }, 'unchecked: not ok, and no error either');
});

test('a missing model file fails BEFORE onnxruntime-node is required, with a message that says what to do', async () => {
  process.env.ELIFANT_MODEL_PATH = missing();
  await assert.rejects(() => embed.embedText('hello'), /model file is missing .*npm run fetch-model/);
  assert.equal(touchedOnnx(), false, 'the native module was never asked for');
  const st = embed.status();
  assert.equal(st.ok, false);
  assert.match(st.error, /model file is missing/);
});

test('CONTROL: with a model file present the native module IS asked for (the spy can see it)', async () => {
  const dummy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lazy-')), 'model.onnx');
  fs.writeFileSync(dummy, 'not a model');
  process.env.ELIFANT_MODEL_PATH = dummy;
  await assert.rejects(() => embed.embedText('hello'));    // it cannot load a dummy: either the module or the model is refused
  assert.equal(touchedOnnx(), true, 'now the require happened, so the "false" above means something');
  assert.equal(embed.status().ok, false);
  assert.ok(embed.status().error, 'and it says why');
});

test('a native runtime that will not load is a status error that says what to do, with the loader\'s own text after it', async () => {
  const dummy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lazy-')), 'model.onnx');
  fs.writeFileSync(dummy, 'not a model');                       // the model file exists: the failure must be the runtime's
  process.env.ELIFANT_MODEL_PATH = dummy;
  Module._load = function (request, ...rest) {                   // stand-in: the require of the native module throws, as on a Linux x64 install that dropped it
    requested.push(request);
    if (request === 'onnxruntime-node') { const e = new Error("Cannot find module 'onnxruntime-node'"); e.code = 'MODULE_NOT_FOUND'; throw e; }
    return realLoad.call(this, request, ...rest);
  };
  await assert.rejects(() => embed.embedText('hello'), (e) => {
    assert.match(e.message, /native runtime \(onnxruntime-node\) is not installed or will not load/);
    assert.match(e.message, /ONNXRUNTIME_NODE_INSTALL_CUDA=skip/, 'the remedy');
    assert.match(e.message, /Linux x64/);
    assert.match(e.message, /runs without semantic search/, 'what it costs meanwhile');
    assert.match(e.message, /Loader said: Cannot find module 'onnxruntime-node'$/, 'the loader\'s own text is kept, after the remedy');
    return true;
  });
  const st = embed.status();
  assert.equal(st.ok, false);
  assert.match(st.error, /ONNXRUNTIME_NODE_INSTALL_CUDA=skip/);
  // CONTROL: the missing-model-file message does not carry the runtime's remedy (the two failures are told apart)
  embed._reset();
  process.env.ELIFANT_MODEL_PATH = missing();
  await assert.rejects(() => embed.embedText('hello'), (e) => /model file is missing/.test(e.message) && !/ONNXRUNTIME_NODE_INSTALL_CUDA/.test(e.message));
});

test('a failed load is remembered and NOT retried in a loop; selfTest is the one place that asks again', async () => {
  const file = missing();
  process.env.ELIFANT_MODEL_PATH = file;
  const realExists = fs.existsSync;
  let looks = 0;
  fs.existsSync = (p) => { if (p === file) looks++; return realExists(p); };
  try {
    await assert.rejects(() => embed.embedText('one'), /model file is missing/);
    assert.equal(looks, 1);
    for (let i = 0; i < 5; i++) await assert.rejects(() => embed.embedText('again'), /model file is missing/);
    assert.equal(looks, 1, 'five more calls never looked at the disk again');
    fs.writeFileSync(file, 'now there is a file');       // the file appears; the remembered failure still stands
    await assert.rejects(() => embed.embedText('still'), /model file is missing/);
    assert.equal(looks, 1);
    const st = await embed.selfTest();                    // the one place that asks again
    assert.ok(looks >= 2, 'selfTest looked again');
    assert.equal(st.ok, false);
    assert.doesNotMatch(st.error, /model file is missing/, 'and it got further than before (the file is there now, though it is not a model)');
  } finally { fs.existsSync = realExists; try { fs.unlinkSync(file); } catch {} }
});

test('disable() turns it off with the given reason, nothing is loaded, and selfTest leaves it off', async () => {
  embed.disable('switched off for this run');
  assert.deepEqual(embed.status(), { ok: false, model: 'nomic-embed-text-v1.5', dim: 768, version: '4', error: 'switched off for this run' });
  await assert.rejects(() => embed.embedText('x'), /switched off for this run/);
  const st = await embed.selfTest();
  assert.equal(st.ok, false);
  assert.equal(st.error, 'switched off for this run');
  assert.equal(touchedOnnx(), false);
});

test('embedText rejects an empty or non-string text without touching the embedder', async () => {
  for (const bad of ['', '   ', null, undefined, 7]) await assert.rejects(() => embed.embedText(bad), /non-empty string/);
  assert.equal(embed.status().error, null, 'a bad argument is not an embedder failure');
});
