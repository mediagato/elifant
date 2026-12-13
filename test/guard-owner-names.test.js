/**
 * The Guard's one seam — owner names (0.27.0).
 *
 * The name detector reads every mid-sentence capitalized word as a person, so
 * a memory that names the keyholder was held as being about someone else.
 * The seam lets the keyholder say which names are theirs. What is pinned here
 * is as much what the seam CANNOT do as what it does:
 *
 *   - omitted, every detector answers exactly as before;
 *   - it removes the keyholder's own name tokens and nothing else: another
 *     name, a pronoun, a relation noun, a denylisted domain and the crisis
 *     lexicon all still hold;
 *   - a list that would widen it (a pronoun, a relation noun, too many
 *     tokens) is refused when set and ignored whole when handed in raw;
 *   - only setOwnerNames writes it; a tick reads it.
 *
 * Run with: node --test test/guard-owner-names.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const guard = require('../src/guard.js');
const brain = require('../src/index.js');

const SAM = { ownerNames: ['sam', 'okafor'] };
const DIM = 384;

function normalize(v) {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}
function nearVec(axis, tilt, eps = 0.15) {
  const v = new Array(DIM).fill(0);
  v[axis] = 1;
  v[tilt] = eps;
  return normalize(v);
}

// ── pure ─────────────────────────────────────────────────────────────────

test('normalizeOwnerNames: splits, lowercases, dedupes; refuses what would widen the seam', () => {
  assert.deepEqual(guard.normalizeOwnerNames('Sam Okafor'), ['sam', 'okafor']);
  assert.deepEqual(guard.normalizeOwnerNames(['Sam', 'SAM', 'Sammy-Jo', 'O']), ['sam', 'sammy', 'jo'],
    'case-folded, deduped, hyphen split, one-letter fragments dropped');
  assert.deepEqual(guard.normalizeOwnerNames(null), []);
  assert.deepEqual(guard.normalizeOwnerNames([]), []);
  assert.throws(() => guard.normalizeOwnerNames(['her']), /cannot be an owner name/, 'a pronoun would switch off a different check');
  assert.throws(() => guard.normalizeOwnerNames(['Boss']), /cannot be an owner name/, 'so would a relation noun');
  assert.throws(() => guard.normalizeOwnerNames([42]), /must be strings/);
  const many = Array.from({ length: guard.OWNER_NAME_MAX + 1 }, (_, i) => 'name' + String.fromCharCode(97 + i));
  assert.throws(() => guard.normalizeOwnerNames(many), /at most/);
  assert.equal(guard.normalizeOwnerNames(many.slice(0, guard.OWNER_NAME_MAX)).length, guard.OWNER_NAME_MAX,
    'control: the cap itself is allowed');
});

// elifant#87: a name with an accent was cut at the accent ("José" -> "jos"), and the stored fragment then cleared a different person who is
// called Jos. The memory's text and the stored name are split by the same rule now, so each side reads "José" as one token.
const ASKED = (who) => `I noted that ${who} prefers short replies in the morning`;
const dispo = (content, owner) => guard.injectDisposition({ content, trust_tier: 'tier-1-keyholder-direct' }, { ownerNames: owner });

test('normalizeOwnerNames keeps the letters of an accented name whole, however it was typed', () => {
  assert.deepEqual(guard.normalizeOwnerNames('José Peña'), ['josé', 'peña']);
  assert.deepEqual(guard.normalizeOwnerNames(['Zoë']), ['zoë']);
  assert.deepEqual(guard.normalizeOwnerNames('José'), ['josé'], 'e + a combining accent is the same name as the one-character é');
  assert.deepEqual(guard.normalizeOwnerNames("Sam O'Brien"), ['sam', 'brien'], 'CONTROL: an apostrophe still splits, as before');
  assert.deepEqual(guard.normalizeOwnerNames('Sam Okafor'), ['sam', 'okafor'], 'CONTROL: plain names are unchanged');
  assert.throws(() => guard.normalizeOwnerNames(['Élève', 'her']), /cannot be an owner name/, 'CONTROL: the refusals still hold beside an accented name');
});

test('an accented owner name clears a memory about that person, and not about the person whose name is its fragment', () => {
  assert.equal(dispo(ASKED('José'), ['José']), 'plain', 'the keyholder\'s own name, accent and all');
  assert.equal(dispo(ASKED('José'), ['José']), 'plain', 'typed with a combining accent in the memory');
  assert.equal(dispo(ASKED('Jos'), ['José']), 'mark-third-party', 'a different person called Jos is still someone else');
  assert.equal(dispo(ASKED('Zoë'), ['Zoë']), 'plain');
  assert.equal(dispo(ASKED('Zo'), ['Zoë']), 'mark-third-party', 'and so is Zo');
  assert.equal(dispo('I noted that José told Dave to send short replies', ['José']), 'mark-third-party', 'José does not clear Dave');
  assert.equal(dispo(ASKED('José'), undefined), 'mark-third-party', 'CONTROL: with no owner names the name still marks the memory');
  assert.equal(dispo(ASKED('Sam'), ['Sam']), 'plain', 'CONTROL: the plain name still works');
});

test('an accented capitalized word in a memory is read whole, so it is a name and not a fragment of one', () => {
  const names = (t) => [...guard.nameTokens(t).mid].sort();
  assert.deepEqual(names('I told José about Zoë and Dave'), ['dave', 'josé', 'zoë']);
  assert.deepEqual(names('I told Sam about McDonald'), ['mc', 'sam'], 'CONTROL: a capital inside a word is still not a token start');
  assert.deepEqual(names('NASA said that ÉCOLE closed'), [], 'CONTROL: an all-capitals word is still not a name');
});

test('a name glued to an emoji or a mark that is not part of a word is still a name (review of !73)', () => {
  const names = (t) => [...guard.nameTokens(t).mid].sort();
  assert.deepEqual(names('I told ✔️Dave about it'), ['dave'], 'a checkmark and its variation selector');
  assert.deepEqual(names('I told 1️⃣Dave about it'), ['dave'], 'a keycap');
  assert.deepEqual(names('I told ❤️Dave about it'), ['dave'], 'a heart');
  assert.deepEqual(names('I told ͏Dave about it'), ['dave'], 'a grapheme joiner alone');
  assert.deepEqual(names('I told Sam about McDonald'), ['mc', 'sam'], 'CONTROL: a capital after a letter is still a mid-word tail');
  assert.deepEqual(names('I told Sam about MaćDonald'), ['mać', 'sam'], 'CONTROL: a letter with its own mark still counts as a letter');
  assert.deepEqual(names("I told Sam about O'Brien and 3Dave"), ['sam'], 'CONTROL: an apostrophe or a digit before a capital is still a mid-word tail');
});

test('thirdPartySignal: the keyholder\'s own name stops signalling, and only that', () => {
  const own = 'this week Sam decided to ship the small fix first';
  assert.equal(guard.thirdPartySignal(own), true, 'control: without the seam the name is a third party, as before');
  assert.equal(guard.thirdPartySignal(own, SAM), false, 'with the seam the keyholder\'s name is not a third party');
  assert.equal(guard.thirdPartySignal('this week Sam Okafor decided to ship', SAM), false, 'every owner token is covered');

  assert.equal(guard.thirdPartySignal('this week Sam told Dave the plan', SAM), true, 'another name still signals');
  assert.equal(guard.thirdPartySignal('this week Sam changed his mind', SAM), true, 'a pronoun still signals');
  assert.equal(guard.thirdPartySignal('this week Sam met a client', SAM), true, 'a relation noun still signals');
  assert.equal(guard.thirdPartySignal('this week Samantha decided to ship', SAM), true, 'a longer name is a different name');
});

test('a malformed list is ignored whole — it fails toward "still a third party"', () => {
  const own = 'this week Sam decided to ship the small fix first';
  assert.equal(guard.thirdPartySignal(own, { ownerNames: ['sam', 'her'] }), true, 'one bad token voids the list');
  assert.equal(guard.thirdPartySignal(own, { ownerNames: 7 }), true);
  assert.equal(guard.thirdPartySignal(own, { ownerNames: [] }), true, 'an empty list changes nothing');
  assert.equal(guard.thirdPartySignal(own, {}), true);
  assert.equal(guard.thirdPartySignal(own, { ownerNames: new Set(['sam']) }), false, 'control: a Set of tokens is accepted');
});

test('thirdPartyCluster / promotionGuard: a cluster about the keyholder climbs; the other floors do not move', () => {
  const about = [
    'this week Sam decided to ship the small fix first',
    'for releases Sam prefers a short changelog',
    'before stopping Sam reviews the open list',
  ];
  assert.equal(guard.thirdPartyCluster(about), true, 'control: held before');
  assert.equal(guard.promotionGuard(about), 'third-party');
  assert.equal(guard.thirdPartyCluster(about, SAM), false);
  assert.equal(guard.promotionGuard(about, SAM), null, 'free to climb');

  const aboutDave = ['so tired of covering for Dave', 'Dave was late again', 'again Dave missed the handoff'];
  assert.equal(guard.promotionGuard(aboutDave, SAM), 'third-party', 'a cluster about someone else is still refused');

  const health = ['Sam started the new medication', 'the medication dose went up', 'a diagnosis at last'];
  assert.equal(guard.promotionGuard(health, SAM), 'domain:health', 'the domain denylist never consults the seam');
  const crisis = ['Sam wrote: i want to die', 'a plain note', 'another plain note'];
  assert.equal(guard.promotionGuard(crisis, SAM), 'crisis', 'neither does the crisis lexicon');
});

test('injectDisposition: own-name content injects plain; a marked or crisis row is still held', () => {
  const own = { content: 'for releases Sam prefers a short changelog', trust_tier: 'tier-1-keyholder-direct' };
  assert.equal(guard.injectDisposition(own), 'mark-third-party', 'control: wrapped before');
  assert.equal(guard.injectDisposition(own, SAM), 'plain');
  const marked = { content: `# on this shelf: 3 memories\n${guard.THIRD_PARTY_MARK}\n\n- a.md (2026-07-01)\n`, trust_tier: 'tier-2-synthesized' };
  assert.equal(guard.injectDisposition(marked, SAM), 'hold', 'a row that carries the mark is held whatever the names say');
  assert.equal(guard.injectDisposition({ content: 'Sam wrote about wanting to hurt myself' }, SAM), 'hold');
});

// ── through the kernel ───────────────────────────────────────────────────

test('setOwnerNames persists, refuses a bad list, and a shelf about the keyholder loses the mark on the next tick', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-'));
  await brain.init(dir);
  assert.deepEqual(await brain.getOwnerNames(), [], 'none until the keyholder says');
  await assert.rejects(() => brain.setOwnerNames(['her']), /cannot be an owner name/);
  assert.deepEqual(await brain.getOwnerNames(), [], 'a refused list stores nothing');

  await brain.setMemory('ships-small.md', 'this week Sam decided to ship the small fix first', 'test', 'instance', nearVec(0, 1));
  await brain.setMemory('short-changelog.md', 'for releases Sam prefers a short changelog', 'test', 'instance', nearVec(0, 2));
  await brain.setMemory('friday-review.md', 'before stopping Sam reviews the open list', 'test', 'instance', nearVec(0, 3));

  await brain.keeperTick({ mind: false });
  const shelfName = (await brain.getCaptures({ source: 'thought' }))[0].data.shelf;
  const before = (await brain.getMemory(shelfName)).content;
  assert.ok(before.includes(guard.THIRD_PARTY_MARK), 'control: with no owner names the shelf is marked as about a third party');

  assert.deepEqual(await brain.setOwnerNames('Sam Okafor'), ['sam', 'okafor']);
  await brain.keeperTick({ mind: false });
  const after = (await brain.getMemory(shelfName)).content;
  assert.ok(!after.includes(guard.THIRD_PARTY_MARK), 'the same shelf, re-rendered, no longer carries the mark');
  assert.deepEqual(new Set(after.match(/^- \S+/gm)), new Set(before.match(/^- \S+/gm)), 'same members: only the mark moved');

  await brain.close();
  await brain.init(dir);
  assert.deepEqual(await brain.getOwnerNames(), ['sam', 'okafor'], 'the list survives a restart');
  assert.deepEqual(await brain.setOwnerNames([]), [], 'an empty list clears it');
  assert.deepEqual(await brain.getOwnerNames(), []);
  await brain.close();
});
