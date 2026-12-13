/**
 * Taking over a stale lock (elifant#49): of any number of starters that find it, exactly one gets it. Before the takeover
 * token, a starter that had read the stale lock could unlink the fresh one another had just linked, and both held the brain.
 *
 * Run with: node --test test/lock-race.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');

const lock = require('../src/lock');

const DEAD = 0x7ffffffe;
const holding = (pid) => JSON.stringify({ pid, startedAt: new Date().toISOString(), exe: 'x' });
function staleDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elifantd-lock-race-'));
  const file = path.join(dir, 'elifantd.lock');
  const stale = holding(DEAD);
  fs.writeFileSync(file, stale);
  return { dir, file, stale };
}
const tokenOf = (file, stale, n) => `${file}.take.${crypto.createHash('sha1').update(stale).digest('hex').slice(0, 16)}.${n}`;

// Another starter takes the lock over right after our `nth` read of it.
for (const nth of [1, 2]) {
  test(`a lock another starter takes over after read ${nth} is left alone (control: undisturbed, the stale one is taken)`, () => {
    const control = staleDir();
    assert.ok(lock.acquireSingleton(control.dir), 'CONTROL');
    const { dir, file } = staleDir();
    const theirs = holding(process.ppid);
    const real = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = function (p, ...rest) {
      const out = real.call(this, p, ...rest);
      if (p === file && ++reads === nth) { fs.unlinkSync(file); fs.writeFileSync(file, theirs); }
      return out;
    };
    let got;
    try { got = lock.acquireSingleton(dir); } finally { fs.readFileSync = real; }
    assert.ok(reads >= nth, 'the interference happened');
    assert.equal(got, null);
    assert.equal(fs.readFileSync(file, 'utf8'), theirs, 'their lock is intact');
    assert.deepEqual(fs.readdirSync(dir), ['elifantd.lock'], 'and nothing is left beside it');
  });
}

test('a takeover token left by a dead starter is passed over and cleared (control: a live one is respected)', () => {
  const live = staleDir();
  fs.writeFileSync(tokenOf(live.file, live.stale, 0), holding(process.ppid));
  assert.equal(lock.acquireSingleton(live.dir), null, 'CONTROL: someone is taking over now');
  assert.equal(fs.readFileSync(live.file, 'utf8'), live.stale);

  const dead = staleDir();
  fs.writeFileSync(tokenOf(dead.file, dead.stale, 0), holding(DEAD));
  assert.equal(lock.acquireSingleton(dead.dir), dead.file);
  assert.equal(JSON.parse(fs.readFileSync(dead.file, 'utf8')).pid, process.pid);
  assert.deepEqual(fs.readdirSync(dead.dir), ['elifantd.lock']);
});

test('four starters aligned to the millisecond on a stale lock: exactly one wins, every time', async () => {
  const kids = [];
  const next = (k) => new Promise((resolve, reject) => {
    const gone = (code) => reject(new Error(`a starter ended (${code})`));
    k.once('exit', gone);
    k.once('message', (m) => { k.off('exit', gone); resolve(m); });
  });
  try {
    for (let i = 0; i < 4; i++) kids.push(fork(path.join(__dirname, '_lock-starter.js'), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }));
    await Promise.all(kids.map(next));
    const winners = [];
    for (let trial = 0; trial < 60; trial++) {
      const { dir } = staleDir();
      const answers = kids.map(next);
      const at = Date.now() + 20;
      for (const k of kids) k.send({ dir, at });
      const got = (await Promise.all(answers)).map((m) => m.got);
      assert.ok(got.every((g) => typeof g === 'boolean'), JSON.stringify(got));
      winners.push(got.filter(Boolean).length);
      assert.deepEqual(fs.readdirSync(dir), ['elifantd.lock'], `trial ${trial}`);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.deepEqual(winners.filter((n) => n !== 1), [], `winners per trial: ${winners.join(' ')}`);
  } finally { for (const k of kids) k.kill(); }
});
