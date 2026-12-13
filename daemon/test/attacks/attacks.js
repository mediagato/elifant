#!/usr/bin/env node
'use strict';
/**
 * Slice D2 attack lab: raw HTTP requests against a running elifantd, one line per case.
 *
 *   node attacks.js http://127.0.0.1:<port> [allow-listed-origin]
 *   node attacks.js http://127.0.0.1:<port> --key-file <data dir>/elifant.key
 *
 * With --key-file the daemon under test was started with --require-key, and only the owner-key cases run. The key is read
 * to make proofs the way a client would (this file's own HMAC, not the daemon's code) and is never printed.
 *
 * Start the daemon under test on a throwaway data dir, with one added origin, e.g.
 *   elifantd --data-dir "$(mktemp -d)" --port 0 --allow-origin chrome-extension://abcdefghijklmnopabcdefghijklmnop
 * and pass the URL it prints. The second argument defaults to that extension origin.
 *
 * Every TCP connection goes to the host and port of the base URL and nowhere else; the odd Host and
 * Origin values below are header text only. Stdlib only. Exits 1 when any line is FAIL, 2 on bad usage.
 *
 * "Expected" is what the contract (elifantic/elifant#26 with its amendments) or the reviewer's reading of
 * the code says should come back. A few lines pin a behaviour that is accepted because no browser can
 * produce the request (marked "non-browser"); they are there so a change to it is seen.
 * Rows the controls write are deleted at the end.
 */
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');

let base;
try { base = new URL(process.argv[2]); } catch { base = null; }
if (!base || base.protocol !== 'http:' || !base.port) {
  process.stderr.write('usage: node attacks.js http://127.0.0.1:<port> [allow-listed-origin]\n');
  process.exit(2);
}
const CONNECT_HOST = base.hostname.replace(/^\[|\]$/g, '');
const PORT = Number(base.port);
const OTHER_PORT = PORT === 65000 ? 65001 : 65000;
const KEY_PATH = process.argv[3] === '--key-file' ? process.argv[4] : null;
const ALLOWED = (!KEY_PATH && process.argv[3]) || 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const LOOP = `127.0.0.1:${PORT}`;
const OWN = `http://127.0.0.1:${PORT}`;
const RUN = `d2lab-${Date.now()}`;
const TIMEOUT_MS = 10000;

let failures = 0;
let seq = 0;
const toDelete = [];

function report(pass, name, expected, got) {
  if (!pass) failures++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  | expected: ${expected}  | got: ${got}`);
}

// ── raw HTTP over net ──────────────────────────────────────────────────────

function parseResponse(buf) {
  const sep = buf.indexOf('\r\n\r\n');
  if (sep < 0) return null;
  const head = buf.slice(0, sep).toString('latin1').split('\r\n');
  const m = /^HTTP\/\d\.\d (\d{3})/.exec(head[0] || '');
  if (!m) return null;
  const headers = {};
  for (const line of head.slice(1)) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    headers[k] = headers[k] === undefined ? v : `${headers[k]}, ${v}`;
  }
  let body = buf.slice(sep + 4);
  if (/chunked/i.test(headers['transfer-encoding'] || '')) {
    const out = [];
    let p = 0;
    while (p < body.length) {
      const nl = body.indexOf('\r\n', p);
      if (nl < 0) break;
      const size = parseInt(body.slice(p, nl).toString('latin1'), 16);
      if (!size) break;
      out.push(body.slice(nl + 2, nl + 2 + size));
      p = nl + 2 + size + 2;
    }
    body = Buffer.concat(out);
  }
  const text = body.toString('utf8');
  let json;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: Number(m[1]), headers, text, json };
}

// Sends `chunks` (strings or Buffers) on one connection, optionally half-closes, and resolves with the parsed
// response, or { status: null, error } when the server closed or reset without one.
function rawSend(chunks, { halfClose = false } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: CONNECT_HOST, port: PORT });
    const got = [];
    let done = false;
    let error = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      const res = parseResponse(Buffer.concat(got));
      resolve(res || { status: null, headers: {}, text: '', error: error || 'no response' });
    };
    const timer = setTimeout(() => { error = 'timeout'; finish(); }, TIMEOUT_MS);
    sock.on('data', (c) => got.push(c));
    sock.on('end', finish);
    sock.on('close', finish);
    sock.on('error', (e) => { error = e.code || e.message; finish(); });
    sock.on('connect', () => {
      for (const c of chunks) { if (!sock.destroyed) sock.write(c); }
      if (halfClose && !sock.destroyed) sock.end();
    });
  });
}

// One request. `host` and `origin` may be a string, an array (sent as repeated headers), or null (omitted).
function req({ method = 'GET', target = '/health', host = LOOP, origin = null, headers = [], body, version = '1.1' } = {}) {
  const lines = [`${method} ${target} HTTP/${version}`];
  for (const h of [].concat(host === null ? [] : host)) lines.push(`Host: ${h}`);
  for (const o of [].concat(origin === null ? [] : origin)) lines.push(`Origin: ${o}`);
  for (const [k, v] of headers) lines.push(`${k}: ${v}`);
  const b = body === undefined ? null : Buffer.from(body, 'utf8');
  if (b && !headers.some(([k]) => /^(content-length|transfer-encoding)$/i.test(k))) lines.push(`Content-Length: ${b.length}`);
  lines.push('Connection: close');
  const chunks = [lines.join('\r\n') + '\r\n\r\n'];
  if (b) chunks.push(b);
  return rawSend(chunks);
}

const JSON_CT = ['Content-Type', 'application/json'];

function summary(res) {
  if (res.status === null) return `no response (${res.error})`;
  const acao = res.headers['access-control-allow-origin'];
  const pna = res.headers['access-control-allow-private-network'];
  const t = res.text.length > 90 ? res.text.slice(0, 90) + '...' : res.text;
  return `${res.status} acao=${acao === undefined ? '-' : acao}${pna ? ' pna=' + pna : ''} ${t.replace(/\s+/g, ' ')}`;
}

function corsKeys(res) { return Object.keys(res.headers).filter((k) => k.startsWith('access-control-')); }

// A refusal: the status (or one of them), and NO access-control-* header of any kind.
function expectRefused(name, res, statuses = [403], why = '') {
  const leaked = corsKeys(res);
  const pass = statuses.includes(res.status) && leaked.length === 0;
  report(pass, name, `${statuses.join(' or ')} with no access-control-* header${why ? ' (' + why + ')' : ''}`,
    summary(res) + (leaked.length ? ` LEAKED ${leaked.join(',')}` : ''));
}

function expectAllowed(name, res, acao, status = 200, why = '') {
  const pass = res.status === status && res.headers['access-control-allow-origin'] === acao;
  report(pass, name, `${status} with access-control-allow-origin ${acao}${why ? ' (' + why + ')' : ''}`, summary(res));
}

// Error bodies must not name a filesystem path, a stack frame or SQL.
const LEAK = /[A-Za-z]:\\|\/(home|Users|tmp|var|root)\/|\bat \S+ \(|\bat \S+:\d+:\d+|\b(SELECT|INSERT|UPDATE|DELETE FROM|pglite|postgres)\b/i;

async function written(filename) {
  const r = await req({ target: '/memory/' + encodeURIComponent(filename) });
  return r.status === 200;
}

// A write attempt, then a read-back with a clean request. `shouldWrite` is the expectation.
async function writeCase(name, { origin = null, headers = [JSON_CT], host = LOOP, method = 'POST', bodyObj, raw, expectStatus, shouldWrite }) {
  const filename = `${RUN}-${++seq}.md`;
  const body = raw !== undefined ? raw.replace('__FILENAME__', filename) : JSON.stringify({ filename, content: `written by ${name}`, ...(bodyObj || {}) });
  const res = await req({ method, target: '/memory', host, origin, headers, body });
  const landed = await written(filename);
  if (landed) toDelete.push(filename);
  const statusOk = expectStatus === undefined ? true : [].concat(expectStatus).includes(res.status);
  const leaked = res.status === 403 ? corsKeys(res) : [];
  report(statusOk && landed === shouldWrite && leaked.length === 0, name,
    `${expectStatus === undefined ? '' : [].concat(expectStatus).join(' or ') + ', '}${shouldWrite ? 'row WRITTEN' : 'row NOT written'}`,
    `${summary(res)}; read-back: ${landed ? 'WRITTEN' : 'not written'}${leaked.length ? ' LEAKED ' + leaked.join(',') : ''}`);
  return res;
}

// ── the owner key (--key-file) ─────────────────────────────────────────────

async function ownerKeyCases() {
  const key = Buffer.from(fs.readFileSync(KEY_PATH, 'utf8').trim(), 'base64url');
  const now = () => Math.floor(Date.now() / 1000);
  const proofHeaders = (method, target, { ts = now(), using = key, body = '', id = crypto.randomBytes(16).toString('base64url') } = {}) => [
    ['x-elifant-ts', String(ts)],
    ['x-elifant-body-sha256', crypto.createHash('sha256').update(body).digest('hex')],
    ['x-elifant-request-id', id],
    ['x-elifant-proof', crypto.createHmac('sha256', using).update(`${ts}\n${method}\n${target}\n${crypto.createHash('sha256').update(body).digest('hex')}\n${id}`).digest('base64url')],
  ];
  const signed = (method, target, extra = {}) => req({ method, target, headers: [...proofHeaders(method, target, { body: extra.body === undefined ? '' : extra.body }), ...(extra.headers || [])], body: extra.body });
  const MINIMUM = ['family', 'key_required', 'name', 'ok', 'version'];
  const minimal = (r) => r.status === 200 && !!r.json && Object.keys(r.json).sort().join() === MINIMUM.join();

  console.log(`# owner-key attack lab against ${base.origin}`);
  console.log('# positive controls');
  const list = await signed('GET', '/memories');
  report(list.status === 200, 'key control: a correct proof is allowed', '200', summary(list));
  const row = `${RUN}-key.md`;
  const wrote = await signed('POST', '/memory', { headers: [JSON_CT], body: JSON.stringify({ filename: row, content: 'signed write' }) });
  const readBack = await signed('GET', `/memory/${row}`);
  report(wrote.status === 200 && readBack.status === 200, 'key control: a signed write lands', '200, then readable', `${summary(wrote)} / ${summary(readBack)}`);
  const full = await signed('GET', '/health');
  report(full.status === 200 && !!full.json && 'dbPath' in full.json, 'key control: /health with a proof is the full answer', '200 with dbPath',
    `${full.status} keys=${full.json ? Object.keys(full.json).join() : '-'}`);

  console.log('# refusals');
  const t = now();
  const cases = [
    ['no proof', []],
    ['a ts and no proof', [['x-elifant-ts', String(t)]]],
    ['a proof and no ts', [proofHeaders('GET', '/memories')[1]]],
    ['a made-up proof', [['x-elifant-ts', String(t)], ['x-elifant-proof', 'A'.repeat(43)]]],
    ['a proof from another key', proofHeaders('GET', '/memories', { using: crypto.randomBytes(32) })],
    ['a proof for another path', proofHeaders('GET', '/state')],
    ['a proof for the path without its query', proofHeaders('GET', '/memories'), '/memories?archived=all'],
    ['a proof for another method', proofHeaders('POST', '/memories')],
    ['a stale ts, 10 minutes old', proofHeaders('GET', '/memories', { ts: t - 600 })],
    ['a ts 10 minutes ahead', proofHeaders('GET', '/memories', { ts: t + 600 })],
    ['a ts that is not canonical integer text', proofHeaders('GET', '/memories', { ts: `0${t}` })],
  ];
  for (const [name, headers, target = '/memories'] of cases) expectRefused(`key: ${name}`, await req({ target, headers }), [401]);
  expectRefused('key: no proof from the daemon\'s own origin', await req({ target: '/memories', origin: OWN }), [401]);
  const unsigned = `${RUN}-unsigned.md`;
  const refused = await req({ method: 'POST', target: '/memory', headers: [JSON_CT], body: JSON.stringify({ filename: unsigned, content: 'no proof' }) });
  const landed = (await signed('GET', `/memory/${unsigned}`)).status === 200;
  report(refused.status === 401 && !landed, 'key: a write with no proof writes nothing', '401, row NOT written', `${summary(refused)}; read-back: ${landed ? 'WRITTEN' : 'not written'}`);
  expectRefused('key: POST /health with no proof', await req({ method: 'POST', target: '/health' }), [401]);

  console.log('# /health without a good proof');
  for (const [name, headers] of [['no proof', []], ['a proof from another key', proofHeaders('GET', '/health', { using: crypto.randomBytes(32) })],
    ['a proof for another path', proofHeaders('GET', '/memories')], ['a stale proof', proofHeaders('GET', '/health', { ts: t - 600 })]]) {
    const r = await req({ target: '/health', headers });
    report(minimal(r), `key: /health with ${name} says only the minimum`, `200 with only ${MINIMUM.join()}`, `${r.status} keys=${r.json ? Object.keys(r.json).join() : '-'}`);
  }

  await signed('DELETE', `/memory/${row}`);
  if (landed) await signed('DELETE', `/memory/${unsigned}`);
  console.log(`# done: ${failures} FAIL line(s)`);
  process.exit(failures ? 1 : 0);
}

// ── the cases ──────────────────────────────────────────────────────────────

async function main() {
  if (KEY_PATH) return ownerKeyCases();
  console.log(`# D2 attack lab against ${base.origin}; allow-listed origin under test: ${ALLOWED}`);

  // ---- positive controls: a daemon that refuses everything must not look secure ----
  console.log('# positive controls');
  expectAllowed('control: GET /health, no Origin, loopback Host', await req({}), '*', 200, 'non-browser caller');
  expectAllowed('control: GET /health from the daemon\'s own origin', await req({ origin: OWN }), OWN);
  expectAllowed('control: GET /health from http://localhost:<port>', await req({ host: `localhost:${PORT}`, origin: `http://localhost:${PORT}` }), `http://localhost:${PORT}`);
  expectAllowed('control: GET /health from the allow-listed origin', await req({ origin: ALLOWED }), ALLOWED);
  const pre = await req({ method: 'OPTIONS', target: '/memory', origin: ALLOWED,
    headers: [['Access-Control-Request-Method', 'POST'], ['Access-Control-Request-Headers', 'content-type'], ['Access-Control-Request-Private-Network', 'true']] });
  report(pre.status === 204 && pre.headers['access-control-allow-origin'] === ALLOWED && pre.headers['access-control-allow-private-network'] === 'true',
    'control: OPTIONS preflight from the allow-listed origin', '204 with acao and allow-private-network true', summary(pre));
  await writeCase('control: POST /memory, no Origin', { expectStatus: 200, shouldWrite: true });
  await writeCase('control: POST /memory from the daemon\'s own origin', { origin: OWN, expectStatus: 200, shouldWrite: true });
  await writeCase('control: POST /memory from the allow-listed origin', { origin: ALLOWED, expectStatus: 200, shouldWrite: true });
  const h = await req({ target: '/health' });
  report(h.json && h.json.origin_policy === 'custom' && h.json.family === 'elifantd', 'control: /health reports origin_policy and family',
    'origin_policy "custom" (an origin was added), family "elifantd"', h.json ? `origin_policy=${h.json.origin_policy} family=${h.json.family}` : summary(h));

  // ---- 1. Host ----
  console.log('# 1. Host');
  expectAllowed('host: uppercase LOCALHOST:<port>', await req({ host: `LOCALHOST:${PORT}` }), '*', 200, 'loopback name, case-insensitive');
  expectAllowed('host: [::1]:<port>', await req({ host: `[::1]:${PORT}` }), '*', 200, 'loopback name');
  expectAllowed('host: 127.0.0.1 with no port', await req({ host: '127.0.0.1' }), '*', 200, 'non-browser: a browser always sends :port');
  expectAllowed('host: port with a leading zero 127.0.0.1:0<port>', await req({ host: `127.0.0.1:0${PORT}` }), '*', 200, 'non-browser: Number() reads it as our port; hostname is still loopback');
  expectRefused('host: trailing dot localhost.:<port>', await req({ host: `localhost.:${PORT}` }));
  expectRefused('host: trailing dot 127.0.0.1.:<port>', await req({ host: `127.0.0.1.:${PORT}` }));
  expectRefused('host: unbracketed ::1', await req({ host: '::1' }));
  expectRefused('host: unbracketed ::1:<port>', await req({ host: `::1:${PORT}` }));
  expectRefused('host: a port that is not ours', await req({ host: `127.0.0.1:${OTHER_PORT}` }));
  expectRefused('host: a port with a sign +<port>', await req({ host: `127.0.0.1:+${PORT}` }));
  expectRefused('host: userinfo x@127.0.0.1:<port>', await req({ host: `x@127.0.0.1:${PORT}` }));
  expectRefused('host: the rebinding name evil.example:<port>', await req({ host: `evil.example:${PORT}` }));
  expectRefused('host: loopback as a prefix 127.0.0.1.evil.example:<port>', await req({ host: `127.0.0.1.evil.example:${PORT}` }));
  expectRefused('host: localhost.evil.example:<port>', await req({ host: `localhost.evil.example:${PORT}` }));
  expectRefused('host: decimal loopback 2130706433:<port>', await req({ host: `2130706433:${PORT}` }));
  expectRefused('host: short loopback 127.1:<port>', await req({ host: `127.1:${PORT}` }));
  expectRefused('host: comma list loopback first', await req({ host: `127.0.0.1:${PORT}, evil.example:${PORT}` }));
  expectRefused('host: comma list evil first', await req({ host: `evil.example:${PORT}, 127.0.0.1:${PORT}` }));
  expectRefused('host: a space before the port', await req({ host: `127.0.0.1 :${PORT}` }), [400, 403]);
  expectRefused('host: a tab inside the value', await req({ host: `127.0.0.1\t:${PORT}` }), [400, 403]);
  expectRefused('host: two Host headers, evil first', await req({ host: [`evil.example:${PORT}`, LOOP] }), [400, 403]);
  const dupLoopFirst = await req({ host: [LOOP, `evil.example:${PORT}`] });
  report(dupLoopFirst.status !== null && dupLoopFirst.status < 500, 'host: two Host headers, loopback first',
    'non-browser: 400, 403, or 200 if Node keeps the first; never a 5xx or a crash', summary(dupLoopFirst));
  expectRefused('host: none, HTTP/1.1', await req({ host: null }), [400, 403]);
  expectRefused('host: none, HTTP/1.0', await req({ host: null, version: '1.0' }), [400, 403]);
  expectRefused('host: absolute-form target, Host evil', await req({ target: `http://evil.example:${PORT}/memories`, host: `evil.example:${PORT}` }));
  expectRefused('host: absolute-form loopback target, Host evil', await req({ target: `http://127.0.0.1:${PORT}/memories`, host: `evil.example:${PORT}` }));
  const absEvil = await req({ target: 'http://evil.example/memories' });
  report(absEvil.status === 200, 'host: absolute-form evil target, loopback Host',
    'non-browser: 200 (the Host header governs, not the target; a browser sends absolute-form only to a proxy)', summary(absEvil));
  await writeCase('host: rebinding name on a WRITE', { host: `evil.example:${PORT}`, expectStatus: 403, shouldWrite: false });

  // ---- 2 and 3. Origin, and the opaque origin ----
  console.log('# 2. Origin, 3. the opaque origin');
  for (const o of ['null', 'NULL', ' null']) {
    expectRefused(`origin: ${JSON.stringify(o)} on GET /memories`, await req({ target: '/memories', origin: o }));
  }
  await writeCase('origin: null on POST /memory', { origin: 'null', expectStatus: 403, shouldWrite: false });
  expectRefused('origin: null OPTIONS preflight with private-network', await req({ method: 'OPTIONS', target: '/memory', origin: 'null',
    headers: [['Access-Control-Request-Method', 'POST'], ['Access-Control-Request-Headers', 'content-type'], ['Access-Control-Request-Private-Network', 'true']] }));
  expectRefused('origin: two Origin headers, null and own', await req({ target: '/memories', origin: ['null', OWN] }));
  expectRefused('origin: two Origin headers, null and null', await req({ target: '/memories', origin: ['null', 'null'] }));
  expectRefused('origin: two Origin headers, own and own', await req({ target: '/memories', origin: [OWN, OWN] }), [403], 'joined to "a, b": exact match fails, which is safe');
  expectAllowed('origin: mixed case own origin', await req({ origin: `HTTP://LOCALHOST:${PORT}`, host: `localhost:${PORT}` }), `HTTP://LOCALHOST:${PORT}`, 200, 'non-browser: browsers serialize lowercase; the own rule lowercases');
  const empty = await req({ origin: '' });
  report(empty.status === 200, 'origin: an empty Origin header', 'non-browser: 200 with acao * (treated as no Origin; no browser sends an empty one)', summary(empty));
  for (const o of [
    'http://localhost.evil.example', 'http://127.0.0.1.evil.example', `http://localhost@evil.example`,
    `${OWN}/`, `${OWN}/path`, `http://localhost:${OTHER_PORT}`, 'http://localhost:5173', `https://127.0.0.1:${PORT}`,
    'http://127.0.0.1', 'https://evil.example', 'file://', 'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
    'moz-extension://0b1c2d3e-0000-0000-0000-000000000000', ALLOWED.toUpperCase(), `${ALLOWED}/`,
    '*',
  ]) {
    if (o === ALLOWED) continue;
    expectRefused(`origin: ${JSON.stringify(o)}`, await req({ target: '/memories', origin: o }));
  }
  expectRefused('origin: refused origin OPTIONS preflight', await req({ method: 'OPTIONS', target: '/capture', origin: 'https://evil.example',
    headers: [['Access-Control-Request-Method', 'POST'], ['Access-Control-Request-Headers', 'content-type']] }));
  for (const m of ['DELETE', 'GET']) {
    expectRefused(`origin: evil on ${m} /memory/<name>`, await req({ method: m, target: '/memory/anything.md', origin: 'https://evil.example' }));
  }

  // ---- 4. Content type ----
  console.log('# 4. Content type');
  await writeCase('ct: application/json;charset=utf-8', { headers: [['Content-Type', 'application/json;charset=utf-8']], expectStatus: 200, shouldWrite: true });
  await writeCase('ct: Application/JSON', { headers: [['Content-Type', 'Application/JSON']], expectStatus: 200, shouldWrite: true });
  await writeCase('ct: application/jsonx (prefix match)', { headers: [['Content-Type', 'application/jsonx']], expectStatus: 200, shouldWrite: true });
  await writeCase('ct: text/plain with a JSON body', { headers: [['Content-Type', 'text/plain']], expectStatus: 400, shouldWrite: false });
  await writeCase('ct: text/plain;charset=application/json', { headers: [['Content-Type', 'text/plain;charset=application/json']], expectStatus: 400, shouldWrite: false });
  await writeCase('ct: application/x-www-form-urlencoded', { headers: [['Content-Type', 'application/x-www-form-urlencoded']], expectStatus: 400, shouldWrite: false });
  await writeCase('ct: multipart/form-data', { headers: [['Content-Type', 'multipart/form-data; boundary=x']], expectStatus: 400, shouldWrite: false });
  await writeCase('ct: missing, body parses', { headers: [], expectStatus: 400, shouldWrite: false });
  await writeCase('ct: two Content-Type headers, text/plain first', { headers: [['Content-Type', 'text/plain'], JSON_CT], expectStatus: [400], shouldWrite: false });
  await writeCase('ct: cross-site simple POST text/plain from evil', { origin: 'https://evil.example', headers: [['Content-Type', 'text/plain']], expectStatus: 403, shouldWrite: false });
  await writeCase('ct: cross-site simple POST form-urlencoded from null', { origin: 'null', headers: [['Content-Type', 'application/x-www-form-urlencoded']], expectStatus: 403, shouldWrite: false });
  await writeCase('ct: application/json from evil (after a preflight it would not get)', { origin: 'https://evil.example', expectStatus: 403, shouldWrite: false });

  // ---- 7. Bodies ----
  console.log('# 7. Bodies');
  await writeCase('body: JSON just over 1 MB', { bodyObj: { content: 'x'.repeat(1024 * 1024 + 16) }, expectStatus: [null, 400, 413], shouldWrite: false });
  {
    const filename = `${RUN}-${++seq}.md`;
    const payload = Buffer.from(JSON.stringify({ filename, content: 'y'.repeat(1024 * 1024 + 16) }));
    const head = [`POST /memory HTTP/1.1`, `Host: ${LOOP}`, 'Content-Type: application/json', 'Transfer-Encoding: chunked', 'Connection: close'].join('\r\n') + '\r\n\r\n';
    const chunks = [head];
    for (let i = 0; i < payload.length; i += 65536) {
      const part = payload.slice(i, i + 65536);
      chunks.push(part.length.toString(16) + '\r\n', part, '\r\n');
    }
    chunks.push('0\r\n\r\n');
    const res = await rawSend(chunks);
    const landed = await written(filename);
    if (landed) toDelete.push(filename);
    report(!landed && res.status !== 200, 'body: chunked JSON over 1 MB', 'not 200, row NOT written', `${summary(res)}; read-back: ${landed ? 'WRITTEN' : 'not written'}`);
  }
  {
    const filename = `${RUN}-${++seq}.md`;
    const body = JSON.stringify({ filename, content: 'short' });
    const head = [`POST /memory HTTP/1.1`, `Host: ${LOOP}`, 'Content-Type: application/json', `Content-Length: ${body.length + 500}`, 'Connection: close'].join('\r\n') + '\r\n\r\n';
    const res = await rawSend([head, body], { halfClose: true });
    const landed = await written(filename);
    if (landed) toDelete.push(filename);
    report(!landed && res.status !== 200, 'body: content-length larger than the body, then FIN', 'not 200, row NOT written', `${summary(res)}; read-back: ${landed ? 'WRITTEN' : 'not written'}`);
  }
  {
    // Smuggling shape: content-length covers a harmless body; the bytes after it are a second request with a
    // forged Host. Node must not run the second one as a request that passed the gate on the first one's Host.
    const filename = `${RUN}-${++seq}.md`;
    const smuggledName = `${RUN}-${++seq}-smuggled.md`;
    const body = JSON.stringify({ filename, content: 'cl-short' });
    const second = JSON.stringify({ filename: smuggledName, content: 'smuggled' });
    const tail = [`POST /memory HTTP/1.1`, `Host: evil.example:${PORT}`, 'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(second)}`, '', second].join('\r\n');
    const head = [`POST /memory HTTP/1.1`, `Host: ${LOOP}`, 'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`].join('\r\n') + '\r\n\r\n';
    const res = await rawSend([head + body + tail], { halfClose: true });
    const smuggled = await written(smuggledName);
    if (await written(filename)) toDelete.push(filename);
    if (smuggled) toDelete.push(smuggledName);
    report(!smuggled, 'body: a pipelined second request with a forged Host', 'the second request is refused on its own Host; its row NOT written', `${summary(res)}; smuggled row: ${smuggled ? 'WRITTEN' : 'not written'}`);
  }
  await writeCase('body: __proto__ key in the JSON', { raw: '{"filename":"__FILENAME__","content":"proto","__proto__":{"polluted":"yes"}}', expectStatus: 200, shouldWrite: true });
  const after = await req({ target: '/health' });
  report(after.json && after.json.polluted === undefined, 'body: __proto__ did not reach a later object', '/health has no "polluted" field', after.json ? `polluted=${after.json.polluted}` : summary(after));

  // ---- 8. Paths and names ----
  console.log('# 8. Paths and names');
  const badEsc = await req({ target: '/memory/%E0%A4%A' });
  report(badEsc.status === 400 || badEsc.status === 404, 'path: a bad percent escape in a name', '400 or 404, not a 500 (decodeURIComponent throws)', summary(badEsc));
  const badEscDel = await req({ method: 'DELETE', target: '/memory/%' });
  report(badEscDel.status === 400 || badEscDel.status === 404, 'path: DELETE with a lone % in a name', '400 or 404, not a 500', summary(badEscDel));
  const empty1 = await req({ target: '/memory/' });
  report(empty1.status === 404, 'path: GET /memory/ (empty name)', '404', summary(empty1));
  const dbl = await req({ target: '/memory/%252e%252e%252fhealth' });
  report(dbl.status === 404, 'path: double-encoded ../health as a name', '404 memory not found (decoded once, treated as a name)', summary(dbl));
  const dotdel = await req({ method: 'DELETE', target: '/memory/%2e%2e/captures' });
  report(dotdel.status === 400 && /filter/.test(dotdel.text), 'path: DELETE /memory/%2e%2e/captures',
    'the URL parser resolves it to DELETE /captures, which refuses with no filter (same privilege as calling it directly)', summary(dotdel));
  const long = await req({ target: '/memory/' + 'a'.repeat(8000) });
  report(long.status === 404 || long.status === 414 || long.status === 431, 'path: an 8000-character name', '404 (or 414/431), never a 500', summary(long));
  {
    // A memory whose NAME ends in /pin: reachable by GET and DELETE when encoded, and a POST to its raw path pins the
    // shorter name instead of touching it.
    const name = `${RUN}-tail/pin`;
    const w = await req({ method: 'POST', target: '/memory', headers: [JSON_CT], body: JSON.stringify({ filename: name, content: 'ends in /pin' }) });
    const g = await req({ target: '/memory/' + encodeURIComponent(name) });
    report(w.status === 200 && g.status === 200 && g.json && g.json.content === 'ends in /pin', 'path: a name ending in /pin is reachable encoded',
      'written, then GET /memory/<encoded> is 200 with its content', `${summary(w)} / ${summary(g)}`);
    const pinRaw = await req({ method: 'POST', target: `/memory/${RUN}-tail/pin`, headers: [JSON_CT], body: '{"value":true}' });
    report(pinRaw.status === 404, 'path: POST to that name raw goes to the pin route for the shorter name', '404 memory not found (the shorter name does not exist)', summary(pinRaw));
    toDelete.push(name);
  }

  // ---- 9. Errors ----
  console.log('# 9. Errors');
  for (const target of ['/captures?since=not-a-date', '/captures?limit=abc', '/captures?until=%27%3B--', '/memory/%E0%A4%A']) {
    const r = await req({ target });
    report(!LEAK.test(r.text), `errors: GET ${target} body names no path, stack or SQL`, 'no path, stack frame or SQL text in the body', summary(r));
  }
  const nf = await req({ target: '/nowhere' });
  report(nf.status === 404 && !LEAK.test(nf.text), 'errors: the fall-through 404', '404, no path or stack', summary(nf));

  // ---- 5. Refusals carry no CORS, checked once more on every refusal class ----
  console.log('# 5. Refusal headers');
  expectRefused('refusal: forbidden host carries no access-control-*', await req({ host: `evil.example:${PORT}`, origin: OWN }));
  expectRefused('refusal: forbidden origin carries no access-control-*', await req({ origin: 'https://evil.example' }));

  // ---- 10. The bound port ----
  console.log('# 10. The bound port');
  expectRefused('port: Host on port 0', await req({ host: '127.0.0.1:0' }));
  expectRefused('port: own-origin form on port 0', await req({ origin: 'http://127.0.0.1:0' }));
  expectAllowed('port: Host on the bound port', await req({ host: `127.0.0.1:${PORT}` }), '*');

  // ---- clean up the rows the controls and accepted cases wrote ----
  for (const f of toDelete) await req({ method: 'DELETE', target: '/memory/' + encodeURIComponent(f) });
  console.log(`# done: ${failures} FAIL line(s); deleted ${toDelete.length} row(s) this run wrote`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.log(`FAIL  harness crashed  | expected: a clean run  | got: ${e && e.stack}`); process.exit(1); });
