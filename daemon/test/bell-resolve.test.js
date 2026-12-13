/**
 * The Bell's resolve path, end to end through the real router.
 *
 *   seed an open ask  →  GET /api/needs-decision lists it
 *   POST /api/needs-decision/resolve  →  appends {key, resolved:true, …}
 *   GET /api/needs-decision  →  the item has left the open list
 *   the ORIGINAL capture is untouched (append-only — captures are an event log)
 *   the RESOLUTION capture is inspectable (verb + prompt/who/asked_ts echoed)
 *
 * Every negative reading is paired with a positive control through the same harness (the resolve-happy-path test runs
 * first and proves the harness can seed, list, and resolve), so a 404 here is a real 404, not a broken setup.
 *
 * Run with: node --test test/bell-resolve.test.js   (from daemon/)
 */
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { startDaemon, brain, config } = require('./_inproc');
const bell = require('../src/bell');

let d;

before(async () => { d = await startDaemon(); });
after(async () => { await d.close(); });

async function request(reqPath, method = 'GET', body = undefined) {
  const r = body === undefined ? await d.request(reqPath, { method }) : await d.json(reqPath, method, body);
  return { status: r.status, body: r.text };
}

async function openKeys() {
  const res = await request('/api/needs-decision');
  assert.equal(res.status, 200);
  return JSON.parse(res.body).open.map((c) => c.key);
}

// A minute in the past, so the resolution's now-stamp is strictly newer than the
// ask even on a fast machine (realistic too — an ask always precedes its answer).
function askedAgo(ms = 60000) { return new Date(Date.now() - ms).toISOString(); }

// ── the acceptance path, end to end ─────────────────────────────────────────

test('resolve closes an open decision without touching the original capture', async () => {
  const seedData = { key: 'deploy-blue', prompt: 'Ship the blue build?', who: 'test-agent', link: 'https://example.com/run/1' };
  await brain.addCapture({ source: 'test-agent', type: 'needs-decision', data: seedData, ts: askedAgo() });

  // Open list shows it (positive control for the harness: seed → feed works).
  assert.ok((await openKeys()).includes('deploy-blue'), 'seeded decision must appear open');

  // Resolve through the new route.
  const res = await request('/api/needs-decision/resolve', 'POST', { key: 'deploy-blue' });
  assert.equal(res.status, 200);
  const d = JSON.parse(res.body);
  assert.equal(d.resolved, 'deploy-blue');
  assert.equal(d.resolution, 'dealt-with');
  assert.ok(d.capture && d.capture.id, 'response carries the resolution capture receipt');

  // Gone from the open list (the acceptance criterion).
  assert.ok(!(await openKeys()).includes('deploy-blue'), 'resolved decision must leave the open list');

  // Append, never mutate: BOTH rows exist. The original's data is byte-for-byte
  // what was seeded (no resolved flag stamped onto history)…
  const rows = await brain.getCaptures({ type: 'needs-decision', limit: 100 });
  const forKey = rows.filter((r) => r.data && r.data.key === 'deploy-blue');
  assert.equal(forKey.length, 2, 'ask + resolution — two rows, not one mutated row');
  const original = forKey.find((r) => !r.data.resolved);
  assert.ok(original, 'the original ask still exists unresolved');
  assert.deepEqual(original.data, seedData, 'the original capture is untouched');

  // …and the resolution is a real, inspectable record of what was decided,
  // not a boolean that erased the story.
  const resolution = forKey.find((r) => r.data.resolved === true);
  assert.ok(resolution, 'the resolution capture exists');
  assert.equal(String(resolution.id), String(d.capture.id));
  assert.equal(resolution.source, 'bowl');
  assert.equal(resolution.data.resolution, 'dealt-with');
  assert.equal(resolution.data.resolved_by, 'a local writer', 'no key and an observed default: not the keyholder (elifant#65)');
  assert.equal(resolution.data.prompt, 'Ship the blue build?');
  assert.equal(resolution.data.who, 'test-agent');
  assert.equal(typeof resolution.data.asked_ts, 'number');
});

test('a KEYLESS ask is still resolvable via its fallback feed key', async () => {
  // openDecisions falls back to receipt, then to the ms-epoch ts, as the de-dupe
  // key; needsDecisionFeed exposes that same string, and echoing it back must
  // close the same bucket. This is the round-trip that makes every open item
  // actionable, not just the well-formed ones.
  await brain.addCapture({ source: 'test-agent', type: 'needs-decision', data: { prompt: 'No key on this one' }, ts: askedAgo(120000) });
  const res0 = await request('/api/needs-decision');
  const item = JSON.parse(res0.body).open.find((c) => c.prompt === 'No key on this one');
  assert.ok(item, 'keyless ask appears open');
  assert.match(item.key, /^\d+$/, 'fallback key is the stringified ms-epoch ts');

  const res = await request('/api/needs-decision/resolve', 'POST', { key: item.key });
  assert.equal(res.status, 200);
  assert.ok(!(await openKeys()).includes(item.key), 'keyless ask resolved via fallback key');
});

test('a custom resolution verb is recorded (verbs another producer passes)', async () => {
  await brain.addCapture({ source: 'test-agent', type: 'needs-decision', data: { key: 'steer-1', prompt: 'Adopt the proposal?', who: 'keeper' }, ts: askedAgo() });
  const res = await request('/api/needs-decision/resolve', 'POST', { key: 'steer-1', resolution: 'granted' });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).resolution, 'granted');
  const rows = await brain.getCaptures({ type: 'needs-decision', limit: 100 });
  const resolution = rows.find((r) => r.data && r.data.key === 'steer-1' && r.data.resolved === true);
  assert.equal(resolution.data.resolution, 'granted');
});

// ── refusal paths (each has the happy-path above as its positive control) ────

test('resolving a phantom key is a 404, not a silent junk append', async () => {
  const beforeRows = (await brain.getCaptures({ type: 'needs-decision', limit: 100 })).length;
  const res = await request('/api/needs-decision/resolve', 'POST', { key: 'never-existed' });
  assert.equal(res.status, 404);
  assert.match(JSON.parse(res.body).error, /no open decision/);
  const afterRows = (await brain.getCaptures({ type: 'needs-decision', limit: 100 })).length;
  assert.equal(afterRows, beforeRows, 'nothing was written');
});

test('double-resolving is a 404 (no longer open), and appends nothing', async () => {
  await brain.addCapture({ source: 'test-agent', type: 'needs-decision', data: { key: 'twice', prompt: 'Only once?' }, ts: askedAgo() });
  assert.equal((await request('/api/needs-decision/resolve', 'POST', { key: 'twice' })).status, 200);
  const beforeRows = (await brain.getCaptures({ type: 'needs-decision', limit: 100 })).length;
  const res = await request('/api/needs-decision/resolve', 'POST', { key: 'twice' });
  assert.equal(res.status, 404);
  const afterRows = (await brain.getCaptures({ type: 'needs-decision', limit: 100 })).length;
  assert.equal(afterRows, beforeRows, 'the second resolve wrote nothing');
});

test('input validation: key required, resolution must be a non-empty string', async () => {
  assert.equal((await request('/api/needs-decision/resolve', 'POST', {})).status, 400);
  assert.equal((await request('/api/needs-decision/resolve', 'POST', { key: '   ' })).status, 400);
  assert.equal((await request('/api/needs-decision/resolve', 'POST', { key: 42 })).status, 400);
  await brain.addCapture({ source: 'test-agent', type: 'needs-decision', data: { key: 'val-1', prompt: 'x' }, ts: askedAgo() });
  assert.equal((await request('/api/needs-decision/resolve', 'POST', { key: 'val-1', resolution: '' })).status, 400);
  assert.equal((await request('/api/needs-decision/resolve', 'POST', { key: 'val-1', resolution: 7 })).status, 400);
  // …and the decision is still open afterwards (the rejects really wrote nothing).
  assert.ok((await openKeys()).includes('val-1'));
});

// ── resolving 'merge' also confirms the pair ───────────────────────────────

test('resolving a near-dup ask with merge confirms the pair to the kernel', async () => {
  await brain.setMemory('mg-a.md', 'the router password is on the sticker', 'test', 'instance');
  await brain.setMemory('mg-b.md', 'the sticker has the router password', 'test', 'instance');
  await brain.addCapture({
    source: 'keeper', type: 'needs-decision',
    data: {
      key: 'mg-pair', who: 'the keeper', kind: 'near-dup',
      prompt: 'these say the same thing',
      a: { filename: 'mg-a.md', excerpt: 'the router password is on the sticker' },
      b: { filename: 'mg-b.md', excerpt: 'the sticker has the router password' },
    },
    ts: askedAgo(),
  });
  assert.ok((await openKeys()).includes('mg-pair'));

  // A face that stores its writers' words as the keyholder's own may merge; a keyless observed daemon may not (keyless-vouch.test.js).
  config.configure({ defaultWriteTier: 'tier-1-keyholder-direct' });
  const res = await request('/api/needs-decision/resolve', 'POST', { key: 'mg-pair', resolution: 'merge' });
  config.configure({ defaultWriteTier: 'tier-3-observed-external' });
  assert.equal(res.status, 200);
  const d = JSON.parse(res.body);
  assert.equal(d.resolution, 'merge');
  assert.ok(d.confirmed && d.confirmed.filename && d.confirmed.filename.startsWith('confirmed/'),
    'the response echoes the new confirmed-dup row the kernel wrote');

  assert.ok(!(await openKeys()).includes('mg-pair'), 'still closes the Bell item, same as any other resolution');

  const row = await brain.getMemory(d.confirmed.filename);
  assert.match(row.content, /confirmed by you/);
  assert.equal(row.trust_tier, 'tier-2-synthesized');

  // Sources untouched — both fully recoverable (the near-dup promise).
  const a = await brain.getMemory('mg-a.md');
  const b = await brain.getMemory('mg-b.md');
  assert.equal(a.content, 'the router password is on the sticker');
  assert.equal(b.content, 'the sticker has the router password');
});

test("merge only applies to a near-dup ask — a contradiction's key is refused, decision stays open", async () => {
  await brain.setMemory('cx-a.md', 'trash day is Tuesday', 'test', 'instance');
  await brain.setMemory('cx-b.md', "trash day is not Tuesday, it's Thursday now", 'test', 'instance');
  await brain.addCapture({
    source: 'keeper', type: 'needs-decision',
    data: {
      key: 'mg-contra', who: 'the keeper', kind: 'contradiction',
      prompt: 'these disagree',
      a: { filename: 'cx-a.md', excerpt: 'trash day is Tuesday' },
      b: { filename: 'cx-b.md', excerpt: "trash day is not Tuesday, it's Thursday now" },
    },
    ts: askedAgo(),
  });

  const res = await request('/api/needs-decision/resolve', 'POST', { key: 'mg-contra', resolution: 'merge' });
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /only applies to a near-dup ask/);
  assert.ok((await openKeys()).includes('mg-contra'), 'a rejected merge leaves the decision open, not silently closed');

  // Scoped to THESE two filenames, not a global count — the file shares one
  // brain across tests, and an earlier test already confirmed a different pair.
  const know = await brain._internal.query(
    "SELECT content FROM memories WHERE synthesized_via = 'keeper/confirmed-dup-v1'");
  assert.ok(!know.rows.some((r) => r.content.includes('cx-a.md')), 'the contradiction pair was never confirmed');
});

test('merge on a pair with a since-deleted member fails the confirm and leaves the decision open', async () => {
  await brain.setMemory('gone-a.md', 'the spare key is under the mat', 'test', 'instance');
  await brain.deleteMemory('gone-a.md');
  await brain.addCapture({
    source: 'keeper', type: 'needs-decision',
    data: {
      key: 'mg-gone', who: 'the keeper', kind: 'near-dup', prompt: 'p',
      a: { filename: 'gone-a.md', excerpt: 'x' }, b: { filename: 'nope-b.md', excerpt: 'y' },
    },
    ts: askedAgo(),
  });
  config.configure({ defaultWriteTier: 'tier-1-keyholder-direct' });
  const res = await request('/api/needs-decision/resolve', 'POST', { key: 'mg-gone', resolution: 'merge' });
  config.configure({ defaultWriteTier: 'tier-3-observed-external' });
  assert.equal(res.status, 500);
  assert.match(JSON.parse(res.body).error, /confirm failed/);
  assert.ok((await openKeys()).includes('mg-gone'));
});

// ── the tie-break hardening in openDecisions ────────────────────────────────

test('an equal-timestamp resolution still closes the ask (id tie-break)', async () => {
  // Kernel timestamps are ms-precision, so an ask and its resolution CAN land on
  // the same ts. The de-dupe iterates newest-first (ts DESC, id DESC) and must
  // let the higher-id row — the later insert, i.e. the resolution — win the tie.
  // Under the old `>=` comparator the ask stole the slot back and re-opened.
  const ts = askedAgo(30000);
  await brain.addCapture({ source: 'test-agent', type: 'needs-decision', data: { key: 'same-ms', prompt: 'Tie?' }, ts });
  await brain.addCapture({ source: 'bowl', type: 'needs-decision', data: { key: 'same-ms', resolved: true, resolution: 'dealt-with' }, ts });
  const feed = await bell.needsDecisionFeed();
  assert.ok(!feed.open.some((c) => c.key === 'same-ms'), 'the same-ms resolution wins the tie');
});

// ── a second resolution is never swallowed as a duplicate ────────────────────
//
// The keeper-schedule 'can never tick' flake: an ask was resolved,
// re-rang inside the same wall-clock second with the same prompt, and was resolved
// again. The second resolution was byte-identical to the first, addCapture de-duped
// it (still a 200), and the ask stayed open. Same shape here: all four writes are
// placed inside one second (capture ts is whole seconds), so the second resolution
// carries the same asked_ts as the first.
test('a re-rung ask resolved again inside the same second is closed, not swallowed as a duplicate', async () => {
  const ask = { key: 'same-second', prompt: 'Identical ask', who: 'test-agent' };
  const second = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  for (let attempt = 1; attempt <= 3; attempt++) {
    await new Promise((r) => setTimeout(r, 1000 - (Date.now() % 1000) + 5)); // top of a fresh second
    const S = second();
    await brain.addCapture({ source: 'test-agent', type: 'needs-decision', data: ask, ts: S, allowDuplicate: true });
    const r1 = await request('/api/needs-decision/resolve', 'POST', { key: 'same-second' });
    await brain.addCapture({ source: 'test-agent', type: 'needs-decision', data: ask, ts: S, allowDuplicate: true });
    const r2 = await request('/api/needs-decision/resolve', 'POST', { key: 'same-second' });
    if (second() !== S) continue; // the second rolled over mid-sequence: precondition not met, try again
    assert.equal(r1.status, 200, 'positive control: the first resolve is accepted');
    assert.equal(r2.status, 200, 'the re-rung ask is open, so the second resolve is accepted');
    assert.ok(!JSON.parse(r2.body).capture.deduped, 'the second resolution is written, not collapsed into the first');
    assert.ok(!(await openKeys()).includes('same-second'), 'the ask is closed after the second resolve');
    return;
  }
  assert.fail('VOID: could not fit the sequence inside one second in 3 attempts');
});
