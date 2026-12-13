'use strict';
// embeddableText — what the Nose should actually smell.
//
// THE PROBLEM (measured 2026-08-10, the night the shelf floor split): every
// extension-captured memory wraps its fact in the same provenance template —
//
//     # remember jaws is my 5th favorite movie
//
//     User said (claude.ai, 2026-05-30T18:05:52.444Z):
//
//     > remember jaws is my 5th favorite movie
//
//     Captured: 2026-05-30T18:05:52.444Z
//     Source: claude.ai
//     Mechanism: auto-capture (extension)
//
// — and for a short fact the template IS most of the text. Embedding the whole
// document therefore measures "how alike are two capture receipts" (always:
// very), not "how alike are two facts". On the real 35-memory corpus this
// chained 33/35 memories into ONE component at every plausible shelf floor —
// a movie preference and enterprise licensing advice bound together at < 0.28
// purely by shared boilerplate. No floor can fix that: template-polluted
// unrelated pairs (0.13–0.28) overlap clean related pairs (0.21–0.48). The fix
// is upstream: embed the FACT, store the RECORD. The stored memory keeps its
// full provenance; only the text handed to the embedder is distilled.
//
// THE RULES are principled scaffolding-stripping, not a parser for one
// template (a hand-written memory must pass through essentially untouched):
//
//   1. Attribution lines ("User said (…):") are dropped — pure scaffolding.
//   2. Metadata lines ("Captured: …", "Source: …", "Mechanism: …") are
//      dropped — identical across every capture, zero semantic content.
//   3. Blockquote markers are unwrapped ("> fact" -> "fact") — the quote BODY
//      is the payload, the marker is scaffolding.
//   4. A leading H1 is dropped ONLY when its text is a prefix of the remaining
//      body (case/whitespace-insensitive). The capture template titles every
//      memory with the quote's own first words — pure duplication that
//      double-weights short facts — while a hand-written title that says
//      something the body doesn't is kept (marker stripped, text kept).
//   5. If stripping leaves nothing meaningful (< MIN_RESIDUE chars), fall back
//      to the original text — a stripper must never make a memory invisible
//      to search. Better a template-polluted vector than none.
//
// Pure and dependency-free so the engine-side tests and the measurement
// harnesses can require it directly.

const MIN_RESIDUE = 8;

const ATTRIBUTION_RE = /^User said \(.*\):\s*$/;
const METADATA_RE = /^(Captured|Source|Mechanism):\s/;

function _normalize(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function embeddableText(content) {
  const original = String(content || '');
  const lines = original.split('\n');

  let h1 = null;
  const kept = [];
  for (const line of lines) {
    const t = line.trim();
    if (h1 === null && kept.length === 0 && /^#\s+/.test(t)) {
      h1 = t.replace(/^#\s+/, '');            // hold the first H1 aside; verdict below
      continue;
    }
    if (ATTRIBUTION_RE.test(t)) continue;      // rule 1
    if (METADATA_RE.test(t)) continue;         // rule 2
    kept.push(t.replace(/^>\s?/, ''));         // rule 3
  }

  let body = kept.join('\n').replace(/\n{2,}/g, '\n').trim();

  if (h1 !== null) {
    // Rule 4: a title that merely repeats the body's opening words is capture
    // scaffolding; a title that adds meaning is content.
    const isRedundant = body && _normalize(body).startsWith(_normalize(h1).slice(0, 60));
    if (!isRedundant) body = body ? `${h1}\n${body}` : h1;
  }

  if (_normalize(body).length < MIN_RESIDUE) return original;  // rule 5
  return body;
}

module.exports = { embeddableText, MIN_RESIDUE };
