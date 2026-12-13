/**
 * The claims of spec/http-binding-v0.md (the elifantic repository), one test each, against a real daemon: so the spec and the daemon cannot
 * drift apart without a test failing. It boots a plain daemon (--no-nose) and one with --require-key, each on a free port with a temp data dir.
 * Ported from an earlier reference probe, claim for claim,
 * with GET / corrected to what the code does (a 302 to /doctor).
 *
 * The spec lives in another repository, so this file cannot read it: its claim names are the spec's sentences as of the spec commit named in
 * SPEC_REV. When the spec changes, this file changes with it in the same pair of merge requests.
 *
 * Run with: node --test test/spec-claims.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');

const { tmp, freePort, boot, waitServe, waitExit, tail } = require('./_helpers');
const { initKey, KEY_FILE } = require('../src/key');

const SPEC_REV = 'elifantic/elifantic spec/http-binding-v0.md at ff1ba64';
const kids = [];
const dirs = [];
let P; let PK; let keyFile;

function req(port, method, p, { headers = {}, body = null } = {}) {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: Number(port), method, path: p, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', (e) => resolve({ status: 0, text: String(e.message), headers: {}, json: null }));
    if (body !== null) r.write(body);
    r.end();
  });
}
const J = { 'content-type': 'application/json' };
const jpost = (port, p, obj, extra = {}) => req(port, 'POST', p, { headers: { ...J, ...extra }, body: JSON.stringify(obj) });
const err = (r) => (r.json && r.json.error) || r.text;
// one claim: what the spec says, whether it held, and what was seen when it did not
const claim = (name, ok, saw) => assert.ok(ok, `${name} | saw: ${String(saw).slice(0, 240)}`);

before(async () => {
  const plain = tmp('spec-claims-plain-');
  const keyed = tmp('spec-claims-keyed-');
  dirs.push(plain, keyed);
  initKey(keyed);
  keyFile = path.join(keyed, KEY_FILE);
  P = await freePort();
  PK = await freePort();
  const a = boot(kids, plain, P, ['--no-nose']);
  const b = boot(kids, keyed, PK, ['--no-nose', '--require-key']);
  const [ha, hb] = await Promise.all([waitServe(a, P), waitServe(b, PK)]);
  assert.ok(ha, 'the plain daemon did not serve' + tail(a));
  assert.ok(hb, 'the keyed daemon did not serve' + tail(b));
});

after(async () => {
  for (const k of kids) k.kill();
  for (const k of kids) await waitExit(k);
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

test(`the gates, in the order the spec numbers them (${SPEC_REV})`, async () => {
  let r = await req(P, 'GET', '/health', { headers: { Host: 'evil.example:' + P } });
  claim('gate 1: foreign Host -> 403 forbidden host', r.status === 403 && /forbidden host/.test(err(r)), r.status + ' ' + r.text);
  r = await req(P, 'GET', '/health', { headers: { Origin: 'https://evil.example' } });
  claim('gate 3: foreign Origin -> 403 forbidden origin, and no CORS headers on the refusal', r.status === 403 && /forbidden origin/.test(err(r)) && !r.headers['access-control-allow-origin'], r.status + ' ' + r.text);
  r = await req(P, 'GET', '/health', { headers: { Origin: 'null' } });
  claim('gate 3: Origin null -> 403', r.status === 403, r.status);
  r = await req(P, 'GET', '/health', {});
  claim('gate 3: no Origin header -> let through', r.status === 200, r.status);
  r = await req(P, 'OPTIONS', '/memory', { headers: { Origin: 'http://127.0.0.1:' + P, 'Access-Control-Request-Method': 'POST' } });
  claim("gate 4: OPTIONS from the daemon's own origin -> 204 with CORS headers", r.status === 204 && !!r.headers['access-control-allow-origin'], r.status);
  r = await req(P, 'POST', '/memory', { headers: { 'content-type': 'text/plain' }, body: '{"filename":"a.md","content":"x"}' });
  claim('gate 6: text/plain JSON write -> 400 content-type must be application/json', r.status === 400 && /content-type must be application\/json/.test(err(r)), r.status + ' ' + r.text);
  r = await req(P, 'POST', '/memory', { headers: J, body: '{not json' });
  claim('gate 6: bad JSON -> 400 invalid json', r.status === 400 && /invalid json/.test(err(r)), r.status + ' ' + r.text);
  r = await req(P, 'POST', '/memory', { headers: J, body: JSON.stringify({ filename: 'big.md', content: 'x'.repeat(1100000) }) });
  claim('gate 6: a body over 1 MB -> 400 body too large', r.status === 400 && /body too large/.test(err(r)), r.status + ' ' + r.text.slice(0, 100));
  r = await req(P, 'POST', '/import', { headers: { 'content-type': 'application/x-tar' }, body: 'x' });
  claim('gate 7: import without x-elifant -> 403 missing x-elifant header', r.status === 403 && /missing x-elifant header/.test(err(r)), r.status + ' ' + r.text);
  r = await req(P, 'POST', '/import', { headers: { 'content-type': 'application/x-tar', 'x-elifant': '1' } });
  claim('import: empty body -> 400 empty body', r.status === 400 && /empty body/.test(err(r)), r.status + ' ' + r.text);
  r = await req(P, 'GET', '/nope');
  claim('unknown route -> 404 "GET /nope not handled"', r.status === 404 && /GET \/nope not handled/.test(err(r)), r.status + ' ' + r.text);
  r = await req(P, 'GET', '/memory/%E0%A4%A');
  claim('a name that is not valid percent-encoding -> 400 bad name', r.status === 400 && /bad name/.test(err(r)), r.status + ' ' + r.text);
});

test('memories', async () => {
  let r = await jpost(P, '/memory', { content: 'x' });
  claim('POST /memory without filename -> 400 filename required', r.status === 400 && /filename required/.test(err(r)), r.status + ' ' + r.text);
  r = await jpost(P, '/memory', { filename: 'a.md' });
  claim('POST /memory without content -> 400 content required (string)', r.status === 400 && /content required \(string\)/.test(err(r)), r.status + ' ' + r.text);
  r = await jpost(P, '/memory', { filename: 'a.md', content: 'x', trust_tier: 'tier-9-nonsense' });
  claim('POST /memory unknown trust_tier -> 400', r.status === 400, r.status + ' ' + r.text);
  r = await jpost(P, '/memory', { filename: 'a.md', content: 'x', trust_tier: 'tier-1-keyholder-direct' });
  claim('POST /memory tier above the default without the key -> 403', r.status === 403, r.status + ' ' + r.text);
  r = await jpost(P, '/memory', { filename: 'ok.md', content: 'hello there' });
  claim('POST /memory -> { saved, length, trust_tier }', r.status === 200 && r.json && r.json.saved === 'ok.md' && typeof r.json.length === 'number' && !!r.json.trust_tier, r.status + ' ' + r.text);
  r = await req(P, 'GET', '/memory/ok.md');
  claim('GET /memory/<name> -> the row with filename and an inject verdict', r.status === 200 && r.json && r.json.filename === 'ok.md' && 'inject' in r.json, r.status + ' ' + r.text.slice(0, 160));
  r = await req(P, 'GET', '/memory/none.md');
  claim('GET /memory/<missing> -> 404 memory not found', r.status === 404 && /memory not found/.test(err(r)), r.status + ' ' + r.text);
  r = await req(P, 'DELETE', '/memory/none.md');
  claim('DELETE /memory/<missing> -> 404 memory not found', r.status === 404 && /memory not found/.test(err(r)), r.status + ' ' + r.text);
  r = await jpost(P, '/memory/score', {});
  claim('POST /memory/score without text -> 400 text required (string)', r.status === 400 && /text required \(string\)/.test(err(r)), r.status + ' ' + r.text);
  r = await jpost(P, '/memory/none.md/pin', { value: true });
  claim('POST /memory/<missing>/pin -> 404', r.status === 404, r.status + ' ' + r.text);
  r = await jpost(P, '/memory/ok.md/pin', { value: true });
  const pinned = await req(P, 'GET', '/memory/ok.md');
  claim('a pin without the owner key keeps the tier', r.status === 200 && pinned.json && pinned.json.trust_tier === 'tier-3-observed-external', r.status + ' ' + (pinned.json && pinned.json.trust_tier));
});

test('state, captures and the name', async () => {
  let r = await jpost(P, '/state', {});
  claim('POST /state -> 400 "POST /state/<key> instead"', r.status === 400 && /POST \/state\/<key> instead/.test(err(r)), r.status + ' ' + r.text);
  r = await jpost(P, '/state/k', {});
  claim('POST /state/<k> without value -> 400 value required (string)', r.status === 400 && /value required \(string\)/.test(err(r)), r.status + ' ' + r.text);
  r = await req(P, 'GET', '/state/none');
  claim('GET /state/<missing> -> 404 state key not found', r.status === 404 && /state key not found/.test(err(r)), r.status + ' ' + r.text);
  r = await jpost(P, '/capture', { type: 'x' });
  claim('POST /capture without source -> 400 source (string) required', r.status === 400 && /source \(string\) required/.test(err(r)), r.status + ' ' + r.text);
  r = await req(P, 'DELETE', '/captures');
  claim('DELETE /captures without a filter -> 400 at least one filter (source/type/until) required', r.status === 400 && /at least one filter \(source\/type\/until\) required/.test(err(r)), r.status + ' ' + r.text);
  r = await jpost(P, '/name', {});
  claim('POST /name without name -> 400 name required', r.status === 400 && /name required/.test(err(r)), r.status + ' ' + r.text);
});

test('search and embed with the embedder off', async () => {
  let r = await jpost(P, '/memories/search', {});
  claim('search with neither query nor queryEmbedding -> 400', r.status === 400 && /query \(string\) or queryEmbedding \(number\[\]\) required/.test(err(r)), r.status + ' ' + r.text);
  r = await jpost(P, '/memories/search', { query: 'hello' });
  claim('search with only query and no working embedder -> degraded lexical-only with a reason', r.status === 200 && r.json && r.json.degraded === 'lexical-only' && !!r.json.reason && Array.isArray(r.json.hits), r.status + ' ' + r.text.slice(0, 200));
  r = await jpost(P, '/embed', { text: 'x' });
  claim('POST /embed with the embedder off -> 503 embedder unavailable', r.status === 503 && /embedder unavailable/.test(err(r)), r.status + ' ' + r.text);
});

test('portability, the Bell and the Doctor', async () => {
  let r = await jpost(P, '/efp/rollback', {});
  claim('POST /efp/rollback without snapshot_id -> 400 snapshot_id required', r.status === 400 && /snapshot_id required/.test(err(r)), r.status + ' ' + r.text);
  r = await jpost(P, '/api/needs-decision/resolve', {});
  claim('Bell resolve without key -> 400 key required (string)', r.status === 400 && /key required \(string\)/.test(err(r)), r.status + ' ' + r.text);
  r = await jpost(P, '/api/needs-decision/resolve', { key: 'nope' });
  claim("Bell resolve of an unknown key -> 404 no open decision with key 'nope'", r.status === 404 && /no open decision with key 'nope'/.test(err(r)), r.status + ' ' + r.text);
  await jpost(P, '/capture', { source: 'x', type: 'needs-decision', ts: new Date(Date.now() - 60000).toISOString(), data: { key: 'dup', kind: 'near-dup', prompt: 'p', a: { filename: 'a.md' }, b: { filename: 'b.md' } } });
  r = await jpost(P, '/api/needs-decision/resolve', { key: 'dup', resolution: 'merge' });
  claim('Bell merge without the owner key -> 403', r.status === 403, r.status + ' ' + r.text);
  r = await req(P, 'GET', '/api/needs-decision');
  claim('GET /api/needs-decision -> { open: [...] }', r.status === 200 && r.json && Array.isArray(r.json.open), r.status + ' ' + r.text.slice(0, 100));
  r = await req(P, 'GET', '/');
  claim('GET / -> 302 with location /doctor', r.status === 302 && r.headers.location === '/doctor', r.status + ' ' + r.headers.location);
  r = await req(P, 'GET', '/doctor');
  claim('GET /doctor -> an HTML page', r.status === 200 && /text\/html/.test(r.headers['content-type'] || ''), r.status);
});

test('GET /health holds the keys the spec lists', async () => {
  const r = await req(P, 'GET', '/health');
  const want = ['ok', 'name', 'family', 'version', 'kernel', 'dbPath', 'seededAt', 'memory_count', 'origin_policy', 'key_required', 'default_write_tier', 'embedder'];
  claim('GET /health holds the keys the spec lists', r.json && want.every((k) => k in r.json), 'missing: ' + (r.json ? want.filter((k) => !(k in r.json)).join(',') : 'all'));
  claim('GET /health embedder holds ok, model, dim, version, error, max_tokens', r.json && r.json.embedder && ['ok', 'model', 'dim', 'version', 'error', 'max_tokens'].every((k) => k in r.json.embedder), JSON.stringify(r.json && r.json.embedder));
});

test('the owner key: the minimum /health, the 401, and a proof built exactly as the spec says', async () => {
  let r = await req(PK, 'GET', '/health');
  claim('key on, /health without a proof -> only { ok, name, family, version, key_required: true }', r.status === 200 && r.json && r.json.key_required === true && Object.keys(r.json).sort().join(',') === 'family,key_required,name,ok,version', r.status + ' ' + r.text);
  r = await req(PK, 'GET', '/memories');
  claim('key on, a route without a proof -> 401 owner key required', r.status === 401 && /owner key required/.test(err(r)), r.status + ' ' + r.text);
  // the file holds the key as ONE LINE of base64url text, decoded to its 32 bytes (the spec's gate 5)
  const key = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'base64url');
  claim('the key file is one line of base64url that decodes to 32 bytes', key.length === 32 && fs.readFileSync(keyFile, 'utf8').trim().split('\n').length === 1, key.length);
  const emptyHash = crypto.createHash("sha256").update("").digest("hex");
  // the four headers as the spec writes them, built by hand so this file does not lean on the code it is checking
  const headersFor = (ts, method, p, { with: signKey = key, id = crypto.randomBytes(16).toString("base64url") } = {}) => ({
    'x-elifant-ts': ts, 'x-elifant-body-sha256': emptyHash, 'x-elifant-request-id': id,
    'x-elifant-proof': crypto.createHmac("sha256", signKey).update(`${ts}\n${method}\n${p}\n${emptyHash}\n${id}`).digest("base64url"),
  });
  const at = (back) => String(Math.floor(Date.now() / 1000) - back);
  let ts = at(0);
  const first = headersFor(ts, 'GET', '/memories');
  r = await req(PK, 'GET', '/memories', { headers: first });
  claim('key on, a proof built exactly as the spec says -> accepted', r.status === 200, r.status + ' ' + r.text.slice(0, 120));
  r = await req(PK, 'GET', '/memories', { headers: first });
  claim('key on, the same proof a second time -> 401 (a request id is taken once)', r.status === 401, r.status + ' ' + r.text.slice(0, 120));
  r = await req(PK, 'GET', '/memories', { headers: headersFor(ts, 'GET', '/memories') });
  claim('CONTROL: a new id for the same request in the same second -> accepted', r.status === 200, r.status + ' ' + r.text.slice(0, 120));
  const noId = headersFor(ts, 'GET', '/memories');
  delete noId['x-elifant-request-id'];
  r = await req(PK, 'GET', '/memories', { headers: noId });
  claim('key on, a proof with no request id header -> 401', r.status === 401, r.status);
  r = await req(PK, 'GET', '/memories?archived=all', { headers: headersFor(ts, 'GET', '/memories') });
  claim('key on, a proof for another path+query -> 401 (the query is in the proof)', r.status === 401, r.status + ' ' + r.text.slice(0, 120));
  r = await req(PK, 'GET', '/memories', { headers: headersFor(at(130), 'GET', '/memories') });
  claim('key on, a proof 130 s old -> 401 (the window is 120 s)', r.status === 401, r.status + ' ' + r.text.slice(0, 120));
  // the key read as the file's RAW bytes builds a wrong proof (the spec says so)
  const rawKey = fs.readFileSync(keyFile);
  r = await req(PK, 'GET', '/memories', { headers: headersFor(at(0), 'GET', '/memories', { with: rawKey }) });
  claim("CONTROL: a proof keyed with the file's raw bytes -> 401", r.status === 401, r.status);
  r = await req(PK, 'GET', '/doctor');
  claim('key on, /doctor from a browser (no proof) -> 401', r.status === 401, r.status);
});
