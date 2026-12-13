/**
 * openBrainResilient and a failed open that is not corruption (elifant#64). The kernel's init is replaced by a stand-in that throws what each case
 * needs, so every outcome (moved aside or not, pruned or not) is read from the folder, not from a log line. Each refusal has its control beside it.
 *
 * Run with: node --test test/open-faults.test.js   (from daemon/)
 */
'use strict';
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('@mediagato/elifant');
const { openBrainResilient } = require('../src/open');

const realInit = brain.init;
afterEach(() => { brain.init = realInit; });

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'open-faults-'));
const brokenOf = (d) => fs.readdirSync(d).filter((n) => n.startsWith('brain.broken-')).sort();
function realBrain(dir) {            // a folder that looks like a brain with data in it
  const b = path.join(dir, 'brain');
  fs.mkdirSync(b, { recursive: true });
  fs.writeFileSync(path.join(b, 'PG_VERSION'), '16');
  fs.writeFileSync(path.join(b, 'the-real-data'), 'a keyholder saved this');
  return b;
}
function olderQuarantines(dir) {
  const names = ['brain.broken-2026-01-01T00-00-00-000Z', 'brain.broken-2026-01-02T00-00-00-000Z'];
  for (const n of names) { fs.mkdirSync(path.join(dir, n)); fs.writeFileSync(path.join(dir, n, 'old'), n); }
  return names;
}
// init: throws `err` for its first `failing` calls (or always), then makes a brain.
function stubInit(err, failing = Infinity) {
  const s = { calls: 0 };
  brain.init = async (dataDir) => {
    s.calls += 1;
    if (s.calls <= failing) throw err;
    fs.mkdirSync(path.join(dataDir, 'brain'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'brain', 'PG_VERSION'), '16');
  };
  return s;
}
const machine = (code, message) => Object.assign(new Error(message || code), code ? { code } : {});

test('a failure of the machine is not corruption: the brain stays where it is, the error is thrown, nothing is moved or pruned', async () => {
  for (const err of [machine('ENOSPC'), machine('MODULE_NOT_FOUND', "Cannot find module '@electric-sql/pglite'"), machine('EMFILE'), machine(null, 'out of memory')]) {
    const dir = mk();
    const b = realBrain(dir);
    const old = olderQuarantines(dir);
    const s = stubInit(err);
    await assert.rejects(() => openBrainResilient(dir, b), (e) => e === err, 'the original error is what is thrown');
    assert.equal(s.calls, 1, 'init was asked once, not again on a fresh folder');
    assert.equal(fs.readFileSync(path.join(b, 'the-real-data'), 'utf8'), 'a keyholder saved this', `${err.code || err.message}: the brain is where it was`);
    assert.deepEqual(brokenOf(dir), old, 'no new quarantine and no old one pruned');
  }
});

test('CONTROL: an error that says the data is bad (a page header) still quarantines the brain and starts a fresh one', async () => {
  const dir = mk();
  const b = realBrain(dir);
  const s = stubInit(new Error('invalid page header in block 0 of relation base/1/1259'), 1);
  const r = await openBrainResilient(dir, b);
  assert.equal(r.recovered, true);
  assert.equal(s.calls, 2);
  assert.equal(brokenOf(dir).length, 1);
  assert.equal(fs.readFileSync(path.join(r.quarantine, 'the-real-data'), 'utf8'), 'a keyholder saved this', 'the real data is in the quarantine');
});

test('an empty brain folder is never quarantined: it is tried again in place, and no real quarantine is pushed out', async () => {
  const dir = mk();
  fs.mkdirSync(path.join(dir, 'brain'));
  const old = olderQuarantines(dir);
  const s = stubInit(new Error('could not create the cluster'), 1);
  const r = await openBrainResilient(dir, path.join(dir, 'brain'));
  assert.equal(r.recovered, false);
  assert.equal(s.calls, 2, 'a second try in the same folder');
  assert.deepEqual(brokenOf(dir), old, 'nothing quarantined and nothing pruned');
  assert.ok(fs.existsSync(path.join(dir, 'brain', 'PG_VERSION')), 'and the folder is a brain now');
});

test('CONTROL: a folder with something in it, failing the same way, IS quarantined', async () => {
  const dir = mk();
  const b = path.join(dir, 'brain');
  fs.mkdirSync(b);
  fs.writeFileSync(path.join(b, 'leftover'), 'x');
  stubInit(new Error('could not create the cluster'), 1);
  const r = await openBrainResilient(dir, b);
  assert.equal(r.recovered, true);
  assert.equal(brokenOf(dir).length, 1);
});

test('old quarantines are pruned only after a fresh brain opened: a fresh open that fails too leaves every quarantine, the real brain\'s among them', async () => {
  const dir = mk();
  const b = realBrain(dir);
  const old = olderQuarantines(dir);
  stubInit(new Error('invalid page header in block 0'));            // every call fails, the fresh open included
  await assert.rejects(() => openBrainResilient(dir, b), /invalid page header/);
  const now = brokenOf(dir);
  assert.equal(now.length, 3, 'the two old ones and the real brain just moved aside: ' + now.join(', '));
  for (const n of old) assert.ok(now.includes(n), n + ' was not pruned');
  const mine = now.find((n) => !old.includes(n));
  assert.equal(fs.readFileSync(path.join(dir, mine, 'the-real-data'), 'utf8'), 'a keyholder saved this');
});

test('CONTROL: when the fresh brain does open, the quarantines are pruned to the newest two', async () => {
  const dir = mk();
  const b = realBrain(dir);
  const old = olderQuarantines(dir);
  stubInit(new Error('invalid page header in block 0'), 1);
  const r = await openBrainResilient(dir, b);
  const now = brokenOf(dir);
  assert.equal(now.length, 2, now.join(', '));
  assert.ok(now.includes(path.basename(r.quarantine)), 'the newest is kept');
  assert.ok(!now.includes(old[0]), 'the oldest went');
});
