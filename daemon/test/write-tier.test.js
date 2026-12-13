/**
 * HTTP writes carry a trust tier (D10, src/write-tier.js): the standalone daemon stores a bare write as observed content, a face
 * that embeds it keeps the keyholder's tier through `defaultWriteTier`, a writer may state its own, an unknown name writes
 * nothing. A tier above the daemon's default needs the owner key (elifant#54), and so does keeping one over a bare overwrite:
 * without it the row is lowered to the default, never raised (elifant#56). Each with its control.
 *
 * Run with: node --test test/write-tier.test.js   (from daemon/)
 */
'use strict';
process.env.ELIFANT_TEST_INTERNALS = '1';   // the kernel's test door: the tier a state or a capture row holds is read directly
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { startDaemon, brain, config } = require('./_inproc');
const { tmp, BIN } = require('./_helpers');
const key = require('../src/key');

const K = Buffer.alloc(32, 7).toString('base64url');

const T1 = 'tier-1-keyholder-direct';
const T3 = 'tier-3-observed-external';
const T4 = 'tier-4-raw-exhaust';

// `d` signs every request with the owner key; `d.bare` sends the same without a proof.
function signing(daemon) {
  const headers = (p, method, body) => {
    const ts = Math.floor(Date.now() / 1000);
    return key.signHeaders({ key: K, method, path: p, ts, body });
  };
  return {
    ...daemon,
    bare: daemon,
    request: (p, o = {}) => daemon.request(p, { ...o, headers: { ...headers(p, o.method || 'GET', o.body), ...(o.headers || {}) } }),
    json: (p, method, obj) => daemon.json(p, method, obj, headers(p, method, JSON.stringify(obj))),
  };
}
// The same running daemon as one that does not require the key: the standalone default.
async function keyless(fn) {
  config.configure({ requireKey: false });
  try { await fn(); } finally { config.configure({ requireKey: true }); }
}

let d;
before(async () => { d = signing(await startDaemon({ requireKey: true, ownerKey: Buffer.from(K, 'base64url') })); });
after(async () => { await d.close(); });

const memTier = async (f) => (await brain.getMemory(f) || {}).trust_tier;
const stateTier = async (k) => ((await brain._internal.query('SELECT trust_tier FROM state WHERE key = $1', [k])).rows[0] || {}).trust_tier;

// The Mind's own candidate rule, read out of its source so that a change there fails here instead of leaving this test measuring
// an old rule: a memory is a candidate only at the keyholder's tier (src/mind.js, SOURCE_WHERE).
async function candidates() {
  const src = fs.readFileSync(path.join(path.dirname(require.resolve('@mediagato/elifant')), 'mind.js'), 'utf8');
  assert.match(src, /AND synthesized_via IS NULL AND trust_tier = '\$\{trustTier\.KEYHOLDER_DIRECT\}'/, 'the Mind still admits only the keyholder tier');
  const r = await brain._internal.query(
    `SELECT filename FROM memories WHERE deleted_at IS NULL AND (archived = false OR archived_reason = 'decay') AND synthesized_via IS NULL AND trust_tier = '${T1}'`);
  return r.rows.map((x) => x.filename);
}

test('/health says the tier a bare write gets', async () => {
  assert.equal((await d.request('/health')).json.default_write_tier, T3);
});

test('standalone default: a bare POST /memory is stored observed and is not a Mind candidate; stated as the keyholder\'s it is tier 1 and is', async () => {
  const bare = await d.json('/memory', 'POST', { filename: 'bare.md', content: 'said over http' });
  assert.equal(bare.status, 200, bare.text);
  assert.equal(bare.json.trust_tier, T3, 'the response names the stored tier');
  assert.equal(await memTier('bare.md'), T3);
  const mine = await d.json('/memory', 'POST', { filename: 'mine.md', content: 'my own words', trust_tier: T1 });
  assert.equal(mine.json.trust_tier, T1);
  assert.equal(await memTier('mine.md'), T1);
  const c = await candidates();
  assert.ok(!c.includes('bare.md'), 'the observed memory is not a candidate');
  assert.ok(c.includes('mine.md'), 'CONTROL: the keyholder\'s is, through the same query');
});

test('a bare overwrite of a tier-1 row does not lower it, and a stated tier may raise a lower one', async () => {
  await d.json('/memory', 'POST', { filename: 'keep.md', content: 'v1', trust_tier: T1 });
  const again = await d.json('/memory', 'POST', { filename: 'keep.md', content: 'v2, nothing said' });
  assert.equal(again.json.trust_tier, T1, 'an update that states none keeps what the row has');
  assert.equal(await memTier('keep.md'), T1);
  assert.equal((await brain.getMemory('keep.md')).content, 'v2, nothing said', 'CONTROL: the overwrite did happen');
  await d.json('/memory', 'POST', { filename: 'raw.md', content: 'v1', trust_tier: T4 });
  assert.equal((await d.json('/memory', 'POST', { filename: 'raw.md', content: 'v2' })).json.trust_tier, T4, 'a bare write does not raise either');
  assert.equal((await d.json('/memory', 'POST', { filename: 'raw.md', content: 'v3', trust_tier: T1 })).json.trust_tier, T1, 'CONTROL: saying so raises it');
});

test('a bare write over a DELETED row that held a lower tier than the default is not a 500 and does not raise it', async () => {
  // the default (observed, tier 3) is above raw exhaust (tier 4): stating it would be a raise nobody asked for
  await d.json('/memory', 'POST', { filename: 'gone.md', content: 'x', trust_tier: T4 });
  assert.equal((await d.request('/memory/gone.md', { method: 'DELETE' })).status, 200);
  const r = await d.json('/memory', 'POST', { filename: 'gone.md', content: 'back' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.trust_tier, T4);
});

test('an unknown trust_tier is 400 naming the valid ones, and the row was not written; so is the Mind\'s own tier', async () => {
  for (const bad of ['tier-9', 'tier-2-synthesized', '', null, 7, ['tier-1-keyholder-direct']]) {
    const r = await d.json('/memory', 'POST', { filename: 'never.md', content: 'x', trust_tier: bad });
    assert.equal(r.status, 400, JSON.stringify(bad) + ' ' + r.text);
    assert.match(r.json.error, /tier-1-keyholder-direct, tier-3-observed-external, tier-4-raw-exhaust/);
    assert.equal(await brain.getMemory('never.md'), null, 'not written: ' + JSON.stringify(bad));
    assert.equal((await d.json('/state/never', 'POST', { value: 'x', trust_tier: bad })).status, 400);
    assert.equal(await brain.getState('never'), null);
    assert.equal((await d.json('/capture', 'POST', { source: 'never', data: {}, trust_tier: bad })).status, 400);
  }
  assert.equal((await brain.getCaptures({ source: 'never' })).length, 0, 'no capture was written either');
  assert.equal((await d.json('/memory', 'POST', { filename: 'never.md', content: 'x', trust_tier: T1 })).status, 200, 'CONTROL: a valid one writes');
});

test('POST /state/<key>: bare new key is observed, stated is stored, a bare overwrite keeps the row\'s tier and says it does not read it back', async () => {
  const a = await d.json('/state/a', 'POST', { value: '1' });
  assert.deepEqual(a.json, { saved: 'a', trust_tier: T3 });
  assert.equal(await stateTier('a'), T3);
  assert.deepEqual((await d.json('/state/b', 'POST', { value: '1', trust_tier: T1 })).json, { saved: 'b', trust_tier: T1 });
  const over = await d.json('/state/b', 'POST', { value: '2' });
  assert.deepEqual(over.json, { saved: 'b', trust_tier: null, trust_tier_kept: true });
  assert.equal(await stateTier('b'), T1, 'the row kept its tier');
  assert.equal((await brain.getState('b')).value, '2', 'CONTROL: and the overwrite happened');
});

test('POST /capture: a bare capture carries the default, a stated one its own, and data that cannot carry a tier says so', async () => {
  const bare = await d.json('/capture', 'POST', { source: 's1', data: { note: 'x' } });
  assert.equal(bare.status, 200, bare.text);
  assert.equal(bare.json.trust_tier, T3);
  assert.equal((await brain.getCaptures({ source: 's1' }))[0].data.trust_tier, T3);
  const smuggled = await d.json('/capture', 'POST', { source: 's2', data: { trust_tier: T1 } });
  assert.equal(smuggled.json.trust_tier, T3);
  assert.equal((await brain.getCaptures({ source: 's2' }))[0].data.trust_tier, T3, 'a tier hidden in the data is not a statement');
  const stated = await d.json('/capture', 'POST', { source: 's3', data: {}, trust_tier: T1 });
  assert.equal(stated.json.trust_tier, T1);
  const text = await d.json('/capture', 'POST', { source: 's4', data: 'just text' });
  assert.equal(text.status, 200, text.text);
  assert.equal(text.json.trust_tier, null, 'a text payload cannot carry one, and the response says none was written');
  assert.equal((await d.json('/capture', 'POST', { source: 's5', data: 'just text', trust_tier: T1 })).status, 400);
  assert.equal((await brain.getCaptures({ source: 's5' })).length, 0);
});

test('a face that embeds the daemon with defaultWriteTier tier-1 stores a bare write as the keyholder\'s (today\'s behaviour)', async () => {
  config.configure({ defaultWriteTier: T1 });
  try {
    const r = await d.json('/memory', 'POST', { filename: 'face.md', content: 'from a face' });
    assert.equal(r.json.trust_tier, T1);
    assert.equal(await memTier('face.md'), T1);
    assert.ok((await candidates()).includes('face.md'));
    assert.equal((await d.request('/health')).json.default_write_tier, T1);
    assert.equal((await d.json('/state/face', 'POST', { value: 'v' })).json.trust_tier, T1);
  } finally { config.configure({ defaultWriteTier: T3 }); }
});

test('config: the flag and the variable are validated, and a host\'s bad default refuses to resolve', () => {
  assert.equal(config.parseDefaultWriteTier([], {}), undefined);
  assert.equal(config.parseDefaultWriteTier(['--default-write-tier', T1], {}), T1);
  assert.equal(config.parseDefaultWriteTier(['--default-write-tier=' + T4], {}), T4);
  assert.equal(config.parseDefaultWriteTier([], { ELIFANT_DEFAULT_WRITE_TIER: T1 }), T1);
  assert.equal(config.parseDefaultWriteTier(['--default-write-tier', T3], { ELIFANT_DEFAULT_WRITE_TIER: T1 }), T3, 'the flag wins');
  for (const [argv, env] of [[['--default-write-tier', 'tier-2-synthesized'], {}], [['--default-write-tier', 'nope'], {}], [[], { ELIFANT_DEFAULT_WRITE_TIER: 'nope' }], [['--default-write-tier'], {}]]) {
    assert.throws(() => config.parseDefaultWriteTier(argv, env), config.ConfigError, JSON.stringify([argv, env]));
  }
  config.configure({ defaultWriteTier: 'nope' });
  try { assert.throws(() => config.resolveDefaultWriteTier(), config.ConfigError); }
  finally { config.configure({ defaultWriteTier: T3 }); }
});

test('the real bin: an unknown default write tier exits 2 and opens no brain', () => {
  const dir = tmp('elifantd-tier-');
  try {
    for (const [args, env] of [[['--default-write-tier', 'tier-9'], {}], [[], { ELIFANT_DEFAULT_WRITE_TIER: 'tier-9' }]]) {
      const r = spawnSync(process.execPath, [BIN, '--data-dir', dir, '--port', '0', ...args], { encoding: 'utf8', timeout: 60000, env: { ...process.env, ...env } });
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, /unknown trust tier "tier-9"/);
      assert.equal(fs.existsSync(path.join(dir, 'brain')), false);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('keyless daemon: a tier above the default is 403 and nothing is written (CONTROL: the default and a lower one write; with the proof tier 1 writes)', async () => {
  await keyless(async () => {
    for (const [p, body] of [['/memory', { filename: 'up.md', content: 'x' }], ['/state/up', { value: 'x' }], ['/capture', { source: 'up', data: {} }]]) {
      const r = await d.bare.json(p, 'POST', { ...body, trust_tier: T1 });
      assert.equal(r.status, 403, p + ' ' + r.text);
      assert.match(r.json.error, /does not require the owner key .*--init-key.*--require-key/, p);
    }
    assert.equal(await brain.getMemory('up.md'), null);
    assert.equal(await brain.getState('up'), null);
    assert.equal((await brain.getCaptures({ source: 'up' })).length, 0);
    assert.equal((await d.bare.json('/memory', 'POST', { filename: 'up.md', content: 'x', trust_tier: T3 })).json.trust_tier, T3, 'the default may be stated');
    assert.equal((await d.bare.json('/state/up', 'POST', { value: 'x', trust_tier: T4 })).json.trust_tier, T4, 'and a lower one');
    // an existing row below the default can be raised to the default, no higher
    await d.bare.json('/memory', 'POST', { filename: 'low.md', content: 'x', trust_tier: T4 });
    assert.equal((await d.bare.json('/memory', 'POST', { filename: 'low.md', content: 'y', trust_tier: T1 })).status, 403);
    assert.equal(await memTier('low.md'), T4);
    assert.equal((await brain.getMemory('low.md')).content, 'x', 'the refused write changed nothing');
  });
  assert.equal((await d.json('/memory', 'POST', { filename: 'up2.md', content: 'x', trust_tier: T1 })).json.trust_tier, T1);
  const unproved = await d.bare.json('/memory', 'POST', { filename: 'up3.md', content: 'x', trust_tier: T1 });
  assert.equal(unproved.status, 401, 'with the key required, a call without a proof is refused at the door');
  assert.equal(await brain.getMemory('up3.md'), null);
});

test('a face whose default is tier 1 has nothing above it: it states tier 1 without the key', async () => {
  config.configure({ defaultWriteTier: T1 });
  try {
    await keyless(async () => {
      assert.equal((await d.bare.json('/memory', 'POST', { filename: 'face2.md', content: 'x', trust_tier: T1 })).json.trust_tier, T1);
    });
  } finally { config.configure({ defaultWriteTier: T3 }); }
});

test('the refusal says what is missing, and a default below observed makes observed a raise', () => {
  const { raiseRefusal } = require('../src/write-tier');
  assert.match(raiseRefusal(T1, T3, { keyRequired: true, proved: false }), /carried no valid proof/);
  assert.match(raiseRefusal(T3, T4, { keyRequired: false, proved: false }), /does not require the owner key/);
  assert.equal(raiseRefusal(T1, T3, { keyRequired: true, proved: true }), null);
  assert.equal(raiseRefusal(T4, T3, { keyRequired: false, proved: false }), null);
});

test('keyless daemon: a bare overwrite of a tier-1 memory or state row is written at the default tier (CONTROL: with the proof it keeps tier 1)', async () => {
  await d.json('/memory', 'POST', { filename: 'own.md', content: 'mine', trust_tier: T1 });
  await d.json('/state/own', 'POST', { value: 'mine', trust_tier: T1 });
  assert.equal((await d.json('/memory', 'POST', { filename: 'own.md', content: 'mine, edited' })).json.trust_tier, T1, 'CONTROL: proved');
  assert.deepEqual((await d.json('/state/own', 'POST', { value: 'mine, edited' })).json, { saved: 'own', trust_tier: null, trust_tier_kept: true });
  assert.equal(await stateTier('own'), T1, 'CONTROL: proved');
  await keyless(async () => {
    const r = await d.bare.json('/memory', 'POST', { filename: 'own.md', content: 'someone else' });
    assert.equal(r.json.trust_tier, T3, r.text);
    assert.equal((await brain.getMemory('own.md')).content, 'someone else', 'the new content is stored');
    assert.deepEqual((await d.bare.json('/state/own', 'POST', { value: 'someone else' })).json, { saved: 'own', trust_tier: T3 });
    assert.equal(await stateTier('own'), T3);
    // already at the default: stays. Below it: never raised.
    assert.equal((await d.bare.json('/memory', 'POST', { filename: 'own.md', content: 'again' })).json.trust_tier, T3);
    await d.bare.json('/memory', 'POST', { filename: 'raw.md', content: 'x', trust_tier: T4 });
    await d.bare.json('/state/raw', 'POST', { value: 'x', trust_tier: T4 });
    assert.equal((await d.bare.json('/memory', 'POST', { filename: 'raw.md', content: 'y' })).json.trust_tier, T4);
    assert.equal((await d.bare.json('/state/raw', 'POST', { value: 'y' })).json.trust_tier_kept, true);
    assert.equal(await stateTier('raw'), T4);
    assert.equal((await brain.getMemory('raw.md')).content, 'y');
  });
});

test('a face whose default is tier 1: a bare overwrite lowers nothing and raises nothing, without the key', async () => {
  await d.json('/memory', 'POST', { filename: 'face3.md', content: 'x', trust_tier: T1 });
  await d.json('/memory', 'POST', { filename: 'face4.md', content: 'x', trust_tier: T3 });
  await d.json('/state/face3', 'POST', { value: 'x', trust_tier: T3 });
  config.configure({ defaultWriteTier: T1 });
  try {
    await keyless(async () => {
      assert.equal((await d.bare.json('/memory', 'POST', { filename: 'face3.md', content: 'y' })).json.trust_tier, T1);
      assert.equal((await d.bare.json('/memory', 'POST', { filename: 'face4.md', content: 'y' })).json.trust_tier, T3);
      await d.bare.json('/state/face3', 'POST', { value: 'y' });
      assert.equal(await stateTier('face3'), T3);
    });
  } finally { config.configure({ defaultWriteTier: T3 }); }
});
