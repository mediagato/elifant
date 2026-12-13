'use strict';
// The tokenizer and the onnx session: everything of an embed that holds a thread. worker.js runs this in the embedder's
// child process (elifant#48); the tests that stand in for onnxruntime-node run it in their own thread.

const { tokenize } = require('./tokenizer');

const EMBED_DIM = 768;

// What status().error says when the native runtime will not load, and what to do about it. The common cause is real: on Linux x64 the
// runtime's own install script tries to download GPU libraries from GitHub; when that fails (it currently answers 404) the script
// throws, npm drops the OPTIONAL package, and `npm install` still exits 0, so the daemon installs without its embedder and nothing says so
// until now. The loader's own text follows, after "Loader said:".
const NATIVE_MISSING = 'the native runtime (onnxruntime-node) is not installed or will not load on this machine, so the daemon runs without semantic search '
  + 'until it does. On Linux x64 install it with ONNXRUNTIME_NODE_INSTALL_CUDA=skip set in the environment during `npm install` '
  + '(its install script otherwise tries to download GPU libraries from GitHub, and an install that cannot fetch them silently drops the package). '
  + 'Loader said: ';

/**
 * @param {object} opts
 * @param {string} opts.modelFile
 * @param {number} opts.maxTokens
 * @param {() => object} opts.loadOrt  returns the onnxruntime-node module, or throws
 * @returns {Promise<{embed: (text: string) => Promise<number[]>, release: () => Promise<void>}>}  text already carries its task prefix
 */
async function createEngine({ modelFile, maxTokens, loadOrt }) {
  let ort;
  try { ort = loadOrt(); }
  catch (e) { throw new Error(NATIVE_MISSING + ((e && e.message) || e)); }
  const session = await ort.InferenceSession.create(modelFile, { executionProviders: ['cpu'], graphOptimizationLevel: 'all' });
  return {
    embed: (text) => {
      const { ids, attentionMask } = tokenize(text, { maxLength: maxTokens });
      return _infer(ort, session, ids, attentionMask);
    },
    release: async () => { if (typeof session.release === 'function') await session.release(); },
  };
}

async function _infer(ort, session, ids, attentionMask) {
  const seqLen = ids.length;

  const inputIds = new BigInt64Array(ids.map((v) => BigInt(v)));
  const attMask = new BigInt64Array(attentionMask.map((v) => BigInt(v)));
  const tokenTypeIds = new BigInt64Array(seqLen); // all zeros (single sentence)

  // Build only the inputs the model declares (nomic + MiniLM both want all three, but stay defensive against export
  // variation).
  const tensors = {
    input_ids: new ort.Tensor('int64', inputIds, [1, seqLen]),
    attention_mask: new ort.Tensor('int64', attMask, [1, seqLen]),
    token_type_ids: new ort.Tensor('int64', tokenTypeIds, [1, seqLen]),
  };
  const feeds = {};
  for (const name of session.inputNames) {
    if (tensors[name]) feeds[name] = tensors[name];
  }

  const results = await session.run(feeds);
  const hidden = results.last_hidden_state || results[session.outputNames[0]];
  if (!hidden) {
    const keys = Object.keys(results).join(', ');
    throw new Error(`embedText: expected 'last_hidden_state' output, got: ${keys}`);
  }

  const data = hidden.data;
  if (data.length !== seqLen * EMBED_DIM) {
    throw new Error(`embedText: expected ${seqLen * EMBED_DIM} floats, got ${data.length}`);
  }

  // Mean-pool across seqLen weighted by attentionMask, then L2-normalize.
  const pooled = new Float32Array(EMBED_DIM);
  let totalMask = 0;
  for (let i = 0; i < seqLen; i++) {
    if (attentionMask[i] === 1) {
      totalMask++;
      const base = i * EMBED_DIM;
      for (let j = 0; j < EMBED_DIM; j++) {
        pooled[j] += data[base + j];
      }
    }
  }
  if (totalMask === 0) {
    throw new Error('embedText: zero attention mask sum');
  }
  for (let j = 0; j < EMBED_DIM; j++) {
    pooled[j] /= totalMask;
  }

  let norm = 0;
  for (let j = 0; j < EMBED_DIM; j++) norm += pooled[j] * pooled[j];
  norm = Math.sqrt(norm);
  if (norm === 0) {
    throw new Error('embedText: zero-norm vector after pooling');
  }
  const out = new Array(EMBED_DIM);
  for (let j = 0; j < EMBED_DIM; j++) out[j] = pooled[j] / norm;
  return out;
}

module.exports = { createEngine, EMBED_DIM };
