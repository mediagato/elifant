/**
 * elifant#70 f: the owner-key proof covers the request body, and the daemon proves it holds the key before a client signs.
 *
 * Run with: node --test test/body-proof.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const { freePort, tmp } = require('./_helpers');
const { startDaemon } = require('./_inproc');
const { connect } = require('../src/connect');
const key = require('../src/key');

// The vectors of spec/http-binding-v0.md (elifantic/elifantic): the key is the 32 bytes 0 to 31.
const SPEC_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const TS = 1700000000;
const RID = 'BBBBBBBBBBBBBBBBBBBBBB';   // the vectors' request id; a real client makes a new one per request
const POST_BODY = '{"filename":"a.md","content":"hello"}';
const OTHER_BODY = '{"filename":"a.md","content":"other"}';

test('the spec\'s vectors: the file text, the body hashes, the two proofs, the other body\'s proof and the health proof', () => {
  assert.equal(SPEC_KEY.toString('base64url'), 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8');
  assert.equal(key.bodyHash(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(key.bodyHash(undefined), key.bodyHash(''));
  assert.equal(key.bodyHash(POST_BODY), 'eef95db9878a13eb3fa70ed5c4753768a03c578819b4390161f03eabd9f57a0c');
  assert.equal(key.sign({ key: SPEC_KEY, method: 'POST', path: '/memory', ts: TS, requestId: RID, body: POST_BODY }), 'MXoS6Kd1621rQcNirOVdp_ciCpBlA5bzTZ0sToz9ugY');
  assert.equal(key.sign({ key: SPEC_KEY, method: 'GET', path: '/memory/a.md?x=1', ts: TS, requestId: RID }), '6XVjox0telSYCsXuaIJvI7INyJTU1NM2Hhr4yd0V2T4');
  assert.equal(key.sign({ key: SPEC_KEY, method: 'POST', path: '/memory', ts: TS, requestId: RID, body: OTHER_BODY }), 'wG4ebGZLvbsVkSKs9s2wOrABJ_psUqdMbTsppzwqYMI');
  assert.equal(key.healthProof({ key: SPEC_KEY, nonce: 'AAAAAAAAAAAAAAAAAAAAAA', dbPath: '/data/elifant/brain' }), 't7j-ycKfthWLgP6310wZpKnYOWaX0-P6JuXqLmRpMcI');
});

test('verify: a proof for one body is accepted for it and for no other; no body is the empty body (CONTROL: the old text is not accepted either)', () => {
  const base = { key: SPEC_KEY, method: 'POST', path: '/memory', ts: String(TS), now: TS, requestId: RID };
  const proof = key.sign({ ...base, body: POST_BODY });
  assert.equal(key.verify({ ...base, proof, body: POST_BODY }), true, 'CONTROL: its own body');
  assert.equal(key.verify({ ...base, proof, body: Buffer.from(POST_BODY) }), true, 'CONTROL: the same bytes as a Buffer');
  assert.equal(key.verify({ ...base, proof, body: OTHER_BODY }), false, 'another body');
  assert.equal(key.verify({ ...base, proof }), false, 'no body at all');
  const bare = key.sign(base);
  assert.equal(key.verify({ ...base, proof: bare }), true, 'CONTROL: a bodyless proof, no body');
  assert.equal(key.verify({ ...base, proof: bare, body: '' }), true, 'CONTROL: and the empty string');
  assert.equal(key.verify({ ...base, proof: bare, body: POST_BODY }), false, 'a bodyless proof for a request that has one');
  const old = crypto.createHmac('sha256', SPEC_KEY).update(`${TS}\nPOST\n/memory`).digest('base64url');   // the text before elifant#70 f
  assert.equal(key.verify({ ...base, proof: old }), false, 'the old form no longer verifies');
});

test('verifyHealth: for one nonce and one folder; the request proof and the health proof are not each other', () => {
  const nonce = 'AAAAAAAAAAAAAAAAAAAAAA';
  const dbPath = '/data/elifant/brain';
  const proof = key.healthProof({ key: SPEC_KEY, nonce, dbPath });
  assert.equal(key.verifyHealth({ key: SPEC_KEY, nonce, dbPath, proof }), true, 'CONTROL: its own nonce and folder');
  assert.equal(key.verifyHealth({ key: SPEC_KEY, nonce: 'BBBBBBBBBBBBBBBBBBBBBB', dbPath, proof }), false, 'another nonce: a captured answer is no use');
  assert.equal(key.verifyHealth({ key: SPEC_KEY, nonce, dbPath: '/data/other/brain', proof }), false, 'another folder');
  assert.equal(key.verifyHealth({ key: Buffer.alloc(32, 7), nonce, dbPath, proof }), false, 'another key');
  assert.equal(key.healthProof({ key: SPEC_KEY, nonce: 'short', dbPath }), null, 'a nonce that is not a nonce gets no proof');
  // The strongest try at making the request text equal the health text: the time `health`, the method the nonce (upper-case, as
  // a method is), the path the folder. It carries a fourth line, so it is not the health text.
  // sign() refuses a time that is not an integer, so the text is made by hand.
  assert.throws(() => key.sign({ key: SPEC_KEY, method: 'ABCDEFGHIJKLMNOPQRSTUV', path: dbPath, ts: 'health' }), /canonical integer/);
  const asRequest = crypto.createHmac('sha256', SPEC_KEY).update(`health\nABCDEFGHIJKLMNOPQRSTUV\n${dbPath}\n${key.bodyHash('')}`).digest('base64url');
  assert.equal(key.verifyHealth({ key: SPEC_KEY, nonce: 'ABCDEFGHIJKLMNOPQRSTUV', dbPath, proof: asRequest }), false, 'a request proof as a health answer');
  const realHealth = key.healthProof({ key: SPEC_KEY, nonce, dbPath });
  assert.equal(key.verify({ key: SPEC_KEY, method: 'GET', path: '/health', ts: String(TS), now: TS, requestId: RID, proof: realHealth }), false, 'a health answer as a request proof');
});

// ---- a daemon with the key on --------------------------------------------------------------------------------------

const K = key.generate();
let d;
before(async () => {
  d = await startDaemon({ requireKey: true, ownerKey: Buffer.from(K, 'base64url') });
  fs.writeFileSync(path.join(d.dir, key.KEY_FILE), K + '\n', { mode: 0o600 });
});
after(async () => { await d.close(); });

const now = () => Math.floor(Date.now() / 1000);
const sendWith = (p, { method = 'POST', body, signedBody }) => {
  const ts = now();
  const requestId = key.makeNonce();
  return d.request(p, {
    method, body,
    headers: { 'content-type': 'application/json', 'x-elifant-ts': String(ts), 'x-elifant-body-sha256': key.bodyHash(signedBody), 'x-elifant-request-id': requestId, 'x-elifant-proof': key.sign({ key: K, method, path: p, ts, requestId, body: signedBody }) },
  });
};
const saved = async (name) => (await d.request(`/memory/${name}`, { headers: (() => { const ts = now(); return key.signHeaders({ key: K, method: 'GET', path: `/memory/${name}`, ts }); })() })).json;

test('a proof captured for body A is accepted for A and refused for body B on the same method and path, and B is not written', async () => {
  const A = JSON.stringify({ filename: 'proofa.md', content: 'body A' });
  const B = JSON.stringify({ filename: 'proofa.md', content: 'body B, the attacker\'s' });
  const refused = await sendWith('/memory', { body: B, signedBody: A });
  assert.equal(refused.status, 401, refused.text);
  assert.deepEqual(refused.json, { error: 'owner key required' });
  const wrote = await saved('proofa.md');
  assert.ok(!wrote || wrote.error || !/body B/.test(JSON.stringify(wrote)), 'nothing of B was written: ' + JSON.stringify(wrote));
  const accepted = await sendWith('/memory', { body: A, signedBody: A });
  assert.equal(accepted.status, 200, 'CONTROL: the same request signed for its own body: ' + accepted.text);
  assert.match(JSON.stringify(await saved('proofa.md')), /body A/, 'CONTROL: and A was written');
});

test('one rule for every route: a request with no body hashes the empty string; a body signed as empty, or a proof for a body sent with none, is refused', async () => {
  const body = JSON.stringify({ filename: 'proofb.md', content: 'x' });
  assert.equal((await sendWith('/memory', { body, signedBody: undefined })).status, 401, 'a body sent under a bodyless proof');
  assert.equal((await sendWith('/memories', { method: 'GET', signedBody: body })).status, 401, 'a body-bound proof on a request with none');
  assert.equal((await sendWith('/memories', { method: 'GET' })).status, 200, 'CONTROL: a GET with no body and the empty hash');
  assert.equal((await sendWith('/memories', { method: 'GET', body: '', signedBody: '' })).status, 200, 'CONTROL: and an explicit empty body');
});

test('a body past the JSON cap with a good proof is still answered "body too large" by the route, as without the key', async () => {
  const big = JSON.stringify({ filename: 'proofbig.md', content: 'x'.repeat(1024 * 1024 + 10) });
  const r = await sendWith('/memory', { body: big, signedBody: big });
  assert.equal(r.status, 400, r.text.slice(0, 120));
  assert.match(r.json.error, /body too large/);
});

test('a request that carries no proof is not read: it is 401 at once (CONTROL: with one it is)', async () => {
  const r = await d.request('/memory', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filename: 'x.md', content: 'y' }) });
  assert.equal(r.status, 401);
});

// ---- the daemon proves the key to the client --------------------------------------------------------------------------

const get = (port, headers) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/health', headers, agent: false }, (r) => {
  let t = ''; r.on('data', (c) => (t += c)); r.on('end', () => resolve(JSON.parse(t)));
}).on('error', reject));

test('/health: a nonce is answered with key_proof, in the minimum answer and the full one; no nonce, or a bad one, no key_proof', async () => {
  const nonce = key.makeNonce();
  const dbPath = key.expectedBrainPaths(d.dir)[0];
  const minimum = await get(d.port, { [key.NONCE_HEADER]: nonce });
  assert.equal(minimum.key_required, true);
  assert.ok(!('dbPath' in minimum) && !('memory_count' in minimum), 'the minimum stays the minimum: ' + JSON.stringify(minimum));
  assert.equal(minimum.key_proof, key.healthProof({ key: K, nonce, dbPath }), 'the proof is the one the spec describes, over this folder\'s brain');
  const ts = now();
  const full = await get(d.port, { [key.NONCE_HEADER]: nonce, ...key.signHeaders({ key: K, method: 'GET', path: '/health', ts }) });
  assert.ok('memory_count' in full && full.dbPath === dbPath, 'CONTROL: a signed health is the full answer, and its dbPath is the one the proof covers');
  assert.equal(full.key_proof, minimum.key_proof);
  assert.ok(!('key_proof' in await get(d.port, {})), 'no nonce, no key_proof');
  assert.ok(!('key_proof' in await get(d.port, { [key.NONCE_HEADER]: 'short' })), 'a nonce that is not one, no key_proof');
});

// A stand-in server on a port: what an impostor says.
async function standIn(answer) {
  const port = await freePort();
  const seen = [];
  const s = http.createServer((q, r) => { seen.push({ path: q.url, headers: q.headers }); r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(answer(q))); });
  await new Promise((res) => s.listen(port, '127.0.0.1', res));
  return { port, seen, close: () => s.close() };
}

test('connect(): the real daemon is accepted; a server that has the right folder name and no key is refused, and is sent nothing signed', async () => {
  assert.equal(await connect({ port: d.port, dataDir: d.dir }), `http://127.0.0.1:${d.port}`, 'CONTROL: the real daemon');
  const dbPath = key.expectedBrainPaths(d.dir)[0];
  const full = { ok: true, name: 'x', family: 'x', version: '1', key_required: true, dbPath, memory_count: 5 };
  const noProof = await standIn(() => full);
  const wrongProof = await standIn((q) => ({ ...full, key_proof: key.healthProof({ key: Buffer.alloc(32, 9), nonce: q.headers[key.NONCE_HEADER], dbPath }) }));
  const captured = key.healthProof({ key: K, nonce: key.makeNonce(), dbPath });   // a proof the daemon really made, for another nonce
  const replay = await standIn(() => ({ ...full, key_proof: captured }));
  try {
    for (const [what, s] of [['no key_proof', noProof], ['a key_proof made with another key', wrongProof], ['a key_proof captured for another nonce', replay]]) {
      await assert.rejects(connect({ port: s.port, dataDir: d.dir }), (e) => e.code === 'NOT_YOURS' && /did not show that it holds/.test(e.message), what);
      assert.ok(s.seen.length >= 1 && s.seen.every((x) => !x.headers['x-elifant-proof'] && !x.headers['x-elifant-ts']), `${what}: nothing signed was sent to it`);
    }
  } finally { noProof.close(); wrongProof.close(); replay.close(); }
});

test('the two cross-uses fail on the wire: a health proof as a request proof is 401 (CONTROL: the request proof is 200)', async () => {
  const nonce = key.makeNonce();
  const dbPath = key.expectedBrainPaths(d.dir)[0];
  const healthAnswer = key.healthProof({ key: K, nonce, dbPath });
  const ts = now();
  const asRequest = await d.request('/memories', { headers: { 'x-elifant-ts': String(ts), 'x-elifant-body-sha256': key.bodyHash(), 'x-elifant-proof': healthAnswer } });
  assert.equal(asRequest.status, 401);
  const real = await d.request('/memories', { headers: key.signHeaders({ key: K, method: 'GET', path: '/memories', ts }) });
  assert.equal(real.status, 200, 'CONTROL');
});

// ---- the reviewer's fix-first list on elifant!65 ---------------------------------------------------------------------------

test('sign() takes only a canonical integer time (CONTROL: an integer and its text are signed, and agree)', () => {
  const base = { key: SPEC_KEY, method: 'GET', path: '/health', requestId: RID };
  for (const bad of ['health', '0123', '1.5', '', '-1', ' 5', 1.5, NaN, undefined, null, '1'.repeat(16)]) {
    assert.throws(() => key.sign({ ...base, ts: bad }), /canonical integer/, `ts ${JSON.stringify(bad)}`);
  }
  assert.equal(key.sign({ ...base, ts: TS }), key.sign({ ...base, ts: String(TS) }), 'CONTROL: a number and its text');
});

test('a client that goes away in the middle of a body writes no stack to the log and the daemon serves on', async () => {
  const seen = [];
  const real = console.error;
  console.error = (...a) => { seen.push(a.map(String).join(' ')); };
  try {
    await new Promise((resolve, reject) => {
      const s = net.connect(d.port, '127.0.0.1', () => {
        // A request that is signed (so its body is read), for a body of 5000 bytes of which only the start is sent, then the socket is cut.
        const full = '{"filename":"abort.md","content":"' + 'x'.repeat(4960) + '"}';
        const h = key.signHeaders({ key: K, method: 'POST', path: '/memory', body: full });
        s.write(`POST /memory HTTP/1.1\r\nHost: 127.0.0.1:${d.port}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(full)}\r\n`
          + Object.entries(h).map(([k, v]) => `${k}: ${v}\r\n`).join('') + `\r\n${full.slice(0, 40)}`, () => { setTimeout(() => { s.destroy(); resolve(); }, 100); });
      });
      s.on('error', reject);
    });
    await new Promise((r) => setTimeout(r, 300));
  } finally { console.error = real; }
  assert.deepEqual(seen.filter((l) => /handler crashed|aborted/.test(l)), [], 'nothing logged for a closed connection');
  assert.equal((await sendWith('/memories', { method: 'GET' })).status, 200, 'CONTROL: the daemon serves on');
});

test('GET // is a 400, not a throw, before the key gate (CONTROL: a normal path is 401 without a proof)', async () => {
  const r = await d.request('//');
  assert.equal(r.status, 400, r.text);
  assert.deepEqual(r.json, { error: 'bad request target' });
  assert.equal((await d.request('/memories')).status, 401, 'CONTROL');
});

test('the lock-holder check asks for the key proof of any answer that says key_required, even one that carries a name and a dbPath (CONTROL: the real daemon confirms)', async () => {
  const { confirmHolder } = require('../src/holder');
  const dbPath = key.expectedBrainPaths(d.dir)[0];
  const lockFor = (port) => { const f = path.join(tmp('elifant-lock-'), 'elifantd.lock'); fs.writeFileSync(f, JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString(), exe: 'x' })); return f; };
  assert.equal((await confirmHolder({ lockPath: lockFor(d.port), dataDir: d.dir })).ok, true, 'CONTROL: the real daemon');
  const liar = await standIn(() => ({ ok: true, name: 'elifantd', key_required: true, dbPath }));
  try {
    const r = await confirmHolder({ lockPath: lockFor(liar.port), dataDir: d.dir });
    assert.equal(r.ok, false);
    assert.match(r.why, /did not show that it holds/);
    assert.ok(liar.seen.every((x) => !x.headers['x-elifant-proof']), 'nothing signed was sent to it');
  } finally { liar.close(); }
});

// ---- the HMAC is checked before any body is read; a key-holding client refuses a keyless server ------------------

// Sends one request over a raw socket: `declared` is the Content-Length it announces, `sent` the bytes it actually writes. Resolves
// { status, connection, closed, text } when the first answer arrives (closed: whether the socket was then closed by the daemon).
function raw({ method = 'POST', p = '/memory', headers = {}, declared = 0, sent = '', holdMs = 600 }) {
  return new Promise((resolve, reject) => {
    const s = net.connect(d.port, '127.0.0.1');
    let text = '';
    let first = null;
    let closed = false;
    s.on('error', () => {});
    s.on('data', (c) => { text += c; if (first === null && /\r\n\r\n/.test(text)) first = Date.now(); });
    s.on('close', () => { closed = true; });
    s.on('connect', () => {
      s.write(`${method} ${p} HTTP/1.1\r\nHost: 127.0.0.1:${d.port}\r\ncontent-type: application/json\r\ncontent-length: ${declared}\r\n`
        + Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') + `\r\n${sent}`);
      setTimeout(() => {
        const m = /^HTTP\/1\.1 (\d+)/.exec(text);
        const conn = /\r\nconnection: (\w+)/i.exec(text);
        const out = { status: m ? Number(m[1]) : null, connection: conn ? conn[1].toLowerCase() : null, closed, text };
        s.destroy();
        resolve(out);
      }, holdMs);
    });
    setTimeout(() => reject(new Error('raw: no connect')), 5000).unref();
  });
}

test('a request whose proof does not verify is refused WITHOUT its body being read: the 401 comes while the 50 MB body is still unsent, and the connection is closed (CONTROL: a proved request waits for its body)', async () => {
  const fifty = 50 * 1024 * 1024;
  const good = key.signHeaders({ key: K, method: 'POST', path: '/memory', body: 'x' });   // the HMAC is for another hash than the one the header says
  const bad = { ...good, 'x-elifant-body-sha256': key.bodyHash('y') };
  const a = await raw({ headers: bad, declared: fifty, sent: 'y'.repeat(65536) });
  assert.equal(a.status, 401, a.text.slice(0, 200));
  assert.equal(a.connection, 'close', 'the answer closes the connection');
  assert.equal(a.closed, true, 'and the daemon closed it');
  const noHeaders = await raw({ headers: {}, declared: fifty, sent: 'y'.repeat(65536) });
  assert.equal(noHeaders.status, 401, 'no proof at all');
  assert.equal(noHeaders.closed, true);
  // CONTROL: a request that DOES verify is waited on: with its body unfinished there is no answer yet.
  const body = '{"filename":"slow.md","content":"' + 'z'.repeat(4000) + '"}';
  const waiting = await raw({ headers: key.signHeaders({ key: K, method: 'POST', path: '/memory', body }), declared: Buffer.byteLength(body), sent: body.slice(0, 100) });
  assert.equal(waiting.status, null, 'CONTROL: a verified request is read, so with half its body sent nothing is answered: ' + waiting.text.slice(0, 100));
});

// ---- elifant#81: claimsProof, the cheap shape check in front of the HMAC ------------------------------------------------------

test('claimsProof: a time that is not whole seconds inside the window, a proof that is not 43 base64url characters, a hash that is not 64 lower-case hex characters, or an id that is not one, is not a claim (CONTROL: a real request\'s headers are)', () => {
  const h = key.signHeaders({ key: SPEC_KEY, method: 'GET', path: '/memories' });
  const ts = h[key.TS_HEADER];
  const proof = h[key.PROOF_HEADER];
  const hash = h[key.BODY_HASH_HEADER];
  const id = h[key.REQUEST_ID_HEADER];
  assert.match(hash, /[a-f]/, 'CONTROL: the hash has letters, so the upper-case case below changes it');
  assert.equal(key.claimsProof(ts, proof, hash, id), true, 'CONTROL: the headers of a real request');
  const at = Number(ts);
  assert.equal(key.claimsProof(ts, proof, hash, id, at + 120), true, 'CONTROL: 120 seconds off is the edge, and inside');
  assert.equal(key.claimsProof(ts, proof, hash, id, at + 121), false, 'a second past the edge');
  assert.equal(key.claimsProof(ts, proof, hash, id, at - 121), false, 'and the other way');
  for (const [what, bad] of [['a time with a leading zero', '0' + ts], ['a fraction', ts + '.5'], ['no time', undefined], ['a number, not text', at], ['an empty time', ''], ['a time long ago', String(at - 1000)]]) {
    assert.equal(key.claimsProof(bad, proof, hash, id), false, what);
  }
  for (const [what, bad] of [['a proof one character short', proof.slice(1)], ['a proof one character long', proof + 'A'], ['a proof with a character that is not base64url', proof.slice(1) + '='], ['no proof', undefined], ['an empty proof', '']]) {
    assert.equal(key.claimsProof(ts, bad, hash, id), false, what);
  }
  for (const [what, bad] of [['a hash in upper case', hash.toUpperCase()], ['a hash one character short', hash.slice(1)], ['a hash one character long', hash + '0'], ['no hash', undefined]]) {
    assert.equal(key.claimsProof(ts, proof, bad, id), false, what);
  }
  for (const [what, bad] of [['no request id', undefined], ['an id that is too short', 'short'], ['an id with a character that is not base64url', id.slice(1) + '!']]) {
    assert.equal(key.claimsProof(ts, proof, hash, bad), false, what);
  }
});

test('a request that is not shaped like a proof (a time outside the window, a proof a character short or long, no request id) is refused WITHOUT its body being read: 401 while the body is unsent, connection closed (CONTROL: the same request signed properly is waited on)', async () => {
  const fifty = 50 * 1024 * 1024;
  const sent = 'y'.repeat(65536);
  const body = 'x';
  const sign = (extra = {}) => key.signHeaders({ key: K, method: 'POST', path: '/memory', body, ...extra });
  const without = (h, name) => { const { [name]: _gone, ...rest } = h; return rest; };
  const cases = [
    ['a time a thousand seconds old (the proof is a good one for that time)', sign({ ts: now() - 1000 })],
    ['a proof one character short', (() => { const h = sign(); return { ...h, [key.PROOF_HEADER]: h[key.PROOF_HEADER].slice(1) }; })()],
    ['a proof one character long', (() => { const h = sign(); return { ...h, [key.PROOF_HEADER]: h[key.PROOF_HEADER] + 'A' }; })()],
    ['no request id', without(sign(), key.REQUEST_ID_HEADER)],
  ];
  for (const [what, headers] of cases) {
    const r = await raw({ headers, declared: fifty, sent });
    assert.equal(r.status, 401, `${what}: ${r.text.slice(0, 120)}`);
    assert.equal(r.connection, 'close', `${what}: the answer closes the connection`);
    assert.equal(r.closed, true, `${what}: and the daemon closed it, with the body unsent`);
  }
  // CONTROL: the same request, properly signed, is one the daemon waits for: with half its body sent nothing is answered yet.
  const real = '{"filename":"claims.md","content":"' + 'z'.repeat(4000) + '"}';
  const waiting = await raw({ headers: key.signHeaders({ key: K, method: 'POST', path: '/memory', body: real }), declared: Buffer.byteLength(real), sent: real.slice(0, 100) });
  assert.equal(waiting.status, null, 'CONTROL: a proof with the right shape and the right HMAC is read, so with half its body sent nothing is answered: ' + waiting.text.slice(0, 100));
});

test('the hash header must be the body\'s hash, must be there, and must be the one the proof covers (CONTROL: the honest request is 200)', async () => {
  const A = JSON.stringify({ filename: 'hashhdr.md', content: 'body A' });
  const B = JSON.stringify({ filename: 'hashhdr.md', content: 'body B, the attacker\'s' });
  const ts = now();
  const good = key.signHeaders({ key: K, method: 'POST', path: '/memory', ts, body: A });
  const send = (body, headers) => d.request('/memory', { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });
  // The proof and the hash header are both A's, the body sent is B: the HMAC verifies, the body does not match, no route runs.
  const swapped = await send(B, good);
  assert.equal(swapped.status, 401, swapped.text);
  assert.ok(!/body B/.test(JSON.stringify(await saved('hashhdr.md'))), 'B was not written');
  // The hash header is B's and the proof is A's: the HMAC is over B's hash, so it does not verify.
  assert.equal((await send(B, { ...good, 'x-elifant-body-sha256': key.bodyHash(B) })).status, 401);
  // No hash header: not a proof.
  const { 'x-elifant-body-sha256': dropped, ...without } = good;
  assert.ok(dropped, 'CONTROL: the header was there to drop');
  assert.equal((await send(A, without)).status, 401);
  // A hash that is not 64 lower-case hex characters is not a proof either.
  assert.equal((await send(A, { ...good, 'x-elifant-body-sha256': good['x-elifant-body-sha256'].toUpperCase() })).status, 401);
  // elifant#82: `good` was spent by the first attempt above. Its proof verified, so its id is taken, body or no body.
  assert.equal((await send(A, good)).status, 401, 'a proof that was sent once is not taken again, even with its own body');
  assert.equal((await send(A, key.signHeaders({ key: K, method: 'POST', path: '/memory', body: A }))).status, 200, 'CONTROL: the honest request, signed anew');
  assert.match(JSON.stringify(await saved('hashhdr.md')), /body A/);
});

test('a client that holds a key file refuses a server that says no key is needed, and uses it with ELIFANT_ALLOW_KEYLESS=1 (connect and the lock-holder check; CONTROL: the real daemon needs no word)', async () => {
  const { confirmHolder } = require('../src/holder');
  const dbPath = key.expectedBrainPaths(d.dir)[0];
  const lockFor = (port) => { const f = path.join(tmp('elifant-lock-'), 'elifantd.lock'); fs.writeFileSync(f, JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString(), exe: 'x' })); return f; };
  const keyless = await standIn(() => ({ ok: true, name: 'elifantd', family: 'x', version: '1', key_required: false, dbPath, memory_count: 3 }));
  const was = process.env.ELIFANT_ALLOW_KEYLESS;
  try {
    delete process.env.ELIFANT_ALLOW_KEYLESS;
    await assert.rejects(connect({ port: keyless.port, dataDir: d.dir }), (e) => e.code === 'NOT_YOURS' && /ELIFANT_ALLOW_KEYLESS=1/.test(e.message) && e.message.includes(path.join(d.dir, key.KEY_FILE)));
    const h = await confirmHolder({ lockPath: lockFor(keyless.port), dataDir: d.dir });
    assert.equal(h.ok, false);
    assert.match(h.why, /ELIFANT_ALLOW_KEYLESS=1/);
    process.env.ELIFANT_ALLOW_KEYLESS = '1';
    assert.equal(await connect({ port: keyless.port, dataDir: d.dir }), `http://127.0.0.1:${keyless.port}`, 'with the word it is used');
    assert.equal((await confirmHolder({ lockPath: lockFor(keyless.port), dataDir: d.dir })).ok, true);
    delete process.env.ELIFANT_ALLOW_KEYLESS;
    assert.equal(await connect({ port: d.port, dataDir: d.dir }), `http://127.0.0.1:${d.port}`, 'CONTROL: the real, keyed daemon needs no word');
    // And with no key file, a keyless server is used as before.
    const bare = tmp('elifant-nokey-');
    const other = await standIn(() => ({ ok: true, name: 'elifantd', family: 'x', version: '1', key_required: false, dbPath: path.join(bare, 'brain'), memory_count: 3 }));
    try { assert.equal(await connect({ port: other.port, dataDir: bare }), `http://127.0.0.1:${other.port}`, 'CONTROL: no key file, no refusal'); } finally { other.close(); }
  } finally {
    keyless.close();
    if (was === undefined) delete process.env.ELIFANT_ALLOW_KEYLESS; else process.env.ELIFANT_ALLOW_KEYLESS = was;
  }
});
