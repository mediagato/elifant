/**
 * elifant#85: the daemon hands the keyholder's owner names to the kernel's inject guard (injectDisposition), and offers a setter.
 * A memory that names the keyholder ("Sam prefers short replies") was marked as being about someone else for want of them.
 * The setter loosens the guard, so it is the keyholder's: a proved owner key, or a face whose default write tier is the keyholder's.
 *
 * Run with: node --test test/owner-names.test.js   (from daemon/)
 */
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startDaemon, brain, config } = require('./_inproc');
const embed = require('../src/embed');
const key = require('../src/key');

const T1 = 'tier-1-keyholder-direct';
const T3 = 'tier-3-observed-external';
const K = key.generate();
const ABOUT_OWNER = 'I noted that Sam prefers short replies in the morning';
const ABOUT_OTHERS = 'I noted that Sam told Dave to send short replies';
let d;
// The daemon accepts kernels from 0.26.1; the owner names are the kernel's from 0.27.0. On an older one the routes say so and the guard
// runs as it always did, and the tests that need the names are skipped by name, not silently: the two lines below say which half ran.
const HAS = typeof brain.getOwnerNames === 'function' && typeof brain.setOwnerNames === 'function';
const needs = HAS ? false : 'the installed kernel predates 0.27.0 (no owner names)';
const without = HAS ? 'the installed kernel has owner names' : false;

before(async () => { d = await startDaemon(); embed.disable('test: embedder off'); });
after(async () => { embed._reset(); await d.close(); });

const keyOff = () => config.configure({ requireKey: false, ownerKey: undefined, defaultWriteTier: T3 });
const keyOn = () => config.configure({ requireKey: true, ownerKey: Buffer.from(K, 'base64url'), defaultWriteTier: T3 });
function signed(p, method, body) {
  const ts = Math.floor(Date.now() / 1000);
  return d.json(p, method, body, key.signHeaders({ key: K, method, path: p, ts, body: body === undefined ? undefined : JSON.stringify(body) }));
}
const setNames = (names) => d.json('/owner-names', 'POST', { names });   // a keyholder: see the tests that switch the key on or off
const injectOf = async (name) => (await d.request('/memory/' + name)).json.inject;
const searchInject = async () => {
  const r = await d.json('/memories/search', 'POST', { query: 'short replies', k: 5 });
  assert.equal(r.status, 200, r.text);
  return Object.fromEntries(r.json.hits.map((h) => [h.filename, h.inject]));
};

test('a kernel without owner names: both routes say so (404), and recall and search still answer with the guard as it was', { skip: without }, async () => {
  keyOff();
  assert.equal((await d.json('/memory', 'POST', { filename: 'owner.md', content: ABOUT_OWNER })).status, 200);
  const get = await d.request('/owner-names');
  assert.equal(get.status, 404, get.text);
  assert.deepEqual(get.json, { error: 'this kernel has no owner names' });
  config.configure({ defaultWriteTier: T1 });
  assert.equal((await setNames(['Sam'])).status, 404);
  keyOff();
  assert.equal(await injectOf('owner.md'), 'mark-third-party', 'the memory is still marked: nothing was handed to the guard');
  assert.equal((await searchInject())['owner.md'], 'mark-third-party');
});

test('before any name is set both memories are marked, on a recall by name and in a search', { skip: needs }, async () => {
  keyOff();
  assert.equal((await d.json('/memory', 'POST', { filename: 'owner.md', content: ABOUT_OWNER })).status, 200);
  assert.equal((await d.json('/memory', 'POST', { filename: 'others.md', content: ABOUT_OTHERS })).status, 200);
  assert.deepEqual((await d.request('/owner-names')).json, { names: [] });
  assert.equal(await injectOf('owner.md'), 'mark-third-party');
  assert.equal(await injectOf('others.md'), 'mark-third-party');
  assert.deepEqual(await searchInject(), { 'owner.md': 'mark-third-party', 'others.md': 'mark-third-party' });
});

test('a keyless local writer cannot set the names (403), and nothing changes', { skip: needs }, async () => {
  keyOff();
  const r = await setNames(['Sam']);
  assert.equal(r.status, 403, r.text);
  assert.deepEqual((await d.request('/owner-names')).json, { names: [] });
  assert.equal(await injectOf('owner.md'), 'mark-third-party');
});

test('a proved owner key sets them: the memory that names the keyholder is plain, the one that names someone else stays marked', { skip: needs }, async () => {
  keyOn();
  assert.equal((await d.json('/owner-names', 'POST', { names: ['Sam'] })).status, 401, 'CONTROL: the key is on');
  const r = await signed('/owner-names', 'POST', { names: ['Sam'] });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, { names: ['sam'] });
  keyOff();
  assert.deepEqual((await d.request('/owner-names')).json, { names: ['sam'] });
  assert.equal(await injectOf('owner.md'), 'plain', 'a recall by name');
  assert.equal(await injectOf('others.md'), 'mark-third-party', 'Dave is still someone else');
  assert.deepEqual(await searchInject(), { 'owner.md': 'plain', 'others.md': 'mark-third-party' }, 'a search');
});

test('a face whose default write tier is the keyholder\'s may set them too, and an empty list clears them', { skip: needs }, async () => {
  config.configure({ defaultWriteTier: T1 });
  const r = await setNames([]);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, { names: [] });
  keyOff();
  assert.equal(await injectOf('owner.md'), 'mark-third-party', 'cleared, the memory is marked again');
});

test('what the kernel refuses is a 400 that says why, and names the keyholder may not use are not stored', { skip: needs }, async () => {
  config.configure({ defaultWriteTier: T1 });
  const pronoun = await setNames(['she']);
  assert.equal(pronoun.status, 400, pronoun.text);
  assert.match(pronoun.json.error, /cannot be an owner name/);
  assert.equal((await setNames(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm'].map((c) => c + c + c))).status, 400, 'more than the kernel allows');
  assert.equal((await setNames([7])).status, 400, 'not a string');
  assert.equal((await d.json('/owner-names', 'POST', {})).status, 400, 'no names field');
  keyOff();
  assert.deepEqual((await d.request('/owner-names')).json, { names: [] }, 'CONTROL: and a good name is still accepted afterwards, none of the refusals stored anything');
  config.configure({ defaultWriteTier: T1 });
  assert.equal((await setNames('Sam Okafor')).status, 200, 'a string is one name');
  assert.deepEqual((await d.request('/owner-names')).json, { names: ['sam', 'okafor'] });
  keyOff();
});
