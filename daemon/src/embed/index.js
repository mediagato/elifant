'use strict';
// Self-hosted sentence-embedding pipeline: the Nose. This file is the daemon's side of it: state, queue and bound. The
// tokenizer and the onnx session live in engine.js, which runs in one child process (host.js, worker.js), so the daemon
// keeps answering while it embeds and outlives a crash of the embedder.
//
// Bundles the quantized nomic-ai/nomic-embed-text-v1.5 ONNX model (int8) + the bert-base-uncased vocab locally; runs
// inference via onnxruntime-node directly; does WordPiece tokenization + mean-pool + L2-norm in pure JS. Output is a
// 768-dim Float32 vector. No network, no model download at run time, no transformers wrapper.
//
// LAZY, AND ALLOWED TO FAIL. Nothing here requires `onnxruntime-node` or opens the model until the first embed. A daemon
// whose embedder cannot load (the native module missing, the 137 MB model file absent) still starts: status() says why,
// the routes that need a vector answer 503, and nothing in the brain is touched. A failed load is REMEMBERED with its
// error text and is not retried in a loop; selfTest() is the one place a caller asks again. One failure does heal: a
// child process that ENDED (a crash, a kill, out of memory) is replaced by the first embed after a back-off, at most
// MAX_RESTARTS times an hour, and past that it stays off until the daemon is restarted.
//
// The Nose (v2): nomic-embed-text-v1.5 replaced the original MiniLM-L6 Nose because MiniLM lacked the world knowledge to
// connect a category query ("what music do I like") to a proper-noun memory ("the Grateful Dead") with no lexical
// overlap. nomic eliminates that decoy contamination.
//
// nomic specifics that MUST be right (getting them wrong = silently-wrong vectors):
//   - ASYMMETRIC TASK PREFIXES. nomic wants 'search_document: ' prepended to stored text and 'search_query: ' prepended
//     to queries. embedText takes a `kind` ('document' | 'query'); default 'document' (save/backfill path).
//   - POOLING is mean-pool + L2-norm (NO post-pool LayerNorm — verified to match the reference; LayerNorm made it diverge).
//   - 768 dimensions (was 384 for MiniLM).
//   - We LOWERCASE (bert-uncased do_lower_case). This is deliberate: it makes capture + recall case-invariant, so however
//     a human types ("Grateful Dead" / "grateful dead" / "GRATEFUL DEAD") the matches line up. nomic was trained
//     lowercase, so no proper-noun meaning is lost.
//
// Usage:
//   const { embedText } = require('./embed');
//   const docVec = await embedText('some memory text');            // document (default)
//   const qVec   = await embedText('what do I like?', 'query');    // query

const fs = require('node:fs');
const { tokenize } = require('./tokenizer');
const { embeddableText } = require('./embeddable');
const { MODEL_PATH } = require('./model-meta');
const { EMBED_DIM } = require('./engine');
const { startInThread, startChild } = require('./host');
const MODEL_NAME = 'nomic-ai/nomic-embed-text-v1.5 (int8, bundled)';
const EMBED_MODEL_ID = 'nomic-embed-text-v1.5';
// Recorded in brain_meta as the Nose identity, and a THIRD axis of it alongside model+dim — not just a model swap.
// '2' -> '3': the embedder itself is unchanged, but what gets HANDED to it changed (embeddableText() now strips
// capture-template scaffolding before embedding — see ./embeddable.js), which reshapes every vector in the brain just as
// surely as a model swap would. A version bump with no dim/model change still triggers the full re-dimension + backfill
// migration; migrateEmbedDim's DROP+ADD COLUMN is unconditional regardless of whether the new dim equals the old one, so
// this path was already safe for a same-dim bump.
// '3' -> '4': tokenizer.js's MAX_LEN went 512 -> 8192 (see its header comment) — every memory whose embeddable text ran
// past ~400-500 words was silently truncated before this and needs a real re-embed, not just new writes going forward.
// '4' means the bundled nomic int8 model with a 2,048-token cut (EMBED_MAX_TOKENS). The cut did not bump it: a text under
// the cut gets the same vector as before, and a bump would re-embed every brain for the sake of its long texts.
// The version is compared as an INTEGER (nose.js): '10' is newer than '4', which as strings it is not.
const EMBED_VERSION = '4';

const TASK_PREFIX = {
  document: 'search_document: ',
  query: 'search_query: ',
};

// THE MEMORY BOUND. The model reads up to 8192 tokens, but inference memory grows with the square of the length (attention):
// measured on a 14 GB machine, peak RSS 287 MB at 332 tokens, 639 MB at 1,530, 1.9 GB at 3,606, 7.2 GB (and 60 s) at 7,970,
// and two of those at once passed 12 GB. So one embed reads at most this many tokens, and embeds run one at a time. A longer
// text is cut here and SAID to be cut (measure(), the save result, /health): the 2026-08-15 bug was a cut at 512 that nobody
// was told about. Cutting was chosen over averaging windows, which would make a different kind of vector for long texts only.
const EMBED_MAX_TOKENS = 2048;

// 'unchecked' until something is tried; then 'ok', 'failed' (a load or inference error, remembered) or 'disabled' (the
// keyholder asked, or the brain is not ours to re-embed; nose.js sets the reason).
let _state = 'unchecked';
let _error = null;
let _hostPromise = null;
let _host = null;          // the running or loading engine (host.js)

// A child that ended: how long before the next embed may start another, by how many were started in the last hour.
const MAX_RESTARTS = 3;
const RESTART_WINDOW_MS = 3600 * 1000;
const BACKOFF_MS = [1000, 5000, 30000];
let _retryAt = null;       // set while the failure is a child that ended and may be replaced
let _restarts = [];        // when each replacement was started

// How long the child may hold one embed before the watchdog (host.js) kills it. This folder takes nothing from the daemon's config
// (it is copied alone in a test): the daemon hands the value in at start with setEmbedTimeoutMs(config.resolveEmbedTimeoutMs()).
let _embedTimeoutMs = 300 * 1000;
function setEmbedTimeoutMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`setEmbedTimeoutMs: ${ms} is not a number of milliseconds above 0`);
  _embedTimeoutMs = ms;
}

// TEST ONLY. inThread: run the engine in this thread. ortModule: what to require for onnxruntime-node. backoffMs, windowMs:
// stand-ins for the two above.
const _testHooks = { inThread: false, ortModule: null, backoffMs: null, windowMs: null, embedTimeoutMs: null };

// The model file. ELIFANT_MODEL_PATH is a TEST-ONLY override (the degraded-mode tests point it at a missing file);
// read at load time of a session, never cached across a reset.
function modelPath() { return process.env.ELIFANT_MODEL_PATH || MODEL_PATH; }

function _recentRestarts(now) {
  const window = _testHooks.windowMs === null ? RESTART_WINDOW_MS : _testHooks.windowMs;
  _restarts = _restarts.filter((t) => now - t < window);
  return _restarts.length;
}

function _fail(err) {
  if (_state === 'disabled') return new Error(_error);   // switched off while loading: the reason stands
  _state = 'failed';
  _error = (err && err.message) || String(err);
  _retryAt = null;
  _hostPromise = null;
  _host = null;
  if (err && err.died) {
    const used = _recentRestarts(Date.now());
    if (used >= MAX_RESTARTS) {
      _error += `. ${MAX_RESTARTS} new ones were started within an hour, so semantic search stays off until the daemon is restarted`;
    } else {
      const wait = (_testHooks.backoffMs || BACKOFF_MS)[used];
      _retryAt = Date.now() + wait;
      _error += `. The first embed after ${wait / 1000} s starts a new one (restart ${used + 1} of ${MAX_RESTARTS} in an hour)`;
    }
  }
  return new Error(_error);
}

/** True while the embedder is down only because its process ended and another may still be started. */
function mayRestart() { return _state === 'failed' && _retryAt !== null; }

function _getHost() {
  if (_state === 'disabled') return Promise.reject(new Error(_error || 'embedder disabled'));
  if (_state === 'failed') {
    if (_retryAt === null || Date.now() < _retryAt) return Promise.reject(new Error(_error));   // remembered
    _restarts.push(Date.now());
    _state = 'unchecked';
    _error = null;
    _retryAt = null;
  }
  if (!_hostPromise) {
    let host;
    try {
      const file = modelPath();
      if (!fs.existsSync(file)) {
        throw new Error(`the embedder model file is missing (${file}); run "npm run fetch-model" in the package folder`);
      }
      const opts = { modelFile: file, maxTokens: EMBED_MAX_TOKENS, ortModule: _testHooks.ortModule || 'onnxruntime-node' };
      const limit = _testHooks.embedTimeoutMs !== null ? _testHooks.embedTimeoutMs : _embedTimeoutMs;
      host = _testHooks.inThread ? startInThread(opts) : startChild(opts, (err) => { if (_host === host) _fail(err); }, limit);
    } catch (e) { return Promise.reject(_fail(e)); }
    _host = host;
    _hostPromise = host.ready.then(() => host, (e) => {
      if (_host !== host) throw new Error(_state === 'disabled' ? _error : e.message);   // dropped while loading
      throw _fail(e);
    });
  }
  return _hostPromise;
}

/**
 * How much of a text one embed reads, without embedding it.
 *
 * @returns {{embedded_tokens: number, truncated: boolean}}  tokens counted with the task prefix and the two special tokens
 */
function measure(text, kind = 'document') {
  const t = tokenize((TASK_PREFIX[kind] || TASK_PREFIX.document) + text, { maxLength: EMBED_MAX_TOKENS });
  return { embedded_tokens: t.ids.length, truncated: t.truncated };
}

// How many embeds are asked for and not finished. embed-on-save skips past MAX_WAITING (backfill.js); past QUEUE_MAX any
// caller is refused (code EMBEDDER_BUSY), so a flood cannot pile texts up behind one engine.
const MAX_WAITING = 4;
const QUEUE_MAX = 32;
let _waiting = 0;
function waiting() { return _waiting; }

// One inference at a time: the bound above is per embed, and it is the daemon's bound only if two never overlap.
let _queue = Promise.resolve();
function _oneAtATime(fn) {
  const run = _queue.then(fn);
  _queue = run.catch(() => {});
  return run;
}

/**
 * Embed a string into a 768-dim L2-normalized float vector via the nomic Nose. At most EMBED_MAX_TOKENS tokens are read.
 *
 * @param {string} text
 * @param {'document'|'query'} [kind='document']  nomic task prefix to prepend
 * @returns {Promise<number[]>}  768-dim vector
 */
async function embedText(text, kind = 'document') {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('embedText: text must be a non-empty string');
  }
  const prefix = TASK_PREFIX[kind] || TASK_PREFIX.document;
  if (_waiting >= QUEUE_MAX) {
    throw Object.assign(new Error(`the embedder is busy: ${_waiting} embeds are waiting`), { code: 'EMBEDDER_BUSY' });
  }

  _waiting++;
  try {
    const host = await _getHost();
    const vec = await _oneAtATime(async () => {
      if (_state === 'disabled') throw new Error(_error);   // the engine is gone, or about to be
      try { return await host.embed(prefix + text); }
      // onDeath has already recorded it, with what happens next: the caller gets that whole sentence.
      catch (e) { throw e.died && _state === 'failed' ? new Error(_error) : e; }
    });
    if (_state === 'unchecked') _state = 'ok';
    return vec;
  } finally { _waiting--; }
}

// Ask once, at boot: can this embedder embed? Loads the model, embeds a fixed sentence and checks the vector is the right
// length and a unit vector. A failure is remembered (status().error) and never thrown. Returns status().
async function selfTest() {
  if (_state === 'disabled') return status();
  try {
    // A selfTest after a remembered failure asks again: it is the one place a caller does.
    // It does not wait out a back-off, and a child it replaces still counts against the hour.
    if (_state === 'failed') {
      if (_retryAt !== null) _retryAt = 0;
      else { _state = 'unchecked'; _error = null; _drop(); }
    }
    const vec = await embedText('the embedder self test');
    let norm = 0;
    for (const x of vec) norm += x * x;
    if (vec.length !== EMBED_DIM || !vec.every(Number.isFinite) || Math.abs(Math.sqrt(norm) - 1) > 1e-3) {
      throw new Error(`self test: the vector is not a ${EMBED_DIM}-dim unit vector`);
    }
    _state = 'ok';
    _error = null;
  } catch (e) {
    if (_state !== 'failed') _fail(e);
  }
  return status();
}

/** { ok, model, dim, version, error }. `ok` is true only after something embedded; `error` says why it is not. */
function status() {
  return {
    ok: _state === 'ok',
    model: EMBED_MODEL_ID,
    dim: EMBED_DIM,
    version: EMBED_VERSION,
    error: _state === 'failed' || _state === 'disabled' ? _error : null,
  };
}

// End the engine and give the model's memory back: a child process is killed at once, whatever it is doing.
function _drop(why) {
  const held = _host;
  _hostPromise = null;
  _host = null;
  if (held) held.stop(why);
}

// Turn the embedder off for this run, with the reason status().error will show. Nothing is loaded.
function disable(reason) {
  _state = 'disabled';
  _error = String(reason || 'disabled');
  _retryAt = null;
  _drop(_error);
}

// The embedder belongs to the daemon that is running (elifant#70). A stop ends the engine, and refuses whatever still asks;
// the next start in this process begins again. A reason someone else gave is left alone.
const STOPPED = 'the daemon has stopped';
function shutdown() { disable(STOPPED); }
function startOver() { if (_state === 'disabled' && _error === STOPPED) { _state = 'unchecked'; _error = null; } }

// Tests only: back to the state of a fresh process (a new engine, so a stand-in for its require is asked).
function _reset() { _drop('embedder reset'); _state = 'unchecked'; _error = null; _retryAt = null; _restarts = []; _queue = Promise.resolve(); }
function _child() { return _host && _host.child; }
function _childPeakKb() { return _host && _host.peakKb ? _host.peakKb() : 0; }

module.exports = {
  embedText,
  measure,
  EMBED_MAX_TOKENS,
  MAX_WAITING,
  QUEUE_MAX,
  waiting,
  embeddableText,
  selfTest,
  status,
  disable,
  shutdown,
  startOver,
  mayRestart,
  setEmbedTimeoutMs,
  MAX_RESTARTS,
  modelPath,
  _reset,
  _testHooks,
  _child,
  _childPeakKb,
  EMBED_DIM,
  MODEL_NAME,
  EMBED_MODEL_ID,
  EMBED_VERSION,
};
