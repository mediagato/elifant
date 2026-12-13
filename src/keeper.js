/**
 * The Keeper — the kernel's idle-time librarian (elifant#1/#2/#3, first tick).
 *
 * Everything below the retrieval line in this kernel is hardened storage:
 * causal version vectors, tombstones, snapshots, signed portability. Nothing
 * above it existed — no consolidation, no linking, no derived memories, and
 * three shipped surfaces polling for thinking nobody produced. The Keeper is
 * the first faculty above that line: it sorts like things together and says
 * what it noticed, deterministically.
 *
 * WHAT A TICK DOES
 *   0. plans its write volume (prune deletes + edge writes) and runs the
 *      snapshot-before-bulk guard (kernel-ethic #11) BEFORE the first write —
 *      a bulk pass always has a way back (elifant#12);
 *   1. prunes edges whose endpoints died (tombstoned / archived rows);
 *   2. drains a bounded batch of the NEIGHBOUR QUEUE — memories whose
 *      `neighbours_at` is NULL — computing each row's nearest neighbours over
 *      the embeddings that already exist and writing them to `memory_edges`;
 *   3. recomputes SHELVES from the edge graph: connected components (strict-
 *      floor edges, minimum three members) become derived memory rows —
 *      trust_tier 'tier-2-synthesized', synthesized_via 'keeper/shelving-v1',
 *      content listing every member it was built from (the receipt IS the
 *      content), embedding = normalized mean of the members' vectors;
 *   4. emits THOUGHTS as captures {source:'thought'} — the feed the bowl's
 *      ticker has polled since the day it shipped — each carrying a reasoning
 *      receipt {lens, considered, released} that re-derives from the ledger.
 *   5. reconciles PAIRS — strict-floor components that never grew past two
 *      members, exactly what MIN_SHELF excludes from shelving (elifant#6/#7).
 *      Split by lexical polarity into near-dup ("say the same thing") or
 *      contradiction ("disagree"), each becomes a needs-decision capture
 *      {source:'keeper', type:'needs-decision'} — the Bell's producer. Asked
 *      once per pair per content-state (a keeper_pairs ledger tracks
 *      {kind, sig}); NEVER a silent merge and NEVER an auto-resolved
 *      contradiction — the keyholder decides, sources untouched either way.
 *   6. notices a MANNER MISMATCH (elifant#15) — the SAME pair (kernel's own
 *      definition of "the same project": two memories bound by the shelf-
 *      tight embedding floor) staying open and unresolved for
 *      MANNER_MISMATCH_MIN_TICKS consecutive ticks is "gentle nudges about
 *      the same project, all ignored". This is the K-CARBON-4 guarantee
 *      applied to the mind's OWN manner, not just its knowledge: noticing is
 *      arithmetic over the same keeper_pairs ledger the pair pass already
 *      keeps (extended with an ask-count and a first-seen stamp), and the
 *      only actions it may ever take are (a) proposeSteering(...,
 *      {origin:'learned'}) — which cannot enable anything, see index.js's
 *      grant floor — and (b) a needs-decision capture with the receipts
 *      that prompted it. Never proposes twice for the same open occurrence
 *      (an ask-count latch, same shape as keeper_pairs' own idempotency) and
 *      never re-asks once the keyholder has already granted the rule.
 *

 * THE QUEUE IS THE WATERMARK (elifant#1's durability requirement). Progress
 * is per-row: a memory leaves the queue only when its own edges are written
 * (`neighbours_at` set), so a mid-tick kill redoes at most the row in flight
 * and skips nothing. A content edit NULLs `neighbours_at` (same statement
 * that drops the stale embedding), so edited memories re-enter the queue by
 * the same mechanism as new ones. Imported souls arrive with `neighbours_at`
 * NULL — the Keeper meets newcomers by reading them. Missed nights collapse:
 * the queue doesn't care when it is drained, only that it is. O(new), never
 * O(history).
 *
 * WHAT IT WILL NEVER DO
 *   - touch a model. The noticing is arithmetic and counting; every word of a
 *     thought is assembled from ledger facts. (INV: no require of anything
 *     beyond what index.js hands in — kernel-sibling pure modules (./guard)
 *     excepted; still zero externals, zero models.)
 *   - hide who a shelf is about: a cluster about a person who is not the
 *     keyholder still shelves (a shelf is a receipted OBSERVATION) but its
 *     content carries the third-party mark, so the Mind never hardens it into
 *     a verdict and inject surfaces never re-voice it (elifant#16, guard.js).
 *   - shelve crisis-lexicon content, EVER: a memory that matches the crisis
 *     lexicon never blends into any derived row (elifant#17's shelving
 *     override, guard.js) — it stays a plain, recallable memory and the
 *     librarian says nothing about it.
 *   - modify a source row's content, tier, or causal history. Sources gain
 *     only `neighbours_at` (derived bookkeeping, unstamped — the same class
 *     of write as setMemoryEmbedding). Shelves are NEW rows; nothing is ever
 *     silently merged or promoted (K-CARBON-4).
 *   - score the keyholder. Shelf and thought copy describes what is on the
 *     ledger ("3 of your memories are about the garden"), never a verdict.
 *   - shelve anything but the keyholder's own words: sources are tier-1 rows
 *     only. Observed-external (tier-3) and raw exhaust (tier-4) never blend
 *     into something marked synthesized.
 *
 * KNOWN V1 WRINKLE: a shelf that round-trips through YOINK/SUMMON keeps its
 * tier-2 but loses synthesized_via (the soul format predates the column), so
 * the receiving Keeper treats it as content, not as one of its own shelves.
 * Harmless — it can no longer be auto-archived, that's all. A protocol rev
 * that carries the column is the fix, not a v1 hack.
 *
 * SINCE 0.23.0 the kernel's keeperTick() also drives the Mind's promotion
 * pass over the fresh shelves (src/mind.js, elifant#5). The Keeper itself
 * still NEVER promotes — the Mind promotes visibly, under its own producer
 * tag, per its own contract.
 */
'use strict';

const { thirdPartyCluster, crisisMatch, THIRD_PARTY_MARK } = require('./guard');

// Tunables. Distances are pgvector cosine distances (smaller = more similar).
// EDGE_KEEP reuses the kernel's loose RECALL floor (the graph remembers weak
// links so future passes can reason about them), but SHELF binding is its own,
// much tighter calibration: memory-to-memory distances run far closer than
// query-to-memory relevance. Calibrated 2026-07-30 on the first real corpus
// (29 browser-captured memories, nomic Nose): genuinely same-subject pairs
// landed at 0.01-0.10, while UNRELATED captures sat at only 0.13-0.15 because
// the capture template's shared boilerplate dominates their embeddings — at
// the recall floor (0.33) transitive chaining fused 22 of 29 memories into
// one shelf whose "common thread" was the template's own words. 0.12 carves
// that corpus correctly. Re-examine when birth quality improves (mrmags#8) or
// the Nose changes; an ambient-distance-adaptive floor is the follow-up idea.
const NEIGHBOUR_K = 8;            // edges considered per queued memory
const EDGE_KEEP_FLOOR = 0.40;     // store the edge at all (graph memory)
const SHELF_EDGE_FLOOR = 0.12;    // same-fact territory: feeds the near-dup guard only, never shelf binding
// Measured 2026-08-10 against the live int8 nomic embedder, twice — and the
// two measurements together are the whole story. On clean prose: same-fact
// restatements 0.03-0.12, related-distinct 0.21-0.48, unrelated 0.35+, so
// SHELF_EDGE_FLOOR (0.12) binds ZERO related-distinct pairs and the connect
// lens was structurally dead on real content. But on the real production
// corpus (35 extension-captured memories) EVERY floor mushed: 33/35 chained
// into one component at 0.28 AND 0.32, because the capture template's shared
// boilerplate dominates short facts' embeddings (a movie preference and
// licensing advice bound at < 0.28 by their WRAPPER, not their meaning) —
// the same phenomenon the 2026-07-30 note above records. No scalar separates
// template-polluted unrelated pairs (0.13-0.28) from clean related pairs
// (0.21-0.48); the fix is upstream of this file: the app embeds
// embeddableText(content) (strip provenance scaffolding, embed the FACT —
// see mrmags/app/embed/embeddable.js), after which the same real corpus
// measures clean (largest component 10/35, all edges individually coherent,
// and the only sub-0.12 pairs are true restatements). 0.28 binds real
// topical clusters without boilerplate chaining; 0.32 mushed even a clean
// 15-memory corpus transitively. SHELF_EDGE_FLOOR keeps its original
// meaning ("same fact") and still feeds the near-dup guard exclusively —
// validated on stripped real data: 4/4 pairs under 0.12 were true
// restatements, zero false collapses.
const SHELF_BIND_FLOOR = 0.28;    // an edge tight enough to bind a shelf
const MIN_SHELF = 3;              // pairs are near-dup territory (elifant#6), not a shelf

// Shelf-cohesion gate (0.26.0). components() is single-linkage: one edge under
// SHELF_BIND_FLOOR fuses two groups with no check on whether the RESULT is
// coherent. On a real corpus a chain of individually-tight edges drags 50-95
// topically-unrelated memories into one component whose whole-set pairwise
// distance is nowhere near the floor (measured 2026-09-03: a 94-member
// collapse means 0.34 pairwise while its adjacent edges mean 0.22 — every edge
// honestly under 0.28, the whole nowhere near it). SHELF_BIND_FLOOR has no
// single value that both stops this and still binds a genuine ~0.25-apart trio
// (test/shelf-bind-floor.test.js pins the trio), so the bind decision gets a
// second gate here rather than a floor retune. A component LARGER than
// SHELF_COHESION_MIN_SIZE must also have whole-set mean pairwise distance
// <= SHELF_COHESION_CEILING to bind as one shelf; otherwise it is broken into
// sub-groups that each clear SHELF_DECOMPOSE_CEILING on their own whole-group
// mean (complete-linkage-style — the textbook fix for single-linkage
// chaining). Small components never reach the ceiling: transitive drift can't
// accumulate across so few members (largest healthy real component seen was
// ~10), and gating them would put the pinned 0.3125-mean trio at the mercy of
// a threshold it has no margin against.
const SHELF_COHESION_MIN_SIZE = 12;     // components this size or smaller bind without a cohesion check
const SHELF_COHESION_CEILING = 0.30;    // whole-component mean pairwise cosine distance to bind as one shelf
// SHELF_DECOMPOSE_CEILING: swept 0.16/0.18/0.20/0.25 against the real mrmags
// eval harness on both corpus.yaml and corpus-diverse.yaml (2026-09-03,
// mrmags/app/eval/TUNING.md finding #13) before picking a default. 0.16 wins
// outright: corpus.yaml 15 PASS/2 FAIL/3 VOID (best of all four, vs 14/1/5 at
// 0.18-0.20), corpus-diverse 14/3/3 tied for best. Looser values re-merge
// enough that near-dup/contradiction pairs stay buried in a sub-shelf instead
// of reaching the Bell; 0.25 is strictly worse than 0.16 on both corpora.
const SHELF_DECOMPOSE_CEILING = 0.16;   // whole-group mean a decomposed sub-group must clear to become its own shelf
const MAX_COHESION_COMPONENT_SIZE = 500; // bigger than this is never handed to the O(n^2) gate whole; since 0.27.0 it is split first
// Oversized split (0.27.0). Until now a component over the cap was flagged and
// SKIPPED, and skipping is not neutral: its shelf is no longer claimed, so it is
// archived, no thought is emitted, and the librarian goes silent on exactly the
// libraries that have the most to sort. Measured 2026-12-12 on a live brain of
// 1,479 memories: one component of 1,400+, every tick reading
// oversizedComponentsFlagged 1 / thoughts 0, for days. The split re-runs the same
// single-linkage walk INSIDE the oversized component on a ladder of tighter edge
// floors, from just under SHELF_BIND_FLOOR down to SHELF_EDGE_FLOOR (same-fact
// territory, below which there is nothing left to separate). A part that comes
// out at or under the cap goes through the unchanged cohesion gate like any
// native component; a part still over the cap at the last floor stays skipped
// and is counted. The ladder is NOT calibrated on a real oversized corpus yet —
// the rungs are evenly spaced guesses, pinned by test/keeper-oversized.test.js
// on synthetic geometry; re-examine against the eval harness.
const OVERSIZED_SPLIT_FLOORS = Object.freeze([0.22, 0.18, 0.15, 0.12]);
// A split can hand back dozens of shelves at once. New shelves that come out of
// a split are written this many per tick and the rest wait for the next one
// (shelving is recomputed from the whole graph each tick, so a deferred cluster
// is simply found again). Native components are not capped — their behaviour is
// unchanged.
const MAX_NEW_SHELVES_FROM_SPLIT = 12;
const QUEUE_BATCH = 50;           // bounded work per tick
const FIRST_LIGHT_MIN_CORPUS = 8; // below this, everything is new territory — stay quiet
const BULK_SNAPSHOT_ROWS = 100;   // kernel-ethic #11: snapshot before >100-row passes
const SHELVING_VIA = 'keeper/shelving-v1';
const PAIR_LEDGER_KEY = 'keeper_pairs'; // brain_meta key: last-asked {kind, sig} per pair (elifant#6/#7)

// elifant#15 — manner-mismatch: how many consecutive ticks a pair may stay
// open, unresolved, and un-acted-upon before "asked gently" becomes "noticed
// as a pattern". 6 is not arbitrary — it is the issue's own illustrative
// number ("six gentle nudges about the same project, all ignored"), and it
// holds up independently: a keeper tick fires once per idle period, so
// requiring the SAME two-memory pair (the kernel's own definition of "the
// same project" — bound by the shelf-tight SHELF_BIND_FLOOR) to survive six
// separate ticks with no change in its content-state rules out "the
// keyholder just hasn't opened the Bell yet" (one missed session), while
// still catching a real pattern well inside the span of a week of ordinary
// use. Exported alongside FLOORS so a shell or test can see and reason about
// it, exactly like every other calibrated threshold in this file.
const MANNER_MISMATCH_MIN_TICKS = 6;

// The steering proposal this detector writes. One canonical id + fixed,
// generic content — never per-pair, never per-occurrence — because the rule
// it proposes is about MANNER in general ("say it more directly"), not about
// any one project. A fixed body also means every re-propose across separate
// occurrences is content-IDENTICAL, which is what makes proposeSteering's own
// "identical re-propose keeps an existing grant" rule (elifant#11) do the
// right thing here: once the keyholder grants this once, a later, unrelated
// occurrence re-proposing the same id+text is a harmless no-op, never a fresh
// nag and never a reset of the keyholder's own decision.
const MANNER_STEERING_ID = 'learned-manner-directness';
const MANNER_STEERING_NAME = 'be more direct after repeated unresolved asks';
const MANNER_STEERING_CONTENT =
  'when the same point keeps needing to be re-raised without ever being resolved, ' +
  'say it more directly instead of repeating a gentle nudge.';

const STOPWORDS = new Set(('a an and are as at be but by for from has have i if in into is it its me my not of on or ' +
  'our so that the their them they this to was we were what when which who will with you your just really very ' +
  'about after all also am any because been before can could did do does get got had he her him his how more most ' +
  'no now only other out over she should some than then there these up us use used want way well').split(' '));

// A YAML front matter block at the very top of a memory ("---", key: value
// lines, "---") is metadata the sender attached, not words the keyholder said:
// every note from one feeder shares it, so its keys (name, description,
// metadata, node_type) would name the shelf (mrmags#31, 465 notes, one
// shelf of 305). Dropped for naming only; the stored text stays as sent. Only
// a block whose first non-blank line is a "key:" and which closes within 200
// lines counts, so a "---" rule at the top or in the middle of a note is left
// alone, and so is a block that never closes.
const FRONT_MATTER_MAX_LINES = 200;
const FRONT_MATTER_KEY = /^[A-Za-z_][\w-]*\s*:/;
function _withoutFrontMatter(text) {
  const s = String(text || '');
  const lines = s.split('\n');
  if (lines[0].replace(/^﻿/, '').trimEnd() !== '---') return s;
  const limit = Math.min(lines.length, FRONT_MATTER_MAX_LINES);
  let sawKey = false;
  for (let i = 1; i < limit; i++) {
    const t = lines[i].trimEnd();
    if (!sawKey && t.trim() !== '') {
      if (!FRONT_MATTER_KEY.test(t)) return s;
      sawKey = true;
    }
    if (t === '---' || t === '...') return sawKey ? lines.slice(i + 1).join('\n') : s;
  }
  return s;
}

function _tokens(text) {
  const out = new Set();
  for (const m of _withoutFrontMatter(text).toLowerCase().matchAll(/[a-z][a-z0-9']{2,}/g)) {
    const t = m[0];
    if (!STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

// The common thread across member contents: tokens present in >= 60% of the
// members (at least 2), at most three, ranked by DISTINCTIVENESS — presence
// inside the cluster divided by presence outside it. Without the outside leg,
// capture-template boilerplate ("auto-captured…") named every shelf on the
// first real corpus: it had perfect within-cluster frequency, because it has
// perfect frequency EVERYWHERE, which is exactly why it can't be a subject.
// Purely lexical and deterministic — a weak thread yields [], and the copy
// degrades honestly to "say similar things" rather than inventing a subject.
function commonThread(contents, outsideContents = []) {
  const df = new Map();
  for (const c of contents) {
    for (const t of _tokens(c)) df.set(t, (df.get(t) || 0) + 1);
  }
  const odf = new Map();
  for (const c of outsideContents) {
    for (const t of _tokens(c)) odf.set(t, (odf.get(t) || 0) + 1);
  }
  const need = Math.max(2, Math.ceil(contents.length * 0.6));
  const score = (t, n) => n / (1 + (odf.get(t) || 0));
  // score >= 1 = "at least as present inside the cluster as outside it" — a
  // token that fails this is corpus wallpaper, and an open slot in the top-3
  // never excuses it. Ties keep the keyholder's own word order ("ice, cream",
  // not "cream, ice") — first appearance in the members wins.
  const joined = contents.map((c) => _withoutFrontMatter(c).toLowerCase()).join('\n');
  const pos = (t) => { const i = joined.indexOf(t); return i === -1 ? Infinity : i; };
  return [...df.entries()]
    .filter(([t, n]) => n >= need && score(t, n) >= 1)
    .sort((a, b) => (score(b[0], b[1]) - score(a[0], a[1])) || (pos(a[0]) - pos(b[0])) || (a[0] < b[0] ? -1 : 1))
    .slice(0, 3)
    .map(([t]) => t);
}

// Parse a vector's pgvector text form '[1,2,3]' into number[].
function _parseVec(text) {
  return String(text).replace(/^\[|\]$/g, '').split(',').map(Number);
}

// Normalized mean of member vectors — the shelf's own scent. Deterministic
// arithmetic, no model. Returns null if members disagree on dimension (a brain
// mid Nose-migration): the shelf simply isn't searchable until re-embed.
function meanVector(vectors) {
  if (!vectors.length) return null;
  const dim = vectors[0].length;
  if (!vectors.every((v) => v.length === dim)) return null;
  const sum = new Array(dim).fill(0);
  for (const v of vectors) for (let i = 0; i < dim; i++) sum[i] += v[i];
  let norm = 0;
  for (let i = 0; i < dim; i++) { sum[i] /= vectors.length; norm += sum[i] * sum[i]; }
  norm = Math.sqrt(norm);
  if (norm === 0) return null;
  return sum.map((x) => x / norm);
}

// Shelf content — the receipt IS the content. One writer, one format; the
// member lines are the durable membership record the next tick diffs against.
// A third-party cluster's shelf says so in its own content (elifant#16): the
// mark is visible to the keyholder, parseable by the Mind and every inject
// surface, and it travels with the row through YOINK/SUMMON.
function renderShelf(members /* [{filename, day}] */, thread, { thirdParty = false } = {}) {
  const head = `# on this shelf: ${members.length} memories`;
  const threadLine = thread.length ? `\ncommon thread: ${thread.join(', ')}\n` : '';
  const markLine = thirdParty ? `${THIRD_PARTY_MARK}\n` : '';
  const lines = members.map((m) => `- ${m.filename} (${m.day})`).join('\n');
  const foot = '_shelved by the keeper. every line above re-derives from the memories it names; ' +
    'the sources are untouched and this shelf can be archived without losing any of them._';
  return `${head}\n${threadLine}${markLine}\n${lines}\n\n${foot}\n`;
}

function parseMembers(content) {
  const out = [];
  for (const m of String(content || '').matchAll(/^- (\S+)(?: |$)/gm)) out.push(m[1]);
  return out;
}

function shelfSlug(filename) {
  return 'shelf/' + String(filename).replace(/\.md$/i, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) + '.md';
}

// A keyholder's own resolution of a near-dup Bell ask (elifant#6 follow-up):
// "yes, these two say the same thing." Same receipt-IS-the-content shape as
// renderShelf (parseMembers reads either), but the footer is honest that this
// came from a direct vouch, not statistical recurrence — the provenance
// distinction the Mind's evidence-weight override (see mind.js) depends on
// being visible, not just internally tagged.
function renderConfirmedDup(members /* [{filename, day}] */, { thirdParty = false } = {}) {
  const head = `# confirmed the same fact: ${members.length} memories`;
  const markLine = thirdParty ? `${THIRD_PARTY_MARK}\n` : '';
  const lines = members.map((m) => `- ${m.filename} (${m.day})`).join('\n');
  const foot = '_confirmed by you. every line above re-derives from the memories it names; ' +
    'the sources are untouched and this record can be archived without losing any of them._';
  return `${head}\n${markLine}\n${lines}\n\n${foot}\n`;
}

function confirmedDupSlug(a, b) {
  return 'confirmed/' + [a, b].map((f) => String(f).replace(/\.md$/i, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')).join('--').slice(0, 80) + '.md';
}

// The stable, order-independent identity for a pair (elifant#6/#7) — same two
// filenames always land on the same key regardless of which one the edge
// graph happened to list first, so the ledger below recognizes a recurring
// pair as the same question, not a new one each tick.
function pairKey(a, b) {
  return 'pair:' + [a, b].sort().join('|');
}

// Negation/contrast cues, matched on normalized (lowercased, curly-quotes-
// folded) text. Deliberately lexical, like every other detector above the
// retrieval line (no model) — this is the ONE signal that separates "these
// two say the same thing" (elifant#6) from "these two disagree" (elifant#7)
// once a pair is already known to share a subject (the embedding floor
// established that part). KNOWN MISS: a double negation ("I don't like tea"
// -> "I don't like tea anymore, I love it now") reads as symmetric — both
// sides negate — and falls to the near-dup path instead of contradiction.
// That fails toward the weaker, more conservative question, never toward a
// silent verdict: the pair still reaches the keyholder either way.
const NEGATION_RE = /\b(not|never|no longer|nobody|nothing|nowhere|instead|actually|correction|mistaken|incorrectly?|wrong|false)\b|n't\b/;
function hasNegation(text) {
  return NEGATION_RE.test(String(text || '').toLowerCase().replace(/[’‘]/g, "'"));
}

// Same-subject pairs (bound by the shelf-tight embedding floor) split into
// two kinds by polarity alone: one side negates/contrasts and the other
// doesn't -> they disagree (elifant#7); otherwise they're just two phrasings
// of one fact (elifant#6). Pure and order-independent.
function classifyPair(a, b) {
  return hasNegation(a) !== hasNegation(b) ? 'contradiction' : 'near-dup';
}

// A short, single-line receipt excerpt — long enough to recognize the memory,
// short enough that a Bell prompt built from two of these stays a sentence.
function _excerpt(text, n = 100) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

// The Bell prompt text for a pair — describes both sides with receipts and
// offers a choice; never scolds, never tells the keyholder they were wrong
// (elifant#7's copy constraint, applied to elifant#6 too for consistency).
function pairPrompt(kind, aFile, aExcerpt, bFile, bExcerpt) {
  return kind === 'contradiction'
    ? `two of your memories disagree — "${aExcerpt}" (${aFile}) and "${bExcerpt}" (${bFile}). which one is current?`
    : `two of your memories say close to the same thing — "${aExcerpt}" (${aFile}) and "${bExcerpt}" (${bFile}). keep both, or fold them into one?`;
}

// The Bell prompt for a manner-mismatch (elifant#15). States what was
// observed — which two memories, how many ticks, since when — and offers a
// choice; never implies the keyholder did something wrong by leaving it open
// (same copy constraint as pairPrompt above, applied to the mind's OWN
// manner rather than to a content question).
function mannerMismatchPrompt(aFile, bFile, kind, askCount, firstSeenDay) {
  const verb = kind === 'contradiction' ? 'asking which one is current' : 'asking whether to fold them together';
  return `since ${firstSeenDay} I've been ${verb} about two of your memories (${aFile}, ${bFile}) — ` +
    `${askCount} keeper passes now, still open every time. want me to be more direct about ` +
    `things like this instead of raising them gently and leaving them?`;
}

// Union-find over strict-floor edges.
function components(edges /* [{a, b}] */) {
  const parent = new Map();
  const find = (x) => {
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
    return x;
  };
  for (const { a, b } of edges) {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a); const rb = find(b);
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); // deterministic root
  }
  const groups = new Map();
  for (const k of parent.keys()) {
    const r = find(k);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(k);
  }
  return [...groups.values()].map((g) => g.sort()).sort((x, y) => (x[0] < y[0] ? -1 : 1));
}

// Cosine distance, the same metric pgvector's `<=>` gives — computed here from
// raw member vectors because memory_edges only stores each row's NEIGHBOUR_K
// nearest under EDGE_KEEP_FLOOR and so cannot answer an arbitrary pair inside a
// large component. denom === 0 (a zero vector) reads as maximally far.
function _cosDist(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 1 : 1 - dot / denom;
}

// Mean cosine distance over every C(n,2) member pair — the whole-set cohesion
// number the gate compares against a ceiling. n < 2 -> 0 (a lone member is
// vacuously cohesive; callers gate on size first). Summed in a fixed order so
// the result is deterministic.
function meanPairwiseCohesion(members, vecByName) {
  let sum = 0, n = 0;
  for (let i = 0; i < members.length; i++) {
    const vi = vecByName.get(members[i]);
    for (let j = i + 1; j < members.length; j++) { sum += _cosDist(vi, vecByName.get(members[j])); n++; }
  }
  return n === 0 ? 0 : sum / n;
}

// Break a component into sub-groups that are each coherent AS A WHOLE, not just
// along a spanning path. Greedy agglomerative: start with singletons, then
// repeatedly make the one merge that yields the lowest merged-group whole mean
// pairwise distance, accepting it only if that mean is <= ceiling; stop when no
// legal merge remains. Acceptance is on the merged group's OWN whole mean (not
// the cross-pair average), so every group returned is guaranteed <= ceiling.
// Deterministic: the distance matrix is built from a sorted member list and a
// tie in merged mean keeps the first pair encountered (lowest group indices),
// so identical input always yields identical grouping. Returns string[][], each
// group sorted, outer list sorted by first member.
function cohesiveSubclusters(members, vecByName, ceiling) {
  const names = [...members].sort();
  const n = names.length;
  const d = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dist = _cosDist(vecByName.get(names[i]), vecByName.get(names[j]));
      d[i][j] = dist; d[j][i] = dist;
    }
  }
  let groups = names.map((_, i) => ({ idx: [i], sum: 0, pairs: 0 }));
  for (;;) {
    let best = null;
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        let cross = 0;
        for (const a of groups[i].idx) for (const b of groups[j].idx) cross += d[a][b];
        const sum = groups[i].sum + groups[j].sum + cross;
        const pairs = groups[i].pairs + groups[j].pairs + groups[i].idx.length * groups[j].idx.length;
        const mean = pairs === 0 ? 0 : sum / pairs;
        if (mean <= ceiling && (best === null || mean < best.mean)) best = { i, j, sum, pairs, mean };
      }
    }
    if (best === null) break;
    const merged = { idx: groups[best.i].idx.concat(groups[best.j].idx), sum: best.sum, pairs: best.pairs };
    groups = groups.filter((_, k) => k !== best.i && k !== best.j);
    groups.push(merged);
  }
  return groups
    .map((g) => g.idx.map((i) => names[i]).sort())
    .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
}

// Pure size predicate — a component bigger than the cap is skipped, not
// evaluated: the cohesion gate is O(n^2) in member count and a runaway
// component is exactly where that bites. Separate + exported so a test can pin
// it without seeding hundreds of real rows.
function exceedsCohesionCap(size, cap = MAX_COHESION_COMPONENT_SIZE) {
  return size > cap;
}

// Split one oversized component into parts no larger than the cap by walking the
// same strict edges again on each tighter floor in turn (0.27.0). Pure and
// deterministic: components() sorts its output and the floors are tried in the
// order given. A member with no edge left under a floor drops out as a
// singleton — the same honest silence as an isolated node. Returns
// { parts, unsplit }: parts are at or under the cap (any size >= 2), unsplit
// are the groups still over it after the last floor.
function splitOversized(members, edges /* [{a, b, d}] */, cap = MAX_COHESION_COMPONENT_SIZE, floors = OVERSIZED_SPLIT_FLOORS) {
  const parts = [];
  let pending = [members];
  for (const floor of floors) {
    const next = [];
    for (const group of pending) {
      const inGroup = new Set(group);
      const tight = edges.filter((e) => Number(e.d) < floor && inGroup.has(e.a) && inGroup.has(e.b));
      for (const g of components(tight)) (exceedsCohesionCap(g.length, cap) ? next : parts).push(g);
    }
    pending = next;
    if (!pending.length) break;
  }
  parts.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  return { parts, unsplit: pending };
}

// Match freshly computed clusters against the live shelves so a shelf keeps its
// filename as it grows (continuity beats churn). A cluster claims the shelf it
// overlaps most, needing >= half the smaller side; leftovers become new shelves;
// shelves no cluster claims get archived (reversible, never deleted).
function matchClusters(clusters, shelves /* [{filename, members}] */) {
  const claims = []; // {cluster idx, shelf filename, overlap}
  clusters.forEach((cluster, ci) => {
    const cset = new Set(cluster);
    for (const s of shelves) {
      const overlap = s.members.filter((m) => cset.has(m)).length;
      if (overlap >= Math.max(1, Math.ceil(Math.min(cluster.length, s.members.length) / 2))) {
        claims.push({ ci, shelf: s.filename, overlap });
      }
    }
  });
  claims.sort((a, b) => (b.overlap - a.overlap) || (a.shelf < b.shelf ? -1 : 1) || (a.ci - b.ci));
  const shelfTaken = new Set();
  const clusterMatched = new Map();
  for (const c of claims) {
    if (shelfTaken.has(c.shelf) || clusterMatched.has(c.ci)) continue;
    shelfTaken.add(c.shelf);
    clusterMatched.set(c.ci, c.shelf);
  }
  return { clusterMatched, shelfTaken };
}

/**
 * createKeeper(ctx) — wired by index.js with kernel internals:
 *   query(sql, params)          raw read/write on the live store
 *   addCapture(cap)             the captures ledger (thought emission)
 *   setMemoryDerived(...)       stamped write for tier-2 derived rows
 *   setMemoryArchive(fn, bool)  reversible shelf retirement
 *   snapshot(reason, opts)      kernel-ethic #11 guard
 *   ts()                        kernel timestamp
 *   trustTier                   TRUST_TIER constants
 *   proposeSteering(entry)      elifant#11's propose door (elifant#15: the
 *                               ONLY way the manner-mismatch notice may ever
 *                               touch steering — it cannot enable anything)
 *   getSteering(id)             elifant#11's read door (elifant#15: so an
 *                               already-granted rule is never re-nagged)
 *   ownerNames()                0.27.0, optional: the tokens that mean the
 *                               keyholder, read-only (guard.js's one seam)
 */
function createKeeper(ctx) {
  const { query, addCapture, setMemoryDerived, setMemoryArchive, snapshot, ts, trustTier, proposeSteering, getSteering } = ctx;
  // 0.27.0 — the owner-name tokens (guard.js's one seam). Read once per tick;
  // a kernel that wires none behaves exactly as before.
  const ownerNames = typeof ctx.ownerNames === 'function' ? ctx.ownerNames : async () => [];

  // The eligibility predicate for a SOURCE row (something the Keeper may read
  // and link): live, unarchived, not itself derived, and the keyholder's own
  // words — tier-3/4 never blends into anything marked synthesized. `alias`
  // qualifies the columns where a join makes bare names ambiguous.
  const sourceWhere = (alias = '') => {
    const p = alias ? `${alias}.` : '';
    return `${p}deleted_at IS NULL AND ${p}archived = false AND ${p}synthesized_via IS NULL ` +
      `AND ${p}trust_tier = '${trustTier.KEYHOLDER_DIRECT}'`;
  };
  const SOURCE_WHERE = sourceWhere();

  async function _meta(key) {
    const r = await query('SELECT value FROM brain_meta WHERE key = $1', [key]);
    return r.rows[0] ? r.rows[0].value : null;
  }
  async function _setMeta(key, value) {
    await query(
      'INSERT INTO brain_meta (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value',
      [key, value]
    );
  }

  // The pair ledger (elifant#6/#7) — last-asked {kind, sig} per pair, keyed by
  // pairKey(a,b). Rebuilt from scratch every tick from the LIVE pairs (same
  // idempotent-by-recomputation idiom as shelving): a pair not seen this tick
  // simply isn't carried into the next ledger, so a dissolved-then-reformed
  // pair is asked about fresh rather than silently remembered forever.
  async function _pairLedger() {
    const raw = await _meta(PAIR_LEDGER_KEY);
    if (!raw) return {};
    try { const v = JSON.parse(raw); return (v && typeof v === 'object') ? v : {}; } catch { return {}; }
  }

  // Snapshot-before-bulk (kernel-ethic #11). A genuinely bulk pass — more
  // planned writes+deletes than BULK_SNAPSHOT_ROWS — ALWAYS snapshots first:
  // the ethic's MUST has no throttle clause. (elifant#12: the first cut here
  // checked a 24h throttle BEFORE the size check, so any snapshot in the last
  // day waived the guard for a pass of ANY size — a 403-row pass an hour after
  // a snapshot ran with no safety net at all.) A small pass skips only when a
  // guard snapshot is already on record; the first pass ever snapshots
  // regardless of size — the Keeper introduces a new class of writer, and
  // integrity comes before cleverness. Snapshot volume stays bounded: bulk
  // passes only happen while a real backlog drains, and retention
  // (recent/daily/weekly tiers + hard cap) reaps the churn.
  async function _maybeSnapshot(plannedRows) {
    const last = await _meta('keeper_last_snapshot');
    if (last && plannedRows <= BULK_SNAPSHOT_ROWS) return false;
    await snapshot('keeper pass (pre-write guard)', { trigger: 'keeper' });
    await _setMeta('keeper_last_snapshot', ts());
    return true;
  }

  async function _neighbourQueue(limit) {
    const r = await query(
      `SELECT filename, embedding::text AS vec FROM memories
       WHERE embedding IS NOT NULL AND neighbours_at IS NULL AND ${SOURCE_WHERE}
       ORDER BY updated_at ASC, filename ASC LIMIT $1`, [limit]
    );
    return r.rows;
  }

  async function _corpusCount() {
    const r = await query(`SELECT count(*)::int AS n FROM memories WHERE embedding IS NOT NULL AND ${SOURCE_WHERE}`);
    return r.rows[0].n;
  }

  async function _pruneDeadEdges() {
    const r = await query(`
      DELETE FROM memory_edges e WHERE NOT EXISTS (
        SELECT 1 FROM memories m WHERE m.filename = e.a_filename AND ${sourceWhere('m')}
      ) OR NOT EXISTS (
        SELECT 1 FROM memories m WHERE m.filename = e.b_filename AND ${sourceWhere('m')}
      )`);
    return r.affectedRows || 0;
  }

  // How many edges would _pruneDeadEdges delete right now? Same predicate as
  // the DELETE, read first so the snapshot guard can count the prune against
  // the tick's planned write volume BEFORE anything is removed (elifant#12:
  // the prune used to run ahead of the guard — unbounded, unguarded).
  async function _countDeadEdges() {
    const r = await query(`
      SELECT count(*)::int AS n FROM memory_edges e WHERE NOT EXISTS (
        SELECT 1 FROM memories m WHERE m.filename = e.a_filename AND ${sourceWhere('m')}
      ) OR NOT EXISTS (
        SELECT 1 FROM memories m WHERE m.filename = e.b_filename AND ${sourceWhere('m')}
      )`);
    return r.rows[0].n;
  }

  // Compute + persist one memory's neighbours. Returns its first-light verdict.
  async function _processRow(row, now) {
    await query('DELETE FROM memory_edges WHERE a_filename = $1 OR b_filename = $1', [row.filename]);
    const near = await query(
      `SELECT filename, (embedding <=> $1::vector) AS distance FROM memories
       WHERE embedding IS NOT NULL AND filename != $2 AND ${SOURCE_WHERE}
       ORDER BY embedding <=> $1::vector LIMIT $3`,
      [row.vec, row.filename, NEIGHBOUR_K]
    );
    let nearest = null;
    for (const n of near.rows) {
      const d = Number(n.distance);
      if (nearest == null || d < nearest.distance) nearest = { filename: n.filename, distance: d };
      if (d >= EDGE_KEEP_FLOOR) continue;
      const [a, b] = row.filename < n.filename ? [row.filename, n.filename] : [n.filename, row.filename];
      await query(
        `INSERT INTO memory_edges (a_filename, b_filename, distance, computed_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (a_filename, b_filename) DO UPDATE SET distance = EXCLUDED.distance, computed_at = EXCLUDED.computed_at`,
        [a, b, d, now]
      );
    }
    // Durable per-row progress — THE watermark. Set last, so a kill mid-row
    // redoes this row and loses nothing.
    await query('UPDATE memories SET neighbours_at = $1 WHERE filename = $2', [now, row.filename]);
    return nearest;
  }

  async function _liveShelves() {
    const r = await query(
      `SELECT filename, content FROM memories
       WHERE synthesized_via = $1 AND deleted_at IS NULL AND archived = false`, [SHELVING_VIA]
    );
    return r.rows.map((s) => ({ filename: s.filename, content: s.content, members: parseMembers(s.content) }));
  }

  async function _strictEdges() {
    const r = await query(`
      SELECT e.a_filename AS a, e.b_filename AS b, e.distance AS d FROM memory_edges e
      JOIN memories ma ON ma.filename = e.a_filename AND ${sourceWhere('ma')}
      JOIN memories mb ON mb.filename = e.b_filename AND ${sourceWhere('mb')}
      WHERE e.distance < $1`, [SHELF_BIND_FLOOR]);
    return r.rows;
  }

  async function _memberDetails(filenames) {
    const r = await query(
      `SELECT filename, content, updated_at, content_hash, embedding::text AS vec FROM memories
       WHERE filename = ANY($1::text[])`, [filenames]
    );
    const byName = new Map(r.rows.map((m) => [m.filename, m]));
    return filenames.map((f) => byName.get(f)).filter(Boolean);
  }

  async function _emitThought(type, thought, receipt) {
    return addCapture({ source: 'thought', type, data: { thought, ...receipt } });
  }

  /**
   * One bounded pass. Returns a receipt {processed, edges, firstLights,
   * shelvesWritten, shelvesArchived, thoughts, contradictions, nearDups,
   * prunedEdges, snapshotTaken, mannerMismatches, componentsDecomposed,
   * oversizedComponentsFlagged, undecomposableGroups, oversizedComponentsSplit,
   * oversizedComponentsUnsplit, shelvesDeferred, pairsHeldFromSplit, at} — every
   * number in it re-derives from the rows this tick wrote.
   */
  async function tick({ batch = QUEUE_BATCH } = {}) {
    const now = ts();
    const receipt = {
      at: now, processed: 0, firstLights: 0, shelvesWritten: 0, shelvesArchived: 0,
      thoughts: 0, contradictions: 0, nearDups: 0, prunedEdges: 0, snapshotTaken: false,
      mannerMismatches: 0, componentsDecomposed: 0, oversizedComponentsFlagged: 0,
      undecomposableGroups: 0,
      // 0.27.0 — an oversized component is split, not skipped
      oversizedComponentsSplit: 0, oversizedComponentsUnsplit: 0, shelvesDeferred: 0, pairsHeldFromSplit: 0,
    };

    // Plan the tick's write volume and run the snapshot guard BEFORE the first
    // write (elifant#12). Two holes lived here: the prune ran ahead of the
    // guard (unbounded deletes, unguarded), and an empty queue skipped the
    // guard entirely even though pruning/shelving/archiving still write in the
    // same tick. plannedRows = the prune's deletes (exact count, same
    // predicate as the DELETE) + the queue's edge writes (upper bound: K per
    // row) + a token for the shelf rewrites. The Mind's promotion pass rides
    // this same guard (its write volume is O(shelves) — see mind.js header).
    const guardCtx = { ownerNames: await ownerNames() }; // read once per tick
    const queue = await _neighbourQueue(batch);
    const deadEdges = await _countDeadEdges();
    receipt.snapshotTaken = await _maybeSnapshot(deadEdges + queue.length * NEIGHBOUR_K + MIN_SHELF);

    receipt.prunedEdges = await _pruneDeadEdges();

    const corpus = await _corpusCount();
    for (const row of queue) {
      const nearest = await _processRow(row, now);
      receipt.processed++;
      // First light: nothing the keyholder has saved is like this one. Only
      // said when the library is big enough for "unlike everything" to mean
      // something, and only once — the queue is the natural once-guard.
      if (corpus >= FIRST_LIGHT_MIN_CORPUS && (!nearest || nearest.distance >= EDGE_KEEP_FLOOR)) {
        await _emitThought('first-light',
          'this one is new territory — nothing else you have saved is like it',
          {
            lens: 'notice',
            considered: [row.filename],
            released: nearest ? [{ filename: nearest.filename, distance: Number(nearest.distance.toFixed(4)), why: 'nearest, but not close' }] : [],
          });
        receipt.firstLights++;
        receipt.thoughts++;
      }
    }

    // Shelving — recomputed from the whole (small) edge graph each tick, so it
    // is idempotent by construction: identical membership renders identical
    // content, and _stampWrite makes an identical re-save a causal no-op.
    // allComponents also feeds the pair pass below (elifant#6/#7): a strict
    // edge that never grows past two members is exactly the case MIN_SHELF
    // was designed to exclude from shelving, not to drop on the floor.
    const strictEdges = await _strictEdges();
    const allComponents = components(strictEdges);

    // Whole-component cohesion gate (0.26.0). A component big enough for
    // single-linkage chaining to have dragged in unrelated memories
    // (> SHELF_COHESION_MIN_SIZE) only binds as one shelf if its whole-set mean
    // pairwise distance clears SHELF_COHESION_CEILING; otherwise it is broken
    // into sub-groups that each clear SHELF_DECOMPOSE_CEILING on their own whole
    // mean. Small components bind exactly as before. Crisis rows are dropped
    // from the GROUPING math here (their vectors would skew a mean or bridge
    // two sub-groups), but the render loop below still re-fetches and
    // re-filters crisis content immediately before it writes — that, not this
    // pass, is elifant#17's shelving-override guarantee.
    const clusters = [];       // string[][] — feeds matchClusters + the render loop unchanged
    const recoveredPairs = []; // 2-member groups pulled back out by decomposition → the pair pass
    const fromSplit = new Set(); // indexes into clusters that came out of an oversized split (0.27.0)
    // The 0.26.0 gate, unchanged, as a closure — so a part split out of an
    // oversized component passes through the very same checks as a native one.
    // The one difference for a split part: a pair it sheds is HELD, not sent to
    // the Bell. A pair inside a mega-component was never an isolated two-memory
    // question, and a split can shed hundreds of them at once.
    const gate = async (comp, split) => {
      const keep = (c) => { if (split) fromSplit.add(clusters.length); clusters.push(c); };
      const det = await _memberDetails(comp);
      const grouping = det.filter((d) => !crisisMatch(d.content) && d.vec != null);
      if (grouping.length < MIN_SHELF) { keep(comp); return; }
      const names = grouping.map((d) => d.filename);
      if (names.length <= SHELF_COHESION_MIN_SIZE) { keep(comp); return; }
      const vecByName = new Map(grouping.map((d) => [d.filename, _parseVec(d.vec)]));
      if (meanPairwiseCohesion(names, vecByName) <= SHELF_COHESION_CEILING) { keep(comp); return; }
      receipt.componentsDecomposed++;
      for (const g of cohesiveSubclusters(names, vecByName, SHELF_DECOMPOSE_CEILING)) {
        if (g.length >= MIN_SHELF) {
          if (meanPairwiseCohesion(g, vecByName) > SHELF_COHESION_CEILING) { receipt.undecomposableGroups++; continue; }
          keep(g);
        } else if (g.length === 2) {
          if (split) receipt.pairsHeldFromSplit++; else recoveredPairs.push([...g].sort());
        }
        // singletons: dropped — same honest silence as an isolated node today
      }
    };
    for (const comp of allComponents) {
      if (comp.length < MIN_SHELF) continue;
      if (!exceedsCohesionCap(comp.length)) { await gate(comp, false); continue; }
      // Oversized: split on the tighter-floor ladder instead of skipping (0.27.0).
      receipt.oversizedComponentsFlagged++;
      const { parts, unsplit } = splitOversized(comp, strictEdges);
      if (parts.length) receipt.oversizedComponentsSplit++;
      receipt.oversizedComponentsUnsplit += unsplit.length;
      for (const part of parts) {
        if (part.length >= MIN_SHELF) await gate(part, true);
        else if (part.length === 2) receipt.pairsHeldFromSplit++;
      }
    }

    const shelves = await _liveShelves();
    const { clusterMatched, shelfTaken } = matchClusters(clusters, shelves);
    const shelfByName = new Map(shelves.map((s) => [s.filename, s]));

    // Fetched once per tick, only when a shelf might be written: the outside-
    // cluster contents that let the thread namer tell a subject from template
    // boilerplate. Bounded (newest 1000) so shelf naming never becomes an
    // O(history) read on a big library.
    let corpusRows = null;

    let newFromSplit = 0;
    for (let ci = 0; ci < clusters.length; ci++) {
      const rawCluster = clusters[ci];
      // 0.27.0 valve: a split can hand back dozens of clusters at once. Past
      // MAX_NEW_SHELVES_FROM_SPLIT new shelves this tick the rest wait — nothing
      // is written for them, so nothing is lost and the next tick finds them again.
      if (fromSplit.has(ci) && !clusterMatched.has(ci) && newFromSplit >= MAX_NEW_SHELVES_FROM_SPLIT) {
        receipt.shelvesDeferred++;
        continue;
      }
      const allDetails = await _memberDetails(rawCluster);
      // elifant#17: crisis-lexicon content NEVER blends into a derived row —
      // the shelving override. Filtered before the size gate, so a cluster
      // carried by crisis content simply never shelves; if the filter drops a
      // previously-claimed shelf below the minimum, release the claim so the
      // end-of-tick sweep archives it instead of leaving its old content live.
      const details = allDetails.filter((d) => !crisisMatch(d.content));
      const cluster = details.map((d) => d.filename);
      if (details.length < MIN_SHELF) {
        const claimed = clusterMatched.get(ci);
        if (claimed) shelfTaken.delete(claimed);
        continue;
      }
      if (corpusRows == null) {
        corpusRows = (await query(
          `SELECT filename, content FROM memories WHERE embedding IS NOT NULL AND ${SOURCE_WHERE}
           ORDER BY updated_at DESC LIMIT 1000`)).rows;
      }
      const inCluster = new Set(cluster);
      const outside = corpusRows.filter((r) => !inCluster.has(r.filename)).map((r) => r.content);
      const memberContents = details.map((d) => d.content);
      const thread = commonThread(memberContents, outside);
      // elifant#16: a cluster about a person who is not the keyholder still
      // shelves — a shelf is a receipted observation — but the shelf SAYS SO,
      // machine-readably, so the Mind never promotes it and inject surfaces
      // never re-voice it. Detection is guard.js's cluster-level pass.
      const thirdParty = thirdPartyCluster(memberContents, guardCtx);
      const members = details.map((d) => ({ filename: d.filename, day: String(d.updated_at).slice(0, 10) }));
      const content = renderShelf(members, thread, { thirdParty });

      let target = clusterMatched.get(ci);
      let existing = target ? shelfByName.get(target) : null;
      if (!target) {
        target = shelfSlug(cluster[0]);
        // Only a truly absent (or tombstoned) filename is free: a keyholder's
        // own file must never be overwritten, and a LIVE unmatched shelf must
        // not be reused either — the end-of-tick sweep would archive it right
        // after this write. A tombstoned shelf resurrecting under the same
        // name is a legitimate causal event (_stampWrite dominates the delete).
        for (let suffix = 2; ; suffix++) {
          const clash = await query('SELECT 1 FROM memories WHERE filename = $1 AND deleted_at IS NULL', [target]);
          if (!clash.rows[0]) break;
          target = shelfSlug(cluster[0]).replace(/\.md$/, `-${suffix}.md`);
        }
      }

      if (existing && existing.content === content) continue; // nothing changed — honest silence

      const vec = meanVector(details.map((d) => _parseVec(d.vec)));
      await setMemoryDerived(target, content, {
        updatedBy: 'keeper', layer: 'instance', embedding: vec,
        trustTier: trustTier.SYNTHESIZED, synthesizedVia: SHELVING_VIA,
      });
      receipt.shelvesWritten++;
      if (!existing && fromSplit.has(ci)) newFromSplit++;

      const oldMembers = new Set(existing ? existing.members : []);
      const added = cluster.filter((m) => !oldMembers.has(m));
      if (!existing) {
        await _emitThought('shelf',
          thread.length
            ? `${cluster.length} of your memories are about ${thread.join(', ')} — I put them on one shelf`
            : `${cluster.length} of your memories say similar things — I put them on one shelf`,
          { lens: 'connect', considered: cluster, released: [], shelf: target });
        receipt.thoughts++;
      } else if (added.length) {
        await _emitThought('shelf',
          thread.length
            ? `the ${thread.join(', ')} shelf grew — ${cluster.length} memories now`
            : `a shelf grew — ${cluster.length} similar memories now`,
          { lens: 'connect', considered: added, released: [], shelf: target });
        receipt.thoughts++;
      }
    }

    // A shelf whose cluster dissolved is archived — reversible, never deleted,
    // and its content still names everything it once held.
    for (const s of shelves) {
      if (!shelfTaken.has(s.filename)) {
        await setMemoryArchive(s.filename, true);
        receipt.shelvesArchived++;
      }
    }

    // Pairs — near-dup merge proposals (elifant#6) and contradiction asks
    // (elifant#7). Never a silent merge, never an auto-resolved contradiction:
    // both become a needs-decision capture, the Bell's producer, so the
    // keyholder decides. Sources are never touched (K-CARBON-4) — the pair
    // pass only ever reads and asks. Deliberately NOT fed into the Mind's
    // _candidates() interface (mind.js's reserved seam stays unused): that
    // would mean a pair of similar notes could climb toward pinned knowledge
    // on its own, which is a bigger call than either issue's acceptance
    // criterion asks for.
    // Native 2-member components, plus any pair the cohesion gate pulled back
    // out of an incoherent component it decomposed (0.26.0) — a near-dup or
    // contradiction that single-linkage had buried inside a mega-component is
    // exactly what elifant#6/#7 want to surface, not lose.
    const pairClusters = allComponents.filter((c) => c.length === 2).concat(recoveredPairs);
    const priorPairLedger = await _pairLedger();
    const nextPairLedger = {};
    for (const [a, b] of pairClusters) {
      const details = await _memberDetails([a, b]);
      if (details.length < 2) continue; // one side vanished mid-tick
      // elifant#17: crisis-lexicon content never surfaces, not even as a
      // question — the shelving override applies here exactly as it does to
      // shelves. The pair is simply skipped (and drops out of the ledger,
      // via nextPairLedger never gaining this key).
      if (details.some((d) => crisisMatch(d.content))) continue;
      const key = pairKey(a, b);
      const kind = classifyPair(details[0].content, details[1].content);
      const sig = details.map((d) => String(d.updated_at)).join('|');
      // updated_at is stamped to the WHOLE SECOND, so an edit that lands in the same second as the write before it
      // leaves `sig` unchanged (the CI flake of 2026-10-03: pipeline 18103, "a content edit resets the count", 1 !== 0).
      // The content hash is what an edit actually changes. A ledger entry written before it existed has no `hash`;
      // that reads as unchanged, so an upgrade never re-asks every open pair, and the hash is written back below.
      const hash = details.map((d) => String(d.content_hash || '')).join('|');
      const prior = priorPairLedger[key];
      const unchanged = !!(prior && prior.sig === sig && (prior.hash == null || prior.hash === hash));
      // elifant#15: an occurrence is "the same still-open ask" exactly when the
      // ledger already knows this pairKey AND its content-state (sig) has not
      // moved — the identical condition the near-dup/contradiction re-ask check
      // below already uses. A sig change means the keyholder edited one side:
      // that is an ACT, not a silent ignore, so the count restarts fresh.
      const sameOccurrence = unchanged;
      const askCount = sameOccurrence ? (Number(prior.askCount) || 1) + 1 : 1;
      const firstSeen = (sameOccurrence && prior.firstSeen) ? prior.firstSeen : now;
      let mannerProposed = sameOccurrence ? !!prior.mannerProposed : false;
      nextPairLedger[key] = { kind, sig, hash, askCount, firstSeen, mannerProposed };

      if (!(unchanged && prior.kind === kind)) {
        // unchanged from before elifant#15: the original near-dup/contradiction
        // ask, asked once per pair per content-state.
        const excerptA = _excerpt(details[0].content);
        const excerptB = _excerpt(details[1].content);
        await addCapture({
          source: 'keeper',
          type: 'needs-decision',
          data: {
            key, who: 'the keeper', kind,
            prompt: pairPrompt(kind, a, excerptA, b, excerptB),
            a: { filename: a, excerpt: excerptA },
            b: { filename: b, excerpt: excerptB },
          },
        });
        receipt[kind === 'contradiction' ? 'contradictions' : 'nearDups']++;
      }

      // elifant#15 — manner mismatch: the same pair has stayed open, unresolved,
      // and un-acted-upon for MANNER_MISMATCH_MIN_TICKS ticks running. Notice
      // it, propose (never enable) the general steering rule, and ask — once
      // per occurrence, and never again once the rule is already granted (that
      // would be nagging about a question the keyholder already answered).
      if (!mannerProposed && askCount >= MANNER_MISMATCH_MIN_TICKS) {
        const already = await getSteering(MANNER_STEERING_ID);
        if (!already || !already.enabled) {
          const proposalId = `${key}@${firstSeen}`;
          // The ONLY steering write this whole pass may ever make. proposeSteering
          // cannot enable a rule under any argument (elifant#11's grant floor) —
          // that is the structural guarantee this issue exists to prove holds.
          await proposeSteering({
            id: MANNER_STEERING_ID,
            name: MANNER_STEERING_NAME,
            content: MANNER_STEERING_CONTENT,
            mode: 'always',
            layer: 'instance',
            origin: 'learned',
            proposalId,
          });
          const excerptA = _excerpt(details[0].content);
          const excerptB = _excerpt(details[1].content);
          await addCapture({
            source: 'keeper',
            type: 'needs-decision',
            data: {
              key: `manner:${proposalId}`, who: 'the keeper', kind: 'manner-mismatch',
              prompt: mannerMismatchPrompt(a, b, kind, askCount, String(firstSeen).slice(0, 10)),
              // The receipts: which project (the pair), how many nudges, over
              // what period — exactly what elifant#15 asks a manner-mismatch
              // Bell item to carry.
              receipts: {
                pair: key, files: [a, b], excerpts: [excerptA, excerptB],
                underlyingKind: kind, askCount, firstSeen, lastSeen: now,
              },
              proposalId, steeringId: MANNER_STEERING_ID,
            },
          });
          receipt.mannerMismatches++;
        }
        // Latches either way: a proposal just asked, or the rule was already
        // granted by an earlier occurrence — neither case should re-check on
        // every subsequent tick this same pair stays open.
        mannerProposed = true;
        nextPairLedger[key].mannerProposed = true;
      }
    }
    // Rebuilt fresh each tick (not merged with priorPairLedger), so a pair
    // that no longer exists — grew into a shelf, dissolved, or one side was
    // edited/deleted — simply isn't carried forward. If the same two
    // memories re-converge later it is asked about fresh, which is honest:
    // whatever changed in between is itself worth a new question.
    await _setMeta(PAIR_LEDGER_KEY, JSON.stringify(nextPairLedger));

    await _setMeta('keeper_last_tick', JSON.stringify(receipt));
    return receipt;
  }

  async function status() {
    const [queue, edges, shelves, lastTick] = await Promise.all([
      query(`SELECT count(*)::int AS n FROM memories WHERE embedding IS NOT NULL AND neighbours_at IS NULL AND ${SOURCE_WHERE}`),
      query('SELECT count(*)::int AS n FROM memory_edges'),
      query(`SELECT count(*)::int AS n FROM memories WHERE synthesized_via = $1 AND deleted_at IS NULL AND archived = false`, [SHELVING_VIA]),
      _meta('keeper_last_tick'),
    ]);
    let last = null;
    try { last = lastTick ? JSON.parse(lastTick) : null; } catch { last = null; }
    return { queue: queue.rows[0].n, edges: edges.rows[0].n, shelves: shelves.rows[0].n, lastTick: last };
  }

  return { tick, status };
}

module.exports = {
  createKeeper,
  // pure helpers, exported for the test suite
  commonThread,
  meanVector,
  renderShelf,
  parseMembers,
  shelfSlug,
  components,
  matchClusters,
  parseVec: _parseVec,
  // 0.26.0 — shelf-cohesion gate: pure helpers, exported for the test suite
  cosDist: _cosDist,
  meanPairwiseCohesion,
  cohesiveSubclusters,
  exceedsCohesionCap,
  // 0.27.0 — oversized split: pure helper, exported for the test suite
  splitOversized,
  // elifant#6/#7 — near-dup/contradiction pair detection, pure and order-independent
  pairKey,
  hasNegation,
  classifyPair,
  pairPrompt,
  // elifant#6 follow-up — resolved-merge confirmation (index.js's confirmDuplicate)
  renderConfirmedDup,
  confirmedDupSlug,
  SHELVING_VIA,
  PAIR_LEDGER_KEY,
  FLOORS: {
    NEIGHBOUR_K, EDGE_KEEP_FLOOR, SHELF_EDGE_FLOOR, SHELF_BIND_FLOOR, MIN_SHELF, FIRST_LIGHT_MIN_CORPUS,
    SHELF_COHESION_MIN_SIZE, SHELF_COHESION_CEILING, SHELF_DECOMPOSE_CEILING, MAX_COHESION_COMPONENT_SIZE,
    OVERSIZED_SPLIT_FLOORS, MAX_NEW_SHELVES_FROM_SPLIT,
  },
  // elifant#15 — manner-mismatch notice: pure helper + the tunables/ids a test
  // needs to assert against without hardcoding this file's internals twice.
  mannerMismatchPrompt,
  MANNER_MISMATCH_MIN_TICKS,
  MANNER_STEERING_ID,
  MANNER_STEERING_NAME,
  MANNER_STEERING_CONTENT,
};
