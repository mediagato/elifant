/**
 * elifant#65: a pin and a Bell merge leave the keyholder's mark on a row, so they follow the rule a stated trust_tier does.
 *
 * Run with: node --test test/keyless-vouch.test.js   (from daemon/)
 */
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startDaemon, brain, config } = require('./_inproc');
const key = require('../src/key');

const T1 = 'tier-1-keyholder-direct';
const T3 = 'tier-3-observed-external';
const K = key.generate();
let d;

before(async () => { d = await startDaemon(); });
after(async () => { await d.close(); });

const keyOff = () => config.configure({ requireKey: false, ownerKey: undefined, defaultWriteTier: T3 });
const keyOn = () => config.configure({ requireKey: true, ownerKey: Buffer.from(K, 'base64url'), defaultWriteTier: T3 });

function signed(p, body) {
  const ts = Math.floor(Date.now() / 1000);
  return d.json(p, 'POST', body, key.signHeaders({ key: K, method: 'POST', path: p, ts, body: JSON.stringify(body) }));
}

const tierOf = async (name) => (await brain.getMemory(name)).trust_tier;
const pinnedOf = async (name) => (await brain.getAllMemories()).find((m) => m.filename === name).pinned;

async function observed(name) {
  keyOff();
  const r = await d.json('/memory', 'POST', { filename: name, content: 'a page said this about ' + name });
  assert.equal(r.status, 200, r.text);
  assert.equal(await tierOf(name), T3, 'CONTROL: a keyless write is observed content');
}

test('a keyless pin and unpin set the flag and leave the tier', async () => {
  await observed('low.md');
  assert.equal((await d.json('/memory/low.md/pin', 'POST', { value: true })).status, 200);
  assert.equal(await pinnedOf('low.md'), true);
  assert.equal(await tierOf('low.md'), T3);
  assert.equal((await d.json('/memory/low.md/pin', 'POST', { value: false })).status, 200);
  assert.equal(await pinnedOf('low.md'), false);
  assert.equal(await tierOf('low.md'), T3);
});

test('a proved owner key may raise by pinning', async () => {
  await observed('mine.md');
  keyOn();
  assert.equal((await d.json('/memory/mine.md/pin', 'POST', { value: true })).status, 401, 'CONTROL: the key is on');
  assert.equal((await signed('/memory/mine.md/pin', { value: true })).status, 200);
  assert.equal(await tierOf('mine.md'), T1);
  keyOff();
});

test('unpinning a row the keyholder pinned never demotes it: the vouch stands', async () => {
  await observed('vouched.md');
  keyOn();
  assert.equal((await signed('/memory/vouched.md/pin', { value: true })).status, 200);
  assert.equal(await tierOf('vouched.md'), T1, 'CONTROL: the proved pin lifted it');
  keyOff();
  assert.equal((await d.json('/memory/vouched.md/pin', 'POST', { value: false })).status, 200, 'unpinning needs no key');
  assert.equal(await pinnedOf('vouched.md'), false);
  assert.equal(await tierOf('vouched.md'), T1);
});

test('a face whose default is the keyholder tier still raises by pinning', async () => {
  await observed('face.md');
  config.configure({ defaultWriteTier: T1 });
  assert.equal((await d.json('/memory/face.md/pin', 'POST', { value: true })).status, 200);
  assert.equal(await tierOf('face.md'), T1);
  keyOff();
});

async function nearDup(k) {
  await brain.setMemory(k + '-a.md', 'the router password is on the sticker ' + k, 'test', 'instance');
  await brain.setMemory(k + '-b.md', 'the sticker has the router password ' + k, 'test', 'instance');
  keyOff();
  // the ask is forged over HTTP, as any local writer can
  const r = await d.json('/capture', 'POST', {
    source: 'keeper', type: 'needs-decision', ts: new Date(Date.now() - 60000).toISOString(),
    data: { key: k, who: 'the keeper', kind: 'near-dup', prompt: 'p', a: { filename: k + '-a.md', excerpt: 'x' }, b: { filename: k + '-b.md', excerpt: 'y' } },
  });
  assert.equal(r.status, 200, r.text);
}

const confirmedRows = async (k) => (await brain._internal.query(
  "SELECT content FROM memories WHERE synthesized_via = 'keeper/confirmed-dup-v1'")).rows.filter((r) => r.content.includes(k + '-a.md'));
const isOpen = async (k) => (await d.request('/api/needs-decision')).json.open.some((c) => c.key === k);

test('a keyless Bell merge is refused: no confirmed row, the ask stays open', async () => {
  await nearDup('forged');
  const r = await d.json('/api/needs-decision/resolve', 'POST', { key: 'forged', resolution: 'merge' });
  assert.equal(r.status, 403, r.text);
  assert.deepEqual(await confirmedRows('forged'), []);
  assert.equal(await isOpen('forged'), true);
  // any other resolution still closes it, and does not claim to be the keyholder
  assert.equal((await d.json('/api/needs-decision/resolve', 'POST', { key: 'forged' })).status, 200);
  const rows = await brain.getCaptures({ type: 'needs-decision', limit: 100 });
  assert.deepEqual(rows.filter((c) => c.data.key === 'forged' && c.data.resolved).map((c) => c.data.resolved_by), ['a local writer']);
});

test('a proved owner key may merge, and the resolution is the keyholder\'s', async () => {
  await nearDup('owned');
  keyOn();
  const r = await signed('/api/needs-decision/resolve', { key: 'owned', resolution: 'merge' });
  assert.equal(r.status, 200, r.text);
  assert.equal((await confirmedRows('owned')).length, 1);
  const rows = await brain.getCaptures({ type: 'needs-decision', limit: 100 });
  assert.deepEqual(rows.filter((c) => c.data.key === 'owned' && c.data.resolved).map((c) => c.data.resolved_by), ['keyholder']);
  keyOff();
});
