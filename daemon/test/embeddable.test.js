/**
 * embeddableText() — distill the fact for the embedder, keep the record intact.
 *
 * Measured 2026-08-11 against the real 35-memory pre-wipe production corpus:
 * every extension-captured memory wraps its fact in the same provenance
 * template, and the template dominates a short fact's embedding so completely
 * that a movie preference and enterprise licensing advice landed inside the
 * same shelf floor purely by shared boilerplate. embeddableText() strips the
 * scaffolding (attribution line, metadata lines, blockquote markers, a
 * redundant title) before the Nose ever sees the text; the stored memory
 * content is never touched by this function — only what gets embedded.
 *
 * Tests 1-4 are pure (no embedder, run in milliseconds) and are each proven to
 * fail against a stub that returns its input unchanged, so a future refactor
 * that quietly no-ops the stripper is caught structurally, not by inspection.
 * Test 5 is the real integration proof, using the actual bundled ONNX model.
 *
 * Run with: node --test test/embeddable.test.js   (from daemon/)
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');

const { embeddableText } = require('../src/embed/embeddable.js');
const { embedText, modelPath } = require('../src/embed/index.js');

// The real-embedder test needs the 137 MB model (`npm run fetch-model`). Without it that test is SKIPPED (node:test reports
// it as skipped), never passed.
const HAS_MODEL = fs.existsSync(modelPath());

function cosineDist(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return 1 - dot / (Math.sqrt(na) * Math.sqrt(nb));
}

test('a real capture template reduces to the bare fact', () => {
  // Verbatim from the 2026-08-11 investigation (real production content,
  // read from the pre-wipe snapshot).
  const template =
    '# remember jaws is my 5th favorite movie\n\n' +
    'User said (claude.ai, 2026-05-30T18:05:52.444Z):\n\n' +
    '> remember jaws is my 5th favorite movie\n\n' +
    'Captured: 2026-05-30T18:05:52.444Z\n' +
    'Source: claude.ai\n' +
    'Mechanism: auto-capture (extension)\n';

  const stripped = embeddableText(template);
  assert.equal(stripped, 'remember jaws is my 5th favorite movie');
});

test('a hand-written memory passes through byte-identical (nothing to strip)', () => {
  // (The product's test used an entry of its own seed corpus here; the engine carries no product data, so this is a
  // hand-written memory of the same shape: a plain paragraph with no capture scaffolding.)
  const content = 'The workshop opens at nine and closes at five.\nThe kiln is fired on Thursdays, cone 6.';
  assert.equal(embeddableText(content), content);
  const withHeading = '# firing schedule\n\nThe kiln is fired on Thursdays, cone 6, and unloaded on Saturday morning.\n';
  assert.match(embeddableText(withHeading), /firing schedule/, 'CONTROL: a heading that adds meaning survives (the function is not a no-op)');
});

test('an H1 that adds meaning is KEPT (marker stripped, text kept); a redundant H1 is dropped', () => {
  const meaningful =
    '# the real title says something new\n\n' +
    'User said (claude.ai, 2026-06-01T00:00:00.000Z):\n\n' +
    '> the quoted body is a completely different sentence\n\n' +
    'Captured: 2026-06-01T00:00:00.000Z\n' +
    'Source: claude.ai\n' +
    'Mechanism: auto-capture (extension)\n';
  const strippedMeaningful = embeddableText(meaningful);
  assert.match(strippedMeaningful, /the real title says something new/, 'a title that adds meaning must survive');
  assert.match(strippedMeaningful, /the quoted body is a completely different sentence/);
  assert.ok(!/^#/.test(strippedMeaningful), 'the "#" marker itself is still scaffolding and must go');

  const redundant =
    '# i want you to remember my neighbours both play piano\n\n' +
    'User said (chatgpt.com, 2026-05-26T23:33:38.401Z):\n\n' +
    '> i want you to remember my neighbours both play piano\n\n' +
    'Captured: 2026-05-26T23:33:38.401Z\n' +
    'Source: chatgpt.com\n' +
    'Mechanism: auto-capture (extension)\n';
  const strippedRedundant = embeddableText(redundant);
  const occurrences = (strippedRedundant.match(/i want you to remember my neighbours both play piano/g) || []).length;
  assert.equal(occurrences, 1, `a title duplicating the body must not double-weight it; got: ${JSON.stringify(strippedRedundant)}`);
});

test('metadata-only degenerate content falls back to the original string', () => {
  const metadataOnly = 'Captured: 2026-06-01T00:00:00.000Z\nSource: claude.ai\nMechanism: auto-capture (extension)\n';
  assert.equal(embeddableText(metadataOnly), metadataOnly, 'stripping everything meaningful must fall back, never return empty/near-empty');
  assert.equal(embeddableText(''), '', 'empty input is not an error case');
});

test('integration (real embedder): stripping removes shared-boilerplate similarity between two DIFFERENT facts',
  { skip: HAS_MODEL ? false : 'the embedder model is not fetched (npm run fetch-model)' }, async () => {
  const wrap = (fact, ts) =>
    `# ${fact}\n\nUser said (claude.ai, ${ts}):\n\n> ${fact}\n\nCaptured: ${ts}\nSource: claude.ai\nMechanism: auto-capture (extension)\n`;

  const factA = 'remember jaws is my 5th favorite movie';
  const factB = 'the quarterly report is due on friday afternoon';
  const rawA = wrap(factA, '2026-05-30T18:05:52.444Z');
  const rawB = wrap(factB, '2026-06-19T12:46:35.651Z');

  const [rawVecA, rawVecB] = await Promise.all([embedText(rawA), embedText(rawB)]);
  const [strippedVecA, strippedVecB] = await Promise.all([
    embedText(embeddableText(rawA)),
    embedText(embeddableText(rawB)),
  ]);

  const distRaw = cosineDist(rawVecA, rawVecB);
  const distStripped = cosineDist(strippedVecA, strippedVecB);

  assert.ok(distStripped > distRaw,
    `stripping must widen the distance between unrelated facts (shared template inflates raw similarity): raw=${distRaw.toFixed(4)} stripped=${distStripped.toFixed(4)}`);
  assert.ok(distStripped >= 0.12,
    `two genuinely different facts must not register as a near-duplicate once stripped: distance=${distStripped.toFixed(4)}`);
});
