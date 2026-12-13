/**
 * Text-only search (elifantic/elifant#24): searchMemories({ queryText }) with no
 * queryEmbedding ranks by lexical BM25 + pin-aware recency + pin-aware strength,
 * returns only rows with a non-zero BM25 score, and leaves distance null.
 *
 * Embeddings here are synthetic; the semantic path is covered by semantic-search.test.js
 * and relevance-floors.test.js, which this file does not replace.
 *
 * Run with: node --test test/text-only-search.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../src/index.js');

const DIM = 384;
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'brain-textonly-'));
function axisVec(axis) { const v = new Array(DIM).fill(0); v[axis] = 1; return v; }

async function fresh() {
  const dir = tmpDir();
  await brain.init(dir);
  return dir;
}

test('SEARCH_TEXT_ONLY is exported for feature detection', () => {
  assert.equal(brain.SEARCH_TEXT_ONLY, true);
});

test('finds a row by a word in its content, with no embedding stored or given', async () => {
  await fresh();
  await brain.setMemory('kiln.md', 'Cone 6 oxidation, 8h hold, schedule for the kiln.');
  await brain.setMemory('garden.md', 'Tomatoes need staking by June.');

  const hits = await brain.searchMemories({ queryText: 'kiln schedule', k: 5 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].filename, 'kiln.md');
  assert.equal(hits[0].content, 'Cone 6 oxidation, 8h hold, schedule for the kiln.');
  assert.deepEqual(Object.keys(hits[0]).sort(),
    ['content', 'distance', 'filename', 'layer', 'lexical', 'pinned', 'rerank_score', 'strength', 'trust_tier', 'updated_at'],
    'the hybrid row shape plus lexical');
  await brain.close();
});

test('a query that matches nothing returns [] (control: the same store returns the row for a word that is there)', async () => {
  await fresh();
  await brain.setMemory('newest.md', 'Something written just now about pottery glazes.');
  await brain.setMemory('older.md', 'Notes on firing schedules.');

  assert.deepEqual(await brain.searchMemories({ queryText: 'zeppelin' }), [],
    'no word matches: [] and never the newest rows by recency alone');
  const control = await brain.searchMemories({ queryText: 'firing' });
  assert.deepEqual(control.map((h) => h.filename), ['older.md'], 'CONTROL: a word that is there finds its row');
  await brain.close();
});

test('a substring that is not a whole word scores zero and is not returned', async () => {
  await fresh();
  await brain.setMemory('kilns.md', 'Notes on kilns and kilnwork.');   // contains "kiln" as a substring only
  assert.deepEqual(await brain.searchMemories({ queryText: 'kiln' }), [], 'BM25 matches whole words: a zero score is not a hit');
  await brain.setMemory('kiln.md', 'The kiln is hot.');
  assert.deepEqual((await brain.searchMemories({ queryText: 'kiln' })).map((h) => h.filename), ['kiln.md'], 'CONTROL: the whole word is');
  await brain.close();
});

test('a query of stop-words only matches nothing', async () => {
  await fresh();
  await brain.setMemory('a.md', 'the quick brown fox');
  assert.deepEqual(await brain.searchMemories({ queryText: 'the and of' }), []);
  await brain.close();
});

test('distance is null on every hit', async () => {
  await fresh();
  await brain.setMemory('a.md', 'alpha beta gamma', 'test', 'instance', axisVec(1));
  await brain.setMemory('b.md', 'alpha delta');
  const hits = await brain.searchMemories({ queryText: 'alpha' });
  assert.equal(hits.length, 2);
  for (const h of hits) { assert.strictEqual(h.distance, null); assert.strictEqual(h.lexical, true); }
  await brain.close();
});

test('isRelevant: a lexical hit is not relevant at strict and is relevant at loose; nothing else moved (main\'s null rule stands)', async () => {
  assert.equal(brain.isRelevant({ distance: null, lexical: true }, 'strict'), false, 'ambient injection never fires on a word match alone');
  assert.equal(brain.isRelevant({ distance: null, lexical: true }, 'loose'), true, 'a keyholder-initiated read may act on it');
  // CONTROLS: the rest of the rule is main's, byte for byte.
  assert.equal(brain.isRelevant({ distance: null }, 'strict'), true, 'CONTROL: a null distance WITHOUT lexical is still relevant (main)');
  assert.equal(brain.isRelevant({ distance: 0.1, lexical: false }, 'strict'), true, 'CONTROL: lexical must be exactly true');
  assert.equal(brain.isRelevant({ distance: 0.1 }, 'strict'), true);
  assert.equal(brain.isRelevant({ distance: 0.9 }, 'loose'), false);
  assert.equal(brain.isRelevant({}), true);
  assert.deepEqual(brain.filterRelevant([{ distance: null, lexical: true }, { distance: 0.1 }, {}], 'strict'), [{ distance: 0.1 }, {}]);
  assert.equal(brain.filterRelevant([{ distance: null, lexical: true }], 'loose').length, 1);

  await fresh();
  await brain.setMemory('a.md', 'alpha beta');
  const hits = await brain.searchMemories({ queryText: 'alpha' });
  assert.equal(hits.length, 1);
  assert.deepEqual(brain.filterRelevant(hits, 'strict'), [], 'a real text-only hit is dropped at strict');
  assert.equal(brain.filterRelevant(hits, 'loose').length, 1, 'and kept at loose');
  await brain.close();
});

test('the pool is every live row that contains a query word: 40 rows, only the OLDEST has the word, and it is found', async () => {
  await fresh();
  await brain.setMemory('oldest.md', 'the zephyrine note');
  await new Promise((r) => setTimeout(r, 1100));   // the 39 below are newer by more than a clock tick
  for (let i = 0; i < 39; i++) await brain.setMemory(`filler${i}.md`, `unrelated filler number ${i}`);
  const hits = await brain.searchMemories({ queryText: 'zephyrine', k: 5 });
  assert.deepEqual(hits.map((h) => h.filename), ['oldest.md'], 'recency does not decide who is scored; containing the word does');
  await brain.close();
});

test('the pool is bounded at 400 rows (the bound the d.ts states): 401 matching rows score only the 400 best', async () => {
  const dir = await fresh();
  void dir;
  // The row that matches TWO words sorts first into the pool even though it is the oldest.
  await brain.setMemory('both.md', 'quillon hobnail');
  await new Promise((r) => setTimeout(r, 1100));
  for (let i = 0; i < 400; i++) await brain.setMemory(`one${i}.md`, `quillon ${i}`);
  const hits = await brain.searchMemories({ queryText: 'quillon hobnail', k: 500 });
  assert.equal(hits.length, 400, 'the pool holds at most 400 rows');
  assert.ok(hits.some((h) => h.filename === 'both.md'), 'CONTROL: the row with the most matched words is in the pool, newest or not');
  await brain.close();
});

test('neither queryEmbedding nor queryText throws the new message', async () => {
  await fresh();
  for (const args of [{}, { k: 3 }, { queryText: '' }, { queryText: '   ' }, { queryText: null }, undefined]) {
    await assert.rejects(brain.searchMemories(args), /^Error: searchMemories: queryEmbedding or queryText is required$/);
  }
  await brain.close();
});

test('a row with no embedding is found, and what the semantic path does with the same row (excludes it)', async () => {
  await fresh();
  await brain.setMemory('no-vec.md', 'pottery wheel maintenance log');
  await brain.setMemory('with-vec.md', 'pottery kiln log', 'test', 'instance', axisVec(2));

  const text = await brain.searchMemories({ queryText: 'pottery log' });
  assert.deepEqual(text.map((h) => h.filename).sort(), ['no-vec.md', 'with-vec.md'], 'text-only finds both');

  const semantic = await brain.searchMemories({ queryEmbedding: axisVec(2), k: 10 });
  assert.deepEqual(semantic.map((h) => h.filename), ['with-vec.md'], 'the semantic path never returns the row with no embedding');
  const hybrid = await brain.searchMemories({ queryEmbedding: axisVec(2), queryText: 'pottery log', k: 10 });
  assert.deepEqual(hybrid.map((h) => h.filename), ['with-vec.md'], 'nor does the hybrid path');
  await brain.close();
});

test('ranking: more matching words first; a pinned row wins a tie; recency alone cannot admit a row', async () => {
  await fresh();
  await brain.setMemory('one-word.md', 'glaze notes');
  await brain.setMemory('two-words.md', 'glaze firing notes');
  const hits = await brain.searchMemories({ queryText: 'glaze firing' });
  assert.equal(hits[0].filename, 'two-words.md', 'the row with both words ranks first');
  assert.equal(hits.length, 2);

  // The pinned twin is OLDER by more than a clock tick, so only the pin-aware legs can put it
  // first (on a timestamp tie the sort's own pinned tie-break would hide a missing pin leg).
  await brain.setMemory('twin-a.md', 'raku tongs');
  await new Promise((r) => setTimeout(r, 1200));
  await brain.setMemory('twin-b.md', 'raku tongs');
  await brain.setMemoryPin('twin-a.md', true);
  const tie = await brain.searchMemories({ queryText: 'raku' });
  assert.equal(tie[0].filename, 'twin-a.md', 'pin-aware recency and strength lift the pinned twin');
  await brain.close();
});

test('filters: layer, prefix and includeArchived behave as on the semantic path', async () => {
  await fresh();
  await brain.setMemory('proj/a.md', 'cobalt wash', 'test', 'instance');
  await brain.setMemory('other/b.md', 'cobalt wash', 'test', 'pattern');
  await brain.setMemory('proj/old.md', 'cobalt archived');
  await brain.setMemoryArchive('proj/old.md', true);

  assert.deepEqual((await brain.searchMemories({ queryText: 'cobalt', prefix: 'proj/' })).map((h) => h.filename), ['proj/a.md']);
  assert.deepEqual((await brain.searchMemories({ queryText: 'cobalt', layer: 'pattern' })).map((h) => h.filename), ['other/b.md']);
  const all = (await brain.searchMemories({ queryText: 'cobalt', includeArchived: true })).map((h) => h.filename).sort();
  assert.deepEqual(all, ['other/b.md', 'proj/a.md', 'proj/old.md']);
  assert.ok(!(await brain.searchMemories({ queryText: 'cobalt' })).some((h) => h.filename === 'proj/old.md'), 'archived excluded by default');
  await brain.close();
});

test('k limits the hits', async () => {
  await fresh();
  for (let i = 0; i < 6; i++) await brain.setMemory(`n${i}.md`, `shared word number ${i}`);
  assert.equal((await brain.searchMemories({ queryText: 'shared', k: 3 })).length, 3);
  await brain.close();
});

test('recall attribution: keyholder counts and logs; unattributed counts nothing; a bad origin throws', async () => {
  await fresh();
  await brain.setMemory('a.md', 'enamel recipe');

  await brain.searchMemories({ queryText: 'enamel' });
  assert.deepEqual(await brain.getRecallCounts(), [], 'an unattributed text search counts nothing');

  await brain.searchMemories({ queryText: 'enamel', recall: 'keyholder' });
  const counts = await brain.getRecallCounts();
  assert.equal(counts.length, 1);
  assert.equal(counts[0].filename, 'a.md');
  assert.equal(counts[0].access_count, 1);
  const log = await brain.getRecallLog();
  assert.equal(log.length, 1);
  assert.equal(log[0].origin, 'keyholder');
  assert.equal(log[0].hit_count, 1);
  assert.equal(log[0].counted_count, 1);
  assert.equal(log[0].top_distance, null, 'no distance to report');

  await brain.searchMemories({ queryText: 'enamel', recall: 'housekeeping' });
  assert.equal((await brain.getRecallCounts())[0].access_count, 1, 'housekeeping never counts');

  await assert.rejects(brain.searchMemories({ queryText: 'enamel', recall: 'bogus' }), /unknown recall origin "bogus"/);
  await brain.close();
});

test('recall counting follows main: _recordRecall keeps its loose filter, so a lexical hit is counted (and a hit that fails loose is not)', async () => {
  await fresh();
  await brain.setMemory('a.md', 'enamel recipe');
  await brain.searchMemories({ queryText: 'enamel', recall: 'keyholder' });
  const log = await brain.getRecallLog();
  assert.equal(log[0].hit_count, 1);
  assert.equal(log[0].counted_count, 1, 'passes isRelevant(hit, "loose"), exactly the filter main has');
  // CONTROL: the same filter does drop a hit that fails loose (a far semantic hit).
  await brain.setMemory('far.md', 'enamel far', 'test', 'instance', axisVec(5));
  await brain.searchMemories({ queryEmbedding: axisVec(6), k: 5, recall: 'keyholder' });
  const log2 = await brain.getRecallLog();
  const far = log2.find((l) => l.hit_count >= 1 && l.counted_count === 0);
  assert.ok(far, 'CONTROL: an orthogonal semantic hit is logged but not counted');
  await brain.close();
});

test('a recalled row gains strength on the next text-only search', async () => {
  await fresh();
  await brain.setMemory('a.md', 'enamel recipe one');
  await brain.setMemory('b.md', 'enamel recipe two');
  const before = await brain.searchMemories({ queryText: 'enamel recipe' });
  assert.ok(before.every((h) => h.strength === 0));
  await brain.searchMemories({ queryText: 'enamel recipe two', k: 1, recall: 'keyholder' });
  const after = await brain.searchMemories({ queryText: 'enamel' });
  const b = after.find((h) => h.filename === 'b.md');
  assert.ok(b.strength > 0, 'the strength leg reads the access counters');
  await brain.close();
});

test('the semantic path is unchanged: queryEmbedding alone and with queryText still return a numeric distance', async () => {
  await fresh();
  await brain.setMemory('v.md', 'enamel recipe', 'test', 'instance', axisVec(3));
  const base = await brain.searchMemories({ queryEmbedding: axisVec(3), k: 1 });
  assert.equal(typeof base[0].distance, 'number');
  const hybrid = await brain.searchMemories({ queryEmbedding: axisVec(3), queryText: 'enamel', k: 1 });
  assert.equal(typeof hybrid[0].distance, 'number');
  assert.ok(hybrid[0].distance < 0.001);
  await brain.close();
});
