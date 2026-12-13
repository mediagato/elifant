'use strict';
/**
 * Embedding the memories that have no vector yet: on save (the onMemorySaved hook) and in the background (the backfill).
 * Both are best-effort and never fail a request: a dead embedder leaves a memory without a vector, and a later backfill
 * picks it up.
 */
const brain = require('@mediagato/elifant');
const embed = require('./embed');

// What the embedder is given for a memory. Content with nothing to embed in it (blank, or only the template's
// scaffolding) stands under its filename: the embedder refuses an empty text.
function textFor(filename, content) {
  const text = embed.embeddableText(content || filename);
  return String(text || '').trim() ? text : filename;
}

// The onMemorySaved hook: embed the memory after the response, so saves stay fast. embeddableText() distills the fact for
// the embedder (the capture template's scaffolding is dropped); the stored content is untouched, only what the embedder
// measures is distilled. See embed/embeddable.js: without this, every capture's shared template dominates short facts'
// embeddings and the Keeper's shelf lens mushes unrelated memories together purely by wrapper similarity.
//
// A stopped or failed embedder is a quiet no-op (status().error says why); a failure never rejects.
async function embedOnSave(filename, content) {
  const st = embed.status();
  const ended = typeof embed.mayRestart === 'function' && embed.mayRestart();
  if (!st.ok && st.error && !ended) return;   // known down: do not start a load that is remembered to fail
  // Each waiting embed holds its text. Past the cap this one is left without a vector, for the backfill to pick up.
  if (typeof embed.waiting === 'function' && embed.waiting() >= embed.MAX_WAITING) { kickBackfill(); return; }
  try {
    const embedding = await embed.embedText(textFor(filename, content));
    await brain.setMemoryEmbedding(filename, embedding, { ifContent: content });   // not onto a row rewritten or deleted meanwhile
    if (ended) kickBackfill();             // a new embedder process: pick up what was saved while there was none
  } catch (e) {
    console.warn(`[api] embed-on-save failed for ${filename}:`, e.message);
    kickBackfill();
  }
}

// Something left a memory without a vector (an import, a rollback, a failed or skipped embed-on-save). A memory with no
// vector is not found by a query while the embedder is up, so do not wait for the next boot. Never throws, never waits.
function kickBackfill() {
  if (!embed.status().ok) return;
  startBackfill().catch((e) => console.warn('[api] backfill:', (e && e.message) || e));
}

// -- backfill ----------------------------------------------------------------
//
// Walk the queue of memories that don't have embeddings yet, embed them in small batches with a brief pause between
// batches so we don't starve the host of CPU/IO at startup. Runs once on launch; returns when the queue is empty (so the
// caller can chain a notification). Idempotent + safe to call while the API is serving live traffic.

// This many failures with not one success between them and the run gives up: the pipeline is taken to be broken, and the
// next kick or start tries again.
const MAX_FAILURES_IN_A_ROW = 20;

let _backfillRunning = false;
let _backfillAsked = false;   // asked for while one was running: it may already have read its last batch

async function startBackfill({ batch = 8, delayMs = 250 } = {}) {
  if (_backfillRunning) { _backfillAsked = true; return { skipped: true, reason: 'already running' }; }
  _backfillRunning = true;
  let done = 0, failed = 0;
  try {
    // First call also wakes the embedder; if the model has to load it can take a few seconds — that's fine, it's
    // background work.
    // A row that fails is left out for the rest of this run, so that it does not stand in front of every row behind it.
    const skip = new Set();
    let inARow = 0;
    while (true) {
      _backfillAsked = false;
      const batchRows = (await brain.getMemoriesNeedingEmbedding(batch + skip.size)).filter((r) => !skip.has(r.filename)).slice(0, batch);
      if (!batchRows.length) { if (_backfillAsked) continue; break; }
      for (const row of batchRows) {
        try {
          // See embedOnSave's comment: distill the fact for the embedder, the stored content stays whatever
          // brain.setMemory received.
          const vec = await embed.embedText(textFor(row.filename, row.content));
          // false: the row was rewritten or deleted while we embedded it. It is read again if it still wants a vector.
          if (await brain.setMemoryEmbedding(row.filename, vec, { ifContent: row.content }) !== false) done++;
          inARow = 0;
        } catch (e) {
          failed++; inARow++;
          skip.add(row.filename);
          console.warn(`[api] backfill embed failed for ${row.filename}:`, e.message);
          if (inARow >= MAX_FAILURES_IN_A_ROW || !embed.status().ok) break;
        }
      }
      if (inARow >= MAX_FAILURES_IN_A_ROW || (inARow > 0 && !embed.status().ok)) {
        console.error(`[api] backfill stopping — ${inARow} failures with no success between them (${done} embedded, ${failed} failed); embed pipeline likely unavailable`);
        break;
      }
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    }
    console.error(`[api] backfill complete: ${done} embedded, ${failed} failed`);
    return { done, failed };
  } finally {
    _backfillRunning = false;
  }
}

module.exports = { embedOnSave, startBackfill, kickBackfill };
