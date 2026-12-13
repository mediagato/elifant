/**
 * elifant#82: an owner-key proof is good once. A captured request cannot be sent again, with the same body or another.
 *
 * Run with: node --test test/single-use-proof.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { startDaemon } = require('./_inproc');
const key = require('../src/key');

const K = Buffer.from(Array.from({ length: 32 }, (_, i) => 31 - i));
let d;
before(async () => { d = await startDaemon({ requireKey: true, ownerKey: K }); });
after(async () => { await d.close(); });

const send = (p, headers, { method = 'GET', body } = {}) => d.request(p, { method, body, headers: { 'content-type': 'application/json', ...headers } });
const signed = (p, { method = 'GET', body, ts } = {}) => key.signHeaders({ key: K, method, path: p, body, ts });

test('the guard takes an id once, refuses a time from before it started, and forgets ids that can no longer pass', () => {
  let t = 1000;
  const guard = key.createReplayGuard({ now: () => t });
  assert.equal(guard.take('a'.repeat(22), 1000), true, 'CONTROL: the first time');
  assert.equal(guard.take('a'.repeat(22), 1000), false, 'the same id again');
  assert.equal(guard.take('b'.repeat(22), 1000), true, 'CONTROL: another id, same second');
  assert.equal(guard.take('c'.repeat(22), 990), false, 'signed before the daemon started');
  assert.equal(guard.size(), 2);
  t = 1000 + key.WINDOW_SECONDS + 1;
  assert.equal(guard.take('d'.repeat(22), t), true);
  assert.equal(guard.size(), 1, 'ids past their window are dropped');
});

test('a signed read is answered once; sent again it is 401, and a freshly signed one still works', async () => {
  const headers = signed('/memories');
  assert.equal((await send('/memories', headers)).status, 200, 'CONTROL: the first time');
  assert.equal((await send('/memories', headers)).status, 401, 'the same headers again');
  assert.equal((await send('/memories', signed('/memories'))).status, 200, 'CONTROL: a new request');
});

test('a captured write is not applied again, with its own body or with another', async () => {
  const body = JSON.stringify({ filename: 'once.md', content: 'first' });
  const headers = signed('/memory', { method: 'POST', body });
  assert.equal((await send('/memory', headers, { method: 'POST', body })).status, 200, 'CONTROL: the first time');
  assert.equal((await send('/memory', headers, { method: 'POST', body })).status, 401, 'replayed with its own body');
  const other = JSON.stringify({ filename: 'once.md', content: 'second' });
  assert.equal((await send('/memory', headers, { method: 'POST', body: other })).status, 401, 'reattached to another body');
  assert.equal((await send('/memory/once.md', signed('/memory/once.md'))).json.content, 'first', 'the row holds what was written once');
});

test('a proof sent without its id, or with another id, is refused', async () => {
  const headers = signed('/memories');
  const without = { ...headers };
  delete without[key.REQUEST_ID_HEADER];
  assert.equal((await send('/memories', without)).status, 401, 'no id');
  assert.equal((await send('/memories', { ...headers, [key.REQUEST_ID_HEADER]: key.makeNonce() })).status, 401, 'an id the proof does not cover');
  assert.equal((await send('/memories', headers)).status, 200, 'CONTROL: the headers as signed still work: a refusal burns nothing');
});

test('a replayed /health gets only the minimum, as a caller with no proof does', async () => {
  const headers = signed('/health');
  assert.equal(typeof (await send('/health', headers)).json.dbPath, 'string', 'CONTROL: proved, the full report');
  const again = await send('/health', headers);
  assert.equal(again.status, 200);
  assert.equal(again.json.dbPath, undefined, 'replayed, the folder is not told');
});

test('a proof signed before the daemon started is refused (CONTROL: one signed now passes)', async () => {
  const old = signed('/memories', { ts: Math.floor(Date.now() / 1000) - 60 });
  assert.equal((await send('/memories', old)).status, 401);
  assert.equal((await send('/memories', signed('/memories'))).status, 200);
});
