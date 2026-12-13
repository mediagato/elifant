/**
 * fetch-model, assert-model and assert-packed (scripts/): the only things standing between a build and a tarball that boots
 * degraded for every user. Run against a LOCAL server and a small fake "model" with its own hash, so the download path is
 * exercised without 137 MB; each refusal has a control that passes for exactly one different reason.
 *
 * The real 137 MB fetch is not run here (it runs in CI, and by hand on a spare machine: see the merge request).
 *
 * Run with: node --test test/model-scripts.test.js   (from daemon/)
 */
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { fetchModel, sha256File } = require('../scripts/fetch-model');
const { assertModel } = require('../scripts/assert-model');
const packed = require('../scripts/assert-packed');
const realMeta = require('../src/embed/model-meta');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const GOOD = Buffer.from('pretend this is a 137 MB model '.repeat(1000));
const dirs = [];
const servers = [];
after(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

// A server that redirects /model to /real (like the model host redirects to its CDN) and serves `body` there.
async function serve(body) {
  const seen = { hits: 0 };
  const s = http.createServer((req, res) => {
    if (req.url === '/model') { res.writeHead(302, { location: '/real' }); return res.end(); }
    if (req.url === '/real') { seen.hits++; res.writeHead(200, { 'content-length': body.length }); return res.end(body); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  seen.url = `http://127.0.0.1:${s.address().port}/model`;
  return seen;
}
function metaFor(srv, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchmodel-'));
  dirs.push(dir);
  return { URL: srv.url, SHA256: sha(body), SIZE_BYTES: body.length, MODEL_PATH: path.join(dir, 'embed', 'model.onnx') };
}

test('fetchModel downloads through a redirect, verifies, and is idempotent (the second run makes no request)', async () => {
  const srv = await serve(GOOD);
  const meta = metaFor(srv, GOOD);
  assert.equal((await fetchModel(meta)).status, 'fetched');
  assert.equal(srv.hits, 1);
  assert.equal(await sha256File(meta.MODEL_PATH), sha(GOOD));
  assert.equal(fs.existsSync(`${meta.MODEL_PATH}.part`), false, 'no partial file is left');
  assert.equal((await fetchModel(meta)).status, 'present');
  assert.equal(srv.hits, 1, 'the second run did not go to the network');
});

test('fetchModel REFUSES a download whose hash differs: nothing is kept, no model path, no .part', async () => {
  const evil = Buffer.from('x'.repeat(GOOD.length));            // same size, different bytes
  const srv = await serve(evil);
  const meta = metaFor(srv, GOOD);                               // pinned to GOOD
  await assert.rejects(() => fetchModel(meta), /not the pinned model/);
  assert.equal(fs.existsSync(meta.MODEL_PATH), false);
  assert.equal(fs.existsSync(`${meta.MODEL_PATH}.part`), false);
  // CONTROL: the same server and meta, but pinned to what it really serves, succeeds, so the refusal was about the hash.
  assert.equal((await fetchModel(metaFor(srv, evil))).status, 'fetched');
});

test('fetchModel refuses a wrong-size download too, and a server error is an error', async () => {
  const short = GOOD.subarray(0, 100);
  const srv = await serve(short);
  const meta = metaFor(srv, GOOD);
  await assert.rejects(() => fetchModel(meta), /not the pinned model/);
  assert.equal(fs.existsSync(meta.MODEL_PATH), false);
  await assert.rejects(() => fetchModel({ ...metaFor(srv, GOOD), URL: srv.url.replace('/model', '/nope') }), /HTTP 404/);
});

test('fetchModel never overwrites a wrong file already in place without --force, and --force replaces it', async () => {
  const srv = await serve(GOOD);
  const meta = metaFor(srv, GOOD);
  fs.mkdirSync(path.dirname(meta.MODEL_PATH), { recursive: true });
  fs.writeFileSync(meta.MODEL_PATH, 'somebody\'s own model');
  await assert.rejects(() => fetchModel(meta), /not the pinned model .*--force/);
  assert.equal(fs.readFileSync(meta.MODEL_PATH, 'utf8'), 'somebody\'s own model', 'left exactly as it was');
  assert.equal(srv.hits, 0);
  assert.equal((await fetchModel(meta, { force: true })).status, 'fetched');
  assert.equal(await sha256File(meta.MODEL_PATH), sha(GOOD));
});

test('assertModel: missing, wrong size and wrong hash each fail with their own reason; the exact file passes', async () => {
  const srv = await serve(GOOD);
  const meta = metaFor(srv, GOOD);
  await assert.rejects(() => assertModel(meta), /missing .*fetch-model/);
  fs.mkdirSync(path.dirname(meta.MODEL_PATH), { recursive: true });
  fs.writeFileSync(meta.MODEL_PATH, GOOD.subarray(0, 10));
  await assert.rejects(() => assertModel(meta), /is 10 bytes, not /);
  fs.writeFileSync(meta.MODEL_PATH, Buffer.from('y'.repeat(GOOD.length)));
  await assert.rejects(() => assertModel(meta), /sha256 is /);
  fs.writeFileSync(meta.MODEL_PATH, GOOD);
  const ok = await assertModel(meta);
  assert.equal(ok.size, GOOD.length);
  assert.equal(ok.sha, sha(GOOD));
});

test('the pinned identity is what the build asserts: a commit-pinned URL, the exact size and a sha256', () => {
  assert.match(realMeta.URL, /\/resolve\/[0-9a-f]{40}\/onnx\/model_int8\.onnx$/, 'pinned to a commit, not resolve/main');
  assert.equal(realMeta.SIZE_BYTES, 137296292);
  assert.match(realMeta.SHA256, /^[0-9a-f]{64}$/);
  assert.equal(realMeta.REVISION.length, 40);
});

test('assert-packed: the model must be listed at its exact size (a file on disk is not a file in the tarball)', () => {
  const want = `src/embed/${realMeta.MODEL_FILENAME}`;
  assert.throws(() => packed.check([{ path: 'bin/elifantd.js', size: 10 }]), /NOT in the package/);
  assert.throws(() => packed.check([{ path: want, size: realMeta.SIZE_BYTES - 1 }]), /not 137296292/);
  assert.equal(packed.check([{ path: want, size: realMeta.SIZE_BYTES }]).path, want, 'CONTROL: the exact entry passes');
});

test('assert-packed against npm itself: a dry-run pack lists the package, and the model is in it only once it is fetched', () => {
  const files = packed.packedFiles(path.join(__dirname, '..'));
  assert.ok(files.some((f) => f.path === 'bin/elifantd.js'), 'CONTROL: npm\'s listing is readable and holds the daemon');
  assert.ok(files.some((f) => f.path === 'src/embed/vocab.txt'), 'the vocabulary ships');
  assert.ok(files.some((f) => f.path === 'THIRD-PARTY.md'), 'and so does the licence file');
  const modelOnDisk = fs.existsSync(realMeta.MODEL_PATH);
  if (modelOnDisk) assert.equal(packed.check(files).size, realMeta.SIZE_BYTES, 'fetched: it is in the tarball at its exact size');
  else assert.throws(() => packed.check(files), /NOT in the package/, 'not fetched: the check says so');
});
