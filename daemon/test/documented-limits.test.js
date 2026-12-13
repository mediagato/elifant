/**
 * elifant#71: limits the README states. The documents were wrong and the code was not, so these pass on the code they were
 * written against; they fail if the behaviour moves away from the text.
 *
 * Run with: node --test test/documented-limits.test.js   (from daemon/)
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { tmp } = require('./_helpers');
const { startDaemon, brain } = require('./_inproc');
const { acquireSingleton, releaseLock } = require('../src/lock');

test('POST /import accepts conflict=merge, the fourth value the binding names', async (t) => {
  const d = await startDaemon();
  t.after(() => d.close());
  await brain.setMemory('a.md', 'one line', 'test', 'instance');
  const payload = (await brain.exportBrain()).payload;
  const send = (conflict) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: d.port, path: '/import?conflict=' + conflict, method: 'POST', agent: false, headers: { 'x-elifant': '1', 'content-type': 'application/x-tar', 'content-length': payload.length } }, (r) => {
      let text = '';
      r.on('data', (c) => (text += c));
      r.on('end', () => resolve({ status: r.statusCode, text }));
    });
    q.on('error', reject);
    q.end(payload);
  });
  const merged = await send('merge');
  assert.equal(merged.status, 200, merged.text);
  const unknown = await send('sideways');
  assert.equal(unknown.status, 400, 'CONTROL: a value that is not one of the four is refused: ' + unknown.text);
});

test('on a filesystem without hard links the lock cannot be made', (t) => {
  const d = tmp('elifantd-nolink-');
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const got = acquireSingleton(d, { port: 1 });
  assert.ok(got, 'CONTROL: with hard links it is made');
  releaseLock(got);
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }); });
  assert.throws(() => acquireSingleton(d, { port: 1 }), { code: 'EPERM' });
});
