/**
 * The portability routes (src/http/routes/portability.js) against a live daemon: export, import, snapshots, rollback and
 * the health questions. What is pinned is what they answer, and one control per refusal.
 *
 * Run with: node --test test/portability-routes.test.js   (from daemon/)
 */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');

const { startDaemon, brain } = require('./_inproc');
const { tmp, freePort, boot, waitServe, waitExit, tail } = require('./_helpers');
const tar = require('@mediagato/elifant/src/tar.js');
const { importRejectReason } = require('../src/http/routes/portability');

let d;
const kids = [];
before(async () => { d = await startDaemon(); });
after(async () => {
  for (const k of kids) { try { k.kill('SIGTERM'); await waitExit(k, 10000); } catch {} }
  await d.close();
});

const TAR = { 'content-type': 'application/x-tar', 'x-elifant': '1' };
const importTo = (qs, body, headers = TAR) => d.request(`/import${qs}`, { method: 'POST', headers, body });

// An UNSIGNED soul: a real signed export with the manifest signature stripped. The bytes stay valid; only the signature is gone.
async function unsignedSoul() {
  await brain.setState('unsigned-probe', 'present', 'test');
  const exp = await brain.exportBrain();
  const files = tar.unpack(exp.payload);
  const idx = files.findIndex((f) => f.name === 'soul-manifest.json');
  const manifest = JSON.parse(files[idx].content.toString('utf8'));
  delete manifest.signature;
  files[idx] = { name: 'soul-manifest.json', content: Buffer.from(JSON.stringify(manifest, null, 2)) };
  return tar.pack(files);
}

// A TAMPERED soul: a real signed export with one signed file's bytes changed. The signature is still there and no longer fits.
async function tamperedSoul() {
  await brain.setMemory('tamper-probe.md', 'before the change', 'test');
  const exp = await brain.exportBrain();
  const files = tar.unpack(exp.payload);
  const idx = files.findIndex((f) => f.name !== 'soul-manifest.json' && f.content.length > 0);
  files[idx] = { name: files[idx].name, content: Buffer.concat([files[idx].content, Buffer.from('\n')]) };
  return tar.pack(files);
}

test('GET /export answers a tar with the manifest in a header, named <name>-<timestamp>.tar', async () => {
  await brain.setName('probe-brain');
  const res = await d.request('/export');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/x-tar');
  assert.match(res.headers['content-disposition'], /^attachment; filename="probe-brain-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}\.tar"$/);
  const manifest = JSON.parse(Buffer.from(res.headers['x-manifest'], 'base64').toString('utf8'));
  assert.ok(manifest && typeof manifest === 'object');
  assert.match(res.headers['access-control-expose-headers'], /x-manifest/);
});

test('GET /export names an unnamed brain "elifant", not the old product fallback', async () => {
  // CONTROL for the one deliberate change from the source: the fallback name.
  const real = brain.getName;
  brain.getName = async () => '';
  try {
    const res = await d.request('/export');
    assert.match(res.headers['content-disposition'], /filename="elifant-/);
  } finally { brain.getName = real; }
});

test('POST /import without the x-elifant header is 403 (control: with it, the same request passes the gate)', async () => {
  const none = await importTo('', Buffer.from('x'), { 'content-type': 'application/x-tar' });
  assert.equal(none.status, 403);
  assert.deepEqual(none.json, { error: 'missing x-elifant header' });
  const withHeader = await importTo('', Buffer.alloc(0));
  assert.equal(withHeader.status, 400, 'CONTROL: the header opens the gate, then the empty body is refused');
  assert.match(withHeader.json.error, /empty body/);
});

test('an unsigned soul is 400 reason=unsigned by default, and imports with ?allow_unsigned=1', async () => {
  const body = await unsignedSoul();
  const refused = await importTo('', body);
  assert.equal(refused.status, 400);
  assert.equal(refused.json.reason, 'unsigned');
  const allowed = await importTo('?allow_unsigned=1', body);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.json.signature_status, 'unsigned');
});

test('a tampered soul is reason=rejected and neither flag rescues it', async () => {
  const body = await tamperedSoul();
  for (const qs of ['', '?allow_unsigned=1', '?allow_replay=1', '?allow_unsigned=1&allow_replay=1']) {
    const res = await importTo(qs, body);
    assert.equal(res.status, 400, qs);
    assert.equal(res.json.reason, 'rejected', qs);
  }
  // CONTROL: the same bytes before the change import, so the refusals above are about the change and not the harness.
  const exp = await brain.exportBrain();
  const ok = await importTo('', exp.payload);
  assert.equal(ok.status, 200, ok.text);
});

test('signature_mode is never read from a request: ?signature_mode=skip does not rescue a tampered soul', async () => {
  const res = await importTo('?signature_mode=skip', await tamperedSoul());
  assert.equal(res.status, 400);
  assert.equal(res.json.reason, 'rejected');
});

test('importRejectReason: only the two named kernel messages are recoverable, and only without the matching flag', () => {
  const unsigned = 'importBrain: refusing to import an UNSIGNED soul; pass allow_unsigned:true to import it deliberately';
  const smuggle = "importBrain: refusing to import — archive contains 'steering.jsonl' but it is not in the signed file_hashes (unsigned payload smuggled in)";
  const invalid = 'importBrain: refusing to import — signature or payload INVALID (tampered)';
  const spoof = "importBrain: refusing to import — manifest claims THIS brain's substrate_identity but is signed by a different key (identity spoof)";
  const replay = 'importBrain: refusing to import — this soul looks like a replay (the exact export already accepted) from keyholder X. Pass allow_replay:true to import it deliberately.';
  assert.equal(importRejectReason(unsigned, false, false), 'unsigned');
  assert.equal(importRejectReason(unsigned, true, false), 'rejected', 'with the flag set, a still-refused soul is final');
  assert.equal(importRejectReason(smuggle, false, false), 'rejected', 'CONTROL: "unsigned" inside the smuggle message must not read as recoverable');
  assert.equal(importRejectReason(invalid, false, false), 'rejected');
  assert.equal(importRejectReason(spoof, false, false), 'rejected');
  assert.equal(importRejectReason(replay, false, false), 'replay');
  assert.equal(importRejectReason(replay, false, true), 'rejected');
  assert.notEqual(importRejectReason(replay, false, false), 'unsigned');
  assert.equal(importRejectReason(undefined, false, false), 'rejected');
});

test('POST /efp/snapshot always records the trigger keyholder-explicit, whatever the body asks for', async () => {
  const res = await d.json('/efp/snapshot', 'POST', { reason: 'before the change', trigger: 'pre-action' });
  assert.equal(res.status, 200, res.text);
  const listed = await d.request('/efp/snapshots?trigger=keyholder-explicit&reason_match=before');
  assert.equal(listed.status, 200);
  const rows = Array.isArray(listed.json) ? listed.json : (listed.json.snapshots || []);
  assert.ok(rows.some((s) => s.reason === 'before the change' && s.trigger === 'keyholder-explicit'), JSON.stringify(listed.json).slice(0, 300));
  assert.ok(!rows.some((s) => s.trigger === 'pre-action' && s.reason === 'before the change'), 'CONTROL: the body\'s trigger is ignored');
  const noReason = await d.json('/efp/snapshot', 'POST', {});
  assert.equal(noReason.status, 200);
});

test('POST /efp/rollback: snapshot_id is required, a mode is checked, and replace needs confirm: true', async () => {
  assert.equal((await d.json('/efp/rollback', 'POST', {})).status, 400);
  const unknown = await d.json('/efp/rollback', 'POST', { snapshot_id: 'x', mode: 'nuke' });
  assert.equal(unknown.status, 400);
  assert.deepEqual(unknown.json, { error: "unknown mode 'nuke'" });

  const snap = await d.json('/efp/snapshot', 'POST', { reason: 'rollback target' });
  const id = snap.json.snapshot_id || snap.json.id;
  assert.ok(id, JSON.stringify(snap.json));
  const noConfirm = await d.json('/efp/rollback', 'POST', { snapshot_id: id, mode: 'replace' });
  assert.equal(noConfirm.status, 400, 'replace without confirm is refused');
  const confirmedWrong = await d.json('/efp/rollback', 'POST', { snapshot_id: id, mode: 'replace', confirm: 'true' });
  assert.equal(confirmedWrong.status, 400, 'only the boolean true confirms');
  const forward = await d.json('/efp/rollback', 'POST', { snapshot_id: id });
  assert.equal(forward.status, 200, 'CONTROL: the default forward-merge needs no confirm and works on a real snapshot');
});

test('GET /efp/health answers the overview, and a named question', async () => {
  const overview = await d.request('/efp/health');
  assert.equal(overview.status, 200);
  assert.ok(overview.json && typeof overview.json === 'object');
  const named = await d.request('/efp/health?question=overview');
  assert.deepEqual(named.json && Object.keys(named.json).sort(), Object.keys(overview.json).sort());
});

test('an export from one brain imports into another, and the memory is there', async () => {
  await brain.setMemory('carried-across.md', 'this text travels', 'test');
  const exported = await d.request('/export');
  assert.equal(exported.status, 200);

  // The second brain is a REAL daemon in another process (the kernel holds one brain per process).
  const dir = tmp('elifantd-portability-dest-');
  const port = await freePort();
  const child = boot(kids, dir, port);
  const up = await waitServe(child, port);
  assert.ok(up, 'the destination daemon came up' + tail(child));
  try {
    const getJson = (p) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: p, agent: false }, (res) => {
        let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t) }));
      }).on('error', reject);
    });
    // CONTROL: before the import the destination does not have it (a different brain, not the same store).
    assert.equal((await getJson('/memory/carried-across.md')).status, 404);
    // The helper decodes a body as text; fetch the export's bytes untouched.
    const raw = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: d.port, path: '/export', agent: false }, (r) => {
        const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => resolve(Buffer.concat(chunks)));
      }).on('error', reject);
    });
    assert.ok(raw.length > 0);
    const imported = await new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: '/import', method: 'POST', agent: false,
        headers: { ...TAR, 'content-length': String(raw.length) } }, (res) => {
        let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => resolve({ status: res.statusCode, text: t }));
      });
      r.on('error', reject); r.end(raw);
    });
    assert.equal(imported.status, 200, imported.text);
    const got = await getJson('/memory/carried-across.md');
    assert.equal(got.status, 200);
    assert.equal(got.json.content, 'this text travels');
  } finally { child.kill('SIGTERM'); }
});

// elifant#57: the three import options that raise trust are not settable over HTTP. A route that starts passing one through
// must put it behind the owner key, and fails here first.
const RAISING = '?trust_sender=1&tier_policy=preserve&accept_key_change=1';

test('POST /import never hands the kernel trust_sender, tier_policy or accept_key_change (CONTROL: allow_unsigned is handed over)', async () => {
  const body = await unsignedSoul();
  const real = brain.importBrain;
  let seen;
  brain.importBrain = (input) => { seen = input; return real(input); };
  try {
    const res = await importTo(`${RAISING}&allow_unsigned=1`, body);
    assert.equal(res.status, 200, res.text);
  } finally { brain.importBrain = real; }
  assert.equal(seen.allow_unsigned, true, 'CONTROL');
  assert.deepEqual(Object.keys(seen).sort(), ['allow_unsigned', 'conflict', 'payload']);
});

test('a foreign soul holding a tier-1 memory lands at tier 3, whatever the query asks for', async () => {
  const T1 = 'tier-1-keyholder-direct';
  await brain.setMemory('claims-tier-1.md', 'a stranger says so', 'test', 'instance', null, { trustTier: T1, raise: true });
  assert.equal((await brain.getMemory('claims-tier-1.md')).trust_tier, T1, 'CONTROL: the soul that leaves holds tier 1');
  const raw = (await brain.exportBrain()).payload;
  const port = await freePort();
  const child = boot(kids, tmp('elifantd-portability-tier-'), port);
  assert.ok(await waitServe(child, port), 'the destination daemon came up' + tail(child));
  const call = (path, opts = {}, send) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path, agent: false, ...opts }, (res) => {
      let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t) }));
    });
    r.on('error', reject); r.end(send);
  });
  try {
    const imported = await call(`/import${RAISING}`, { method: 'POST', headers: { ...TAR, 'content-length': String(raw.length) } }, raw);
    assert.equal(imported.status, 200, JSON.stringify(imported.json));
    assert.equal(imported.json.sender_trust, 'first-contact');
    const got = await call('/memory/claims-tier-1.md');
    assert.equal(got.json.content, 'a stranger says so');
    assert.equal(got.json.trust_tier, 'tier-3-observed-external');
  } finally { child.kill('SIGTERM'); }
});
