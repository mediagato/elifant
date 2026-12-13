/**
 * tokenizer.js's MAX_LEN — regression proof for the 2026-08-15 truncation bug.
 *
 * Found during a validation run: tokenizer.js still
 * carried MAX_LEN=512, a leftover from the retired MiniLM Nose, never revisited
 * when nomic-embed-text-v1.5 (real range: up to 8192 tokens, extended-position
 * trained) swapped in. Silently truncated, not erred — proven by two texts
 * differing only after word ~400 coming back bit-for-bit identical
 * (cosine=1.000000). Test 1 pins the token-count clamp itself (fast, no
 * embedder). Test 2 is the real integration proof against the actual bundled
 * ONNX export: a needle far past the OLD cap must now measurably change the
 * embedding, with a near-start control proving the harness itself is sensitive
 * (not a check that would "pass" no matter what).
 *
 * Test 2 needs the 137 MB model (`npm run fetch-model`); without it that test is SKIPPED, never passed.
 *
 * Run with: node --test test/tokenizer.test.js   (from daemon/)
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { tokenize } = require('../src/embed/tokenizer.js');
const { embedText, modelPath } = require('../src/embed/index.js');

const HAS_MODEL = fs.existsSync(modelPath());

function cosine(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot; // embedText's output is already L2-normalized
}

function words(n, label) {
  return Array.from({ length: n }, (_, i) => `${label}${i}`).join(' ');
}

test('tokenize() no longer clamps at the stale 512-token MiniLM cap', () => {
  const long = words(900, 'filler');
  const { ids } = tokenize(long);
  assert.ok(ids.length > 512, `expected >512 tokens, got ${ids.length} -- MAX_LEN regressed to the old cap`);
});

test('a fact placed past the old 512-token cap now reaches the real embedder',
  { skip: HAS_MODEL ? false : 'the embedder model is not fetched (npm run fetch-model)' }, async () => {
  const filler = words(250, 'filler');
  const needleA = 'the meeting decided to ship on tuesday';
  const needleB = 'the meeting decided to ship on friday';
  // The needle sits past the old cap and the whole text under today's (EMBED_MAX_TOKENS): both are checked, not assumed.
  assert.ok(tokenize(filler).ids.length > 512, 'the needle starts past 512 tokens');
  assert.ok(tokenize(`search_document: ${filler} ${needleA} ${filler}`).ids.length < 2048, 'and nothing is cut');

  const farA = await embedText(`${filler} ${needleA} ${filler}`);
  const farB = await embedText(`${filler} ${needleB} ${filler}`);
  const farSim = cosine(farA, farB);
  assert.ok(
    farSim < 0.999999,
    `needle past the old cap must change the embedding -- got cosine=${farSim.toFixed(6)} (bit-identical means it's still being truncated away)`
  );

  // Positive control: same needle swap, placed near the start where even the
  // OLD 512 cap would have seen it. Must ALSO differ -- if this control fails,
  // the cosine check above is meaningless (a broken harness that never
  // differentiates would "pass" the real test for the wrong reason).
  const nearA = await embedText(`${needleA} ${filler}`);
  const nearB = await embedText(`${needleB} ${filler}`);
  const nearSim = cosine(nearA, nearB);
  assert.ok(
    nearSim < 0.999999,
    `control must differ (sanity check on the harness itself) -- got cosine=${nearSim.toFixed(6)}`
  );
});
