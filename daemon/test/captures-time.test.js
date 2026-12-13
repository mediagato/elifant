/**
 * Capture times against a real daemon, without the model.
 * Run with: node --test test/captures-time.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const config = require('../src/config');
const { tmp, freePort, boot, waitServe, waitExit } = require('./_helpers');

const kids = [];
let dir;
let port;
before(async () => {
  dir = tmp('captures-time-');
  port = await freePort();
  const child = boot(kids, dir, port, ['--no-nose']);
  assert.ok(await waitServe(child, port), 'daemon serves');
});
after(async () => {
  for (const child of kids) {
    if (!child._exited) child.kill('SIGTERM');
    if (!(await waitExit(child))) {
      child.kill('SIGKILL');
      await waitExit(child);
    }
  }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function request(path, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: config.HOST, port, path, method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
    }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(text) }); }
        catch (e) { reject(e); }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const put = (source, ts) => request('/capture', 'POST', { source, ts });
const rows = async () => {
  const res = await request('/captures');
  assert.equal(res.status, 200);
  return res.json;
};
const error = (name) => ({ error: `${name} must be an ISO-8601 time that is not in the future` });

test('CONTROL: an old until deletes only the older capture', async () => {
  assert.equal((await put('old', '2020-01-01T00:00:00Z')).status, 200);
  assert.equal((await put('new', new Date().toISOString())).status, 200);
  const res = await request('/captures?until=2021-01-01T00:00:00Z', 'DELETE');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { deleted: 1 });
  assert.deepEqual((await rows()).map((r) => r.source), ['new']);
});

for (const value of ['5 Dec 2026', '', 'tomorrow', 'future']) {
  test(`DELETE refuses until ${JSON.stringify(value)} and deletes nothing`, async () => {
    const until = value === 'future' ? new Date(Date.now() + 86400000).toISOString() : value;
    const count = (await rows()).length;
    assert.ok(count > 0);
    const res = await request('/captures?until=' + encodeURIComponent(until), 'DELETE');
    assert.equal(res.status, 400);
    assert.deepEqual(res.json, error('until'));
    assert.equal((await rows()).length, count);
  });
}

for (const name of ['since', 'until']) {
  for (const value of ['', 'tomorrow']) {
    test(`GET refuses ${name} ${JSON.stringify(value)}`, async () => {
      const res = await request(`/captures?${name}=` + encodeURIComponent(value));
      assert.equal(res.status, 400);
      assert.deepEqual(res.json, error(name));
    });
  }
}

for (const ts of ['9999-01-01T00:00:00Z', 'soon']) {
  test(`POST refuses ts ${ts} and stores nothing`, async () => {
    const count = (await rows()).length;
    const res = await put('invalid', ts);
    assert.equal(res.status, 400);
    assert.deepEqual(res.json, error('ts'));
    assert.equal((await rows()).length, count);
  });
}

test('POST accepts a normal ts and an omitted ts', async () => {
  const count = (await rows()).length;
  assert.equal((await put('normal', new Date().toISOString())).status, 200);
  assert.equal((await rows()).length, count + 1);
  assert.equal((await put('server-time')).status, 200);
  assert.equal((await rows()).length, count + 2);
});

test('DELETE without a filter keeps the existing refusal', async () => {
  const count = (await rows()).length;
  const res = await request('/captures', 'DELETE');
  assert.equal(res.status, 400);
  assert.deepEqual(res.json, { error: 'at least one filter (source/type/until) required' });
  assert.equal((await rows()).length, count);
});
