'use strict';
/**
 * The optional owner key (D9). Off by default. When it is on, the daemon refuses any caller that cannot prove it holds
 * a file only the owner can read.
 *
 * The key itself is NEVER sent. A daemon on the port might be another user's, and a client that sent the key to whatever
 * answered would hand it over. Each request carries a short-lived PROOF computed from the key instead, which a wrong
 * daemon cannot turn back into the key.
 *
 * THE CLIENT CONTRACT (until the connect slice wraps it, this is all there is):
 *   1. Read <dataDir>/elifant.key. It holds the key as base64url text (32 random bytes), one line.
 *   2. For every request: ts = integer unix seconds now; path = the request's pathname plus query EXACTLY as sent
 *      (`/memory/a.md?x=1`); method = the HTTP method.
 *   3. requestId = a fresh random value for THIS request, 16 bytes or more, unpadded base64url (22 to 64 characters).
 *      proof = base64url(HMAC-SHA256(keyBytes, ts + "\n" + METHOD + "\n" + path + "\n" + bodyHash + "\n" + requestId)),
 *      keyBytes being the 32 decoded bytes and bodyHash the lower-case hex SHA-256 of the request body as sent (of nothing
 *      for a request with none).
 *   4. Send `x-elifant-ts: <ts>`, `x-elifant-body-sha256: <bodyHash>`, `x-elifant-request-id: <requestId>` and
 *      `x-elifant-proof: <proof>` with EVERY request, `GET` included. The daemon checks the proof with the header's hash
 *      before it reads any body, then checks the hash against the body. A proof is good ONCE: within 120 seconds either
 *      side of the daemon's clock, for that method, path and body, and never for an id the daemon has already taken or a
 *      ts from before it started. A retry is a new request: new id, new proof.
 *   `sign({ key, method, path, ts, body, requestId })` below does step 3; `signHeaders({ key, method, path, body })` makes
 *   the id and returns all four headers.
 *
 * Before it signs anything a client asks the daemon to prove it holds the key: GET /health with `x-elifant-nonce: <nonce>`
 * (a fresh random value, base64url, 22 to 64 characters) is answered with `key_proof` (see healthProof below).
 *
 * `GET /health` says `key_required`. Without a proof it answers only { ok, name, family, version, key_required }.
 * Pages a browser opens (/doctor, the bowl) cannot send headers, so with the key on they answer 401 like everything else.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const KEY_FILE = 'elifant.key';
const TS_HEADER = 'x-elifant-ts';
const PROOF_HEADER = 'x-elifant-proof';
const BODY_HASH_HEADER = 'x-elifant-body-sha256';
const REQUEST_ID_HEADER = 'x-elifant-request-id';
const RESTART_SLACK_SECONDS = 2;
const WINDOW_SECONDS = 120;
const KEY_BYTES = 32;

class KeyError extends Error {}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function keyPath(dataDir) { return path.join(dataDir, KEY_FILE); }

// A new key: 32 random bytes, base64url.
function generate() { return b64url(crypto.randomBytes(KEY_BYTES)); }

// The key bytes from either spelling (the base64url text, or the bytes). null when it is not a 32-byte key.
function keyBytes(key) {
  try {
    const buf = Buffer.isBuffer(key) ? key : (typeof key === 'string' && /^[A-Za-z0-9_-]+$/.test(key.trim()) ? Buffer.from(key.trim(), 'base64url') : null);
    return buf && buf.length === KEY_BYTES ? buf : null;
  } catch { return null; }
}

// The lower-case hex SHA-256 of a request body's bytes; of nothing, for a request with no body (elifant#70 f).
function bodyHash(body) {
  return crypto.createHash('sha256').update(body === undefined || body === null ? '' : body).digest('hex');
}

// `hashText` is the hash as the request's header states it; when absent it is made from `body`.
function proofOf(bytes, method, p, ts, body, hashText, requestId) {
  const hash = hashText === undefined ? bodyHash(body) : hashText;
  return b64url(crypto.createHmac('sha256', bytes).update(`${ts}\n${String(method).toUpperCase()}\n${p}\n${hash}\n${requestId}`).digest());
}

// The proof for one request. `body` is the request's bytes (a Buffer or a string), absent for a request with none.
// Throws on a key that is not a key (a signer with a bad key is a programming error, unlike verify, which is asked by
// strangers and throws on nothing).
function sign({ key, method, path: p, ts, body, requestId }) {
  const bytes = keyBytes(key);
  if (!bytes) throw new KeyError('sign: the key is not a 32-byte key');
  // The text a request proof signs starts with the time and a health proof's starts with `health`: that separation holds only
  // while the time is a canonical integer, so a signer that passes anything else is refused here, not trusted to be a clock.
  if (!/^\d{1,15}$/.test(String(ts)) || String(Number(ts)) !== String(ts)) throw new KeyError('sign: ts must be a canonical integer of seconds');
  if (!validRequestId(requestId)) throw new KeyError('sign: requestId must be 22 to 64 base64url characters, fresh for this request');
  return proofOf(bytes, method, p, ts, body, undefined, requestId);
}

// The four headers of one signed request (a client's side): the time, the hash of the body (of nothing, for a request with
// none), a fresh id and the proof. The hash travels in a header so the daemon can check the proof before it reads any body.
// One call, one request: sending the same headers twice is refused the second time.
function signHeaders({ key, method, path: p, body, ts }) {
  const t = ts === undefined ? String(Math.floor(Date.now() / 1000)) : String(ts);
  const requestId = makeNonce();
  return { [TS_HEADER]: t, [BODY_HASH_HEADER]: bodyHash(body), [REQUEST_ID_HEADER]: requestId, [PROOF_HEADER]: sign({ key, method, path: p, ts: t, body, requestId }) };
}

// true only for a proof made from this key, for this method and path, with a ts within 120 seconds of now. Both sides are
// hashed first so timingSafeEqual always sees equal-length buffers whatever a caller sent. Never throws.
function verify(args) {
  try {
    const { key, method, path: p, ts, proof, now, body, bodySha256, requestId } = args || {};
    const bytes = keyBytes(key);
    if (!bytes || typeof proof !== 'string' || typeof p !== 'string' || !validRequestId(requestId)) return false;
    const t = typeof ts === 'string' && /^\d{1,15}$/.test(ts) ? Number(ts) : ts;
    if (!Number.isInteger(t) || String(t) !== String(ts)) return false;   // canonical integer text only: "0123" is not 123
    const at = now === undefined ? Math.floor(Date.now() / 1000) : now;
    if (Math.abs(at - t) > WINDOW_SECONDS) return false;
    const want = crypto.createHash('sha256').update(proofOf(bytes, method, p, t, body, bodySha256, requestId)).digest();
    const got = crypto.createHash('sha256').update(proof).digest();
    return crypto.timingSafeEqual(want, got);
  } catch { return false; }
}

// Cheap, before anything else is done with the request: does it carry the four headers in a shape that could verify (a
// canonical ts inside the window, a proof of 43 base64url characters, a hash of 64 lower-case hex characters, an id)?
function claimsProof(ts, proof, hash, requestId, now) {
  if (!validRequestId(requestId)) return false;
  if (typeof ts !== 'string' || !/^\d{1,15}$/.test(ts) || String(Number(ts)) !== ts) return false;
  if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return false;   // 32 bytes, unpadded base64url
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return false;
  const at = now === undefined ? Math.floor(Date.now() / 1000) : now;
  return Math.abs(at - Number(ts)) <= WINDOW_SECONDS;
}

// What makes a proof single-use (elifant#82): the daemon takes each request id once, and keeps it for as long as its ts
// could still be accepted. Only a proof that already verified gets here, so only a holder of the key can add to it. Ids
// live in memory, so a ts from before this process started is refused: a restart does not make old proofs new.
// take() -> true the first time, false for an id already taken or a ts older than the start.
function createReplayGuard({ now = () => Math.floor(Date.now() / 1000) } = {}) {
  const floor = now() - RESTART_SLACK_SECONDS;
  const seen = new Map();   // id -> the last second its proof could still be accepted
  let swept = floor;
  return {
    take(requestId, ts) {
      const at = now();
      if (at > swept) {   // at most one sweep a second
        swept = at;
        for (const [id, until] of seen) if (until < at) seen.delete(id);
      }
      if (ts < floor || seen.has(requestId)) return false;
      seen.set(requestId, ts + WINDOW_SECONDS);
      return true;
    },
    size: () => seen.size,
  };
}

// The daemon's proof, to a client, that it holds the key (elifant#70 f). A client sends a fresh nonce with GET /health; the
// answer carries HMAC-SHA256(key, "health\n<nonce>\n<dbPath>"). The text starts with `health`, a request proof's with a time,
// so neither is valid as the other. dbPath is what the daemon reports in its full /health answer.
const NONCE_HEADER = 'x-elifant-nonce';
const NONCE_RE = /^[A-Za-z0-9_-]{22,64}$/;
function makeNonce() { return b64url(crypto.randomBytes(16)); }
function validNonce(nonce) { return typeof nonce === 'string' && NONCE_RE.test(nonce); }
function validRequestId(id) { return typeof id === 'string' && NONCE_RE.test(id); }
function healthProofOf(bytes, nonce, dbPath) {
  return b64url(crypto.createHmac('sha256', bytes).update(`health\n${nonce}\n${dbPath}`).digest());
}
// The daemon's side. Throws on a key that is not a key; null for a nonce that is not a nonce (the answer then has no proof).
function healthProof({ key, nonce, dbPath }) {
  const bytes = keyBytes(key);
  if (!bytes) throw new KeyError('healthProof: the key is not a 32-byte key');
  return validNonce(nonce) && typeof dbPath === 'string' ? healthProofOf(bytes, nonce, dbPath) : null;
}
// The brain folders `dataDir` can be spelled as by the daemon that holds it: <data dir>/brain, resolved, and with symlinks followed.
function expectedBrainPaths(dataDir) {
  const dir = path.resolve(dataDir);
  const out = [path.join(dir, 'brain')];
  try { const real = path.join(fs.realpathSync(dir), 'brain'); if (!out.includes(real)) out.push(real); } catch { /* the folder is not there */ }
  return out;
}
// Does this /health answer, to the nonce this client sent, show that the daemon holds the key of `dataDir`? Never throws.
function answerShowsKey({ answer, nonce, dataDir, key }) {
  try {
    return !!answer && typeof answer.key_proof === 'string'
      && expectedBrainPaths(dataDir).some((dbPath) => verifyHealth({ key, nonce, dbPath, proof: answer.key_proof }));
  } catch { return false; }
}
// The client's side. Never throws.
function verifyHealth({ key, nonce, dbPath, proof }) {
  try {
    const bytes = keyBytes(key);
    if (!bytes || !validNonce(nonce) || typeof dbPath !== 'string' || typeof proof !== 'string') return false;
    const want = crypto.createHash('sha256').update(healthProofOf(bytes, nonce, dbPath)).digest();
    const got = crypto.createHash('sha256').update(proof).digest();
    return crypto.timingSafeEqual(want, got);
  } catch { return false; }
}

// A client that holds an owner key file for `dataDir` does not use a server that says no key is required (an impostor that
// says so would be trusted with every write) unless it is told to: ELIFANT_ALLOW_KEYLESS=1. A message, or null when the answer
// may be used.
function keylessRefusal(dataDir, env = process.env) {
  if (env.ELIFANT_ALLOW_KEYLESS === '1') return null;
  const file = keyPath(dataDir);
  if (!fs.existsSync(file)) return null;
  return `it says it needs no owner key, but ${file} is there, so it is not trusted as the daemon of that key. If it is yours and was started without --require-key, set ELIFANT_ALLOW_KEYLESS=1 to use it anyway`;
}

// `elifantd --init-key`: write <dataDir>/elifant.key, mode 0600 where the platform has modes. An exclusive create: it never
// replaces a key (replacing one is deleting the file by hand). Returns the PATH, never the value. Throws KeyError with
// code 'EEXIST' when the file is there. On Windows no ACL is set from here: the data dir sits in the user's profile and
// inherits its ACL.
function initKey(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = keyPath(dataDir);
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (e) {
    if (e && e.code === 'EEXIST') { const err = new KeyError(`${file} already exists; a key is replaced by deleting the file by hand`); err.code = 'EEXIST'; throw err; }
    throw e;
  }
  try { fs.writeSync(fd, generate() + '\n'); } finally { fs.closeSync(fd); }
  return file;
}

// The key bytes from <dataDir>/elifant.key, read once at start. Throws KeyError naming --init-key when it is absent, and,
// where the platform has file modes, when anyone but the owner has any access to it (a key others can read proves nothing).
function loadKey(dataDir) {
  const file = keyPath(dataDir);
  let text;
  let mode;
  try {
    const fd = fs.openSync(file, 'r');
    try { mode = fs.fstatSync(fd).mode; text = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
  } catch (e) {
    if (e && e.code === 'ENOENT') throw new KeyError(`the owner key is required but ${file} does not exist; run elifantd --init-key to create it`);
    throw new KeyError(`the owner key file ${file} could not be read: ${e && e.code ? e.code : 'error'}`);
  }
  if (process.platform !== 'win32' && (mode & 0o077)) {
    throw new KeyError(`the owner key file ${file} is open to other users (mode ${(mode & 0o777).toString(8)}); run chmod 600 on it`);
  }
  const bytes = keyBytes(text);
  if (!bytes) throw new KeyError(`the owner key file ${file} does not hold a 32-byte key; run elifantd --init-key on a fresh data dir`);
  return bytes;
}

module.exports = {
  KEY_FILE, TS_HEADER, PROOF_HEADER, BODY_HASH_HEADER, NONCE_HEADER, WINDOW_SECONDS, KeyError, keyPath, generate, bodyHash, sign, signHeaders, verify, claimsProof,
  keylessRefusal, makeNonce, validNonce, healthProof, verifyHealth, expectedBrainPaths, answerShowsKey, initKey, loadKey,
  REQUEST_ID_HEADER, createReplayGuard,
};
