/**
 * Routes are data as well as code. Every route module exports `routes: [{ method, path }]` (a `<name>` segment is one
 * path parameter). This walks every entry of every module against a LIVE daemon and asserts the request is not answered
 * by the router's fall-through 404 ("<METHOD> <path> not handled"), so a listed route that no code answers fails here.
 * The README's route table (D7) is generated from these lists, which is the only way it can be checked.
 *
 * A handler's own 404 ("memory not found", "state key not found") is a real answer and is not a fall-through.
 *
 * Run with: node --test test/routes.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startDaemon } = require('./_inproc');
const modules = require('../src/http/routes');

const ROUTES_DIR = path.join(__dirname, '..', 'src', 'http', 'routes');

let d;
before(async () => { d = await startDaemon(); });
after(async () => { await d.close(); });

const concrete = (p) => p.replace(/<[^>]+>/g, 'sample');
const fellThrough = (res, method, p) => res.status === 404 && res.json && res.json.error === `${method} ${p} not handled`;

test('every route module exports a routes array of { method, path }', () => {
  assert.ok(modules.length >= 2);
  for (const m of modules) {
    assert.ok(Array.isArray(m.routes) && m.routes.length > 0, 'a module with no routes list');
    for (const r of m.routes) {
      assert.match(r.method, /^(GET|POST|DELETE)$/);
      assert.match(r.path, /^\/[A-Za-z0-9/<>_-]*$/);
    }
  }
  assert.ok(modules.some((m) => m.routes.some((r) => r.path === '/health')), 'routes/health.js is listed too');
});

test('every listed route is answered by a handler, not by the fall-through 404', async () => {
  let walked = 0;
  for (const m of modules) {
    for (const r of m.routes) {
      const p = concrete(r.path);
      const headers = r.method === 'POST' ? { 'content-type': 'application/json' } : {};
      const res = await d.request(p, { method: r.method, headers, body: r.method === 'POST' ? '{}' : undefined });
      assert.ok(!fellThrough(res, r.method, p), `${r.method} ${r.path} fell through to the 404`);
      walked++;
    }
  }
  assert.ok(walked >= 17, `walked ${walked} routes`);
});

test('CONTROL: the walker can fail. A path no module lists IS the fall-through, and the detector sees it', async () => {
  const res = await d.request('/not-a-route');
  assert.equal(res.status, 404);
  assert.ok(fellThrough(res, 'GET', '/not-a-route'), 'the fall-through body is what the walker looks for');
  const wrongMethod = await d.request('/health', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.ok(fellThrough(wrongMethod, 'POST', '/health'), 'and a listed path with an unlisted method falls through too');
});

// The other direction: a route a module answers but does not list would be missing from the README table.
// Every path literal a module's route() tests must be covered by a listed path.
function literalsOf(source) {
  const exact = [...new Set([...source.matchAll(/\bp === '([^']+)'/g)].map((m) => m[1]))];
  const prefixes = [...new Set([...source.matchAll(/\bp\.startsWith\('([^']+)'\)/g)].map((m) => m[1]))];
  return { exact, prefixes };
}
function uncovered(source, routes) {
  const paths = routes.map((r) => r.path);
  const { exact, prefixes } = literalsOf(source);
  return [
    ...exact.filter((e) => !paths.includes(e)),
    ...prefixes.filter((pre) => !paths.some((p) => p.startsWith(pre))),
  ];
}

test('every path a module\'s route() matches on is listed in its routes (CONTROL: the check names a missing one)', () => {
  const files = fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.js') && f !== 'index.js').sort();
  assert.deepEqual(files, ['bell.js', 'data.js', 'doctor.js', 'health.js', 'portability.js', 'search.js']);
  for (const f of files) {
    const m = require(path.join(ROUTES_DIR, f));
    const src = fs.readFileSync(path.join(ROUTES_DIR, f), 'utf8');
    assert.ok(literalsOf(src).exact.length + literalsOf(src).prefixes.length > 0, `${f}: the scan found no paths at all`);
    assert.deepEqual(uncovered(src, m.routes), [], `${f}: answers a path it does not list`);
  }
  const data = fs.readFileSync(path.join(ROUTES_DIR, 'data.js'), 'utf8');
  const without = require('../src/http/routes/data').routes.filter((r) => r.path !== '/captures');
  assert.deepEqual(uncovered(data, without), ['/captures'], 'CONTROL: dropping /captures from the list is reported');
});

test('index.js lists every module in the folder', () => {
  const files = fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.js') && f !== 'index.js').sort();
  const loaded = files.map((f) => require(path.join(ROUTES_DIR, f)));
  for (const m of loaded) assert.ok(modules.includes(m), 'a module in the folder that routes/index.js does not load');
});
