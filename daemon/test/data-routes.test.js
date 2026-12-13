/**
 * The data routes (src/http/routes/data.js) against a live daemon: memories, state, captures, name. Handlers
 * are moved unchanged; what is pinned here is what they answer, in the order the router matches them.
 *
 * Run with: node --test test/data-routes.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { startDaemon, brain, config } = require('./_inproc');
const activity = require('../src/activity');

let d;
const saved = [];

before(async () => {
  d = await startDaemon({ hooks: { onMemorySaved: (filename, content) => { saved.push([filename, content]); } } });
});
after(async () => { await d.close(); });

const put = (filename, content, extra = {}) => d.json('/memory', 'POST', { filename, content, ...extra });

test('POST /memory stores a memory, answers {saved,length}, and calls the onMemorySaved hook AFTER responding', async () => {
  const res = await put('a.md', 'alpha content');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { saved: 'a.md', length: 13, trust_tier: 'tier-3-observed-external' });
  assert.equal((await brain.getMemory('a.md')).content, 'alpha content');
  assert.deepEqual(saved.at(-1), ['a.md', 'alpha content']);
  const row = (await brain.getAllMemories()).find((m) => m.filename === 'a.md');
  assert.equal(row.layer, 'instance');
});

test('POST /memory validates: a filename and a string content are required', async () => {
  assert.equal((await d.json('/memory', 'POST', { content: 'x' })).status, 400);
  assert.equal((await d.json('/memory', 'POST', { filename: '', content: 'x' })).status, 400);
  assert.equal((await d.json('/memory', 'POST', { filename: 7, content: 'x' })).status, 400);
  const noContent = await d.json('/memory', 'POST', { filename: 'n.md' });
  assert.equal(noContent.status, 400);
  assert.deepEqual(noContent.json, { error: 'content required (string)' });
  assert.equal(await brain.getMemory('n.md'), null);
  assert.equal((await d.json('/memory', 'POST', { filename: 'n.md', content: '' })).status, 200, 'CONTROL: an empty string is a string');
});

test('a hook that throws or rejects never fails a save (and it DID run, and the row is stored)', async () => {
  // The hook runs after the response, so a save can never be seen to fail because of it. What can be asserted is that the
  // hook ran (a hook that is never called also "never fails a save") and that the row is there either way.
  const ran = [];
  const settle = () => new Promise((r) => setTimeout(r, 50));
  config.configure({ hooks: { onMemorySaved: (f) => { ran.push(['throws', f]); throw new Error('boom'); } } });
  assert.equal((await put('hook-throws.md', 'x')).status, 200);
  config.configure({ hooks: { onMemorySaved: async (f) => { ran.push(['rejects', f]); throw new Error('later'); } } });
  assert.equal((await put('hook-rejects.md', 'x')).status, 200);
  await settle();
  assert.deepEqual(ran, [['throws', 'hook-throws.md'], ['rejects', 'hook-rejects.md']], 'each hook was called, once, with the filename');
  assert.equal((await brain.getMemory('hook-throws.md')).content, 'x');
  assert.equal((await brain.getMemory('hook-rejects.md')).content, 'x');
  config.configure({ hooks: {} });
  assert.equal((await put('no-hook.md', 'x')).status, 200, 'and with no hook at all it is a no-op');
  assert.equal((await brain.getMemory('no-hook.md')).content, 'x');
  config.configure({ hooks: { onMemorySaved: (f, c) => { saved.push([f, c]); } } });
});

test('GET /memories lists active rows by default; ?archived=all and ?archived=only widen and narrow it', async () => {
  await put('live.md', 'live');
  await put('shelved.md', 'shelved');
  assert.equal((await d.json('/memory/shelved.md/archive', 'POST', { value: true })).status, 200);
  const names = async (q) => (await d.request('/memories' + q)).json.map((m) => m.filename);
  assert.ok((await names('')).includes('live.md') && !(await names('')).includes('shelved.md'));
  assert.ok((await names('?archived=all')).includes('shelved.md') && (await names('?archived=all')).includes('live.md'));
  assert.deepEqual(await names('?archived=only'), ['shelved.md']);
});

test('GET /memory/<f> returns the row with its content and the inject verdict; a missing one is 404', async () => {
  const res = await d.request('/memory/a.md');
  assert.equal(res.status, 200);
  assert.equal(res.json.filename, 'a.md');
  assert.equal(res.json.content, 'alpha content');
  if (typeof brain.injectDisposition === 'function') assert.ok(['plain', 'mark-third-party', 'hold'].includes(res.json.inject), res.text);
  const missing = await d.request('/memory/nope.md');
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.json, { error: 'memory not found' });
});

test('a filename with a space or a dot round-trips through the URL', async () => {
  await put('my note.v2.md', 'spaced');
  const res = await d.request('/memory/' + encodeURIComponent('my note.v2.md'));
  assert.equal(res.status, 200);
  assert.equal(res.json.content, 'spaced');
});

test('pin and archive match BEFORE the generic memory routes, and report what they did', async () => {
  await put('curate.md', 'curate me');
  const savedBefore = saved.length;
  const pin = await d.json('/memory/curate.md/pin', 'POST', { value: true });
  assert.equal(pin.status, 200);
  assert.deepEqual(pin.json, { filename: 'curate.md', pinned: true }, 'the PIN handler answered, not a generic one');
  assert.equal(saved.length, savedBefore, 'and nothing was saved under the name curate.md/pin');
  assert.equal(await brain.getMemory('curate.md/pin'), null);
  assert.equal((await brain.getAllMemories()).find((m) => m.filename === 'curate.md').pinned, true);
  assert.deepEqual((await d.json('/memory/curate.md/pin', 'POST', { value: false })).json, { filename: 'curate.md', pinned: false });
  assert.deepEqual((await d.json('/memory/curate.md/pin', 'POST', {})).json, { filename: 'curate.md', pinned: false }, 'no value is false');
  const arch = await d.json('/memory/curate.md/archive', 'POST', { value: true });
  assert.deepEqual(arch.json, { filename: 'curate.md', archived: true });
  const archivedRow = (await brain.getAllMemories({ includeArchived: true })).find((m) => m.filename === 'curate.md');
  assert.equal(archivedRow.archived, true);
  assert.equal(archivedRow.archived_reason, 'keyholder', 'the keyholder\'s own hand on the switch, not the forgetting curve');
  assert.deepEqual((await d.json('/memory/curate.md/archive', 'POST', { value: false })).json, { filename: 'curate.md', archived: false });
  const restored = (await brain.getAllMemories({ includeArchived: true })).find((m) => m.filename === 'curate.md');
  assert.equal(restored.archived, false);
  assert.equal(restored.archived_reason, null, 'un-archiving names no reason');
  assert.equal((await d.json('/memory/ghost.md/pin', 'POST', { value: true })).status, 404);
  assert.equal((await d.json('/memory/ghost.md/archive', 'POST', { value: true })).status, 404);
  // a memory whose name merely ENDS like a route is still reachable by GET
  await put('x.pin', 'name that ends in .pin');
  assert.equal((await d.request('/memory/x.pin')).json.content, 'name that ends in .pin');
});

test('DELETE /memory/<f> deletes and answers {deleted}; a second delete is 404', async () => {
  await put('gone.md', 'bye');
  const res = await d.request('/memory/gone.md', { method: 'DELETE' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { deleted: 'gone.md' });
  assert.equal(await brain.getMemory('gone.md'), null);
  assert.equal((await d.request('/memory/gone.md', { method: 'DELETE' })).status, 404);
});

test('POST /memory/score is wired to the shared scorer and requires text', async () => {
  const res = await d.json('/memory/score', 'POST', { text: 'Sam has a 504 accommodation' });
  assert.equal(res.status, 200);
  assert.equal(res.json.saveWorthy, true);
  assert.equal(res.json.reason, 'durable-fact noun');
  assert.equal((await d.json('/memory/score', 'POST', {})).status, 400);
  assert.equal((await d.json('/memory/score', 'POST', { text: 5 })).status, 400);
});

test('state: list, get, set, the 400 hint on POST /state, 404 on a missing key, and a string value is required', async () => {
  assert.deepEqual((await d.json('/state/mood', 'POST', { value: 'calm' })).json, { saved: 'mood', trust_tier: 'tier-3-observed-external' });
  // without the owner key a bare overwrite is written at the daemon's default tier, and the reply names it (elifant#56)
  assert.deepEqual((await d.json('/state/mood', 'POST', { value: 'calm' })).json, { saved: 'mood', trust_tier: 'tier-3-observed-external' });
  const got = await d.request('/state/mood');
  assert.equal(got.json.key, 'mood');
  assert.equal(got.json.value, 'calm');
  assert.ok((await d.request('/state')).json.some((r) => r.key === 'mood'));
  const hint = await d.json('/state', 'POST', { key: 'x', value: 'y' });
  assert.equal(hint.status, 400);
  assert.deepEqual(hint.json, { error: 'POST /state/<key> instead' });
  const missing = await d.request('/state/nope');
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.json, { error: 'state key not found' });
  assert.equal((await d.json('/state/mood', 'POST', { value: 5 })).status, 400);
  assert.equal((await d.json('/state/mood', 'POST', {})).status, 400);
  await d.json('/state/' + encodeURIComponent('a b/c'), 'POST', { value: 'slashy' });
  assert.equal((await d.request('/state/' + encodeURIComponent('a b/c'))).json.value, 'slashy');
  assert.equal((await d.json('/state/mood', 'POST', { value: 'tired', updatedBy: 'tester' })).status, 200);
});

test('captures: POST needs a source; GET is bounded (200 by default) and filterable; DELETE needs a filter', async () => {
  const bad = await d.json('/capture', 'POST', { type: 'x' });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.json, { error: 'source (string) required' });
  assert.equal((await d.json('/capture', 'POST', { source: 'tabs', type: 'visit', data: { n: 1 } })).status, 200);
  assert.equal((await d.json('/capture', 'POST', { source: 'tabs', type: 'visit', data: { n: 2 } })).status, 200);
  assert.equal((await d.json('/capture', 'POST', { source: 'mail', type: 'seen', data: { n: 3 } })).status, 200);
  const all = (await d.request('/captures')).json;
  assert.ok(all.length >= 3);
  // Bounded by default: omitting ?limit never means "everything". 210 more rows; the default answer is 200.
  for (let i = 0; i < 210; i++) await brain.addCapture({ source: 'flood', type: 'tick', data: { i } });
  assert.equal((await d.request('/captures')).json.length, 200, 'default bound');
  assert.equal((await d.request('/captures?source=flood&limit=250')).json.length, 210, 'CONTROL: an explicit limit asks for more');
  assert.deepEqual((await d.request('/captures?source=flood', { method: 'DELETE' })).json, { deleted: 210 });
  assert.equal((await d.request('/captures?source=mail')).json.length, 1);
  assert.equal((await d.request('/captures?source=tabs&limit=1')).json.length, 1);
  assert.equal((await d.request('/captures?type=nope')).json.length, 0);
  const noFilter = await d.request('/captures', { method: 'DELETE' });
  assert.equal(noFilter.status, 400);
  assert.deepEqual(noFilter.json, { error: 'at least one filter (source/type/until) required' });
  const del = await d.request('/captures?source=mail', { method: 'DELETE' });
  assert.deepEqual(del.json, { deleted: 1 });
  assert.equal((await d.request('/captures?source=mail')).json.length, 0);
});

test('the name: GET and POST', async () => {
  assert.equal((await d.json('/name', 'POST', { name: 'Roz' })).status, 200);
  assert.deepEqual((await d.request('/name')).json, { name: 'Roz' });
  assert.equal((await d.json('/name', 'POST', {})).status, 400);
  assert.equal((await d.json('/name', 'POST', { name: 7 })).status, 400);
});

test('an unmatched route is the router\'s 404 naming the method and path', async () => {
  const res = await d.request('/nowhere');
  assert.equal(res.status, 404);
  assert.deepEqual(res.json, { error: 'GET /nowhere not handled' });
  assert.equal((await d.request('/memory', { method: 'DELETE' })).status, 404, 'DELETE /memory with no name is not a route');
});

test('keyholder activity: a POST or DELETE marks it, a GET and POST /capture do not', async () => {
  const idle = () => activity.keeperIdleFor();
  activity.markActivity(Date.now() - 600000);
  await d.request('/memories');
  await d.request('/health');
  await d.json('/capture', 'POST', { source: 'tabs', data: {} });
  assert.ok(idle() >= 599000, 'reads and the capture stream leave the idle clock alone');
  await put('activity.md', 'x');
  assert.ok(idle() < 5000, 'CONTROL: a save marks activity');
  activity.markActivity(Date.now() - 600000);
  await d.request('/memory/activity.md', { method: 'DELETE' });
  assert.ok(idle() < 5000, 'a delete marks it too');
  activity.markActivity(Date.now() - 600000);
  await d.json('/state/k', 'POST', { value: 'v' });
  assert.ok(idle() < 5000, 'so does a state write');
});
