/**
 * elifantic/elifant#52: creating a database is the slow open, and it is a first start. The daemon says it is creating one,
 * keeps saying so while it is at it, and says nothing of the kind for a brain that exists.
 *
 * Run with: node --test test/first-open.test.js   (from daemon/)
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const brain = require('@mediagato/elifant');
const { initTelling } = require('../src/open');
const { tmp, sleep } = require('./_helpers');

const open = async (dir, ...rest) => {
  const said = [];
  await initTelling(dir, path.join(dir, 'brain'), ...rest, (line) => said.push(line));
  return said;
};

test('a new brain is announced and reported done (control: opening it again says nothing)', async () => {
  const dir = tmp('elifantd-first-');
  try {
    const first = await open(dir, 60000);
    await brain.close();
    assert.match(first[0], /creating a new brain/);
    assert.match(first[first.length - 1], /new brain created in \d+ s/);
    assert.deepEqual(await open(dir, 1), [], 'CONTROL');
    await brain.close();
    fs.renameSync(path.join(dir, 'brain'), path.join(dir, 'brain.old'));
    assert.deepEqual(await open(dir, 1), [], 'a brain init moves back is not a new one');
    await brain.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('while a slow creation runs it says it is still at it, and stops when it ends or fails', async () => {
  const dir = tmp('elifantd-first-');
  const real = brain.init;
  try {
    for (const fails of [false, true]) {
      brain.init = async () => { await sleep(200); if (fails) throw new Error('disk full'); };
      const said = [];
      const run = initTelling(dir, path.join(dir, 'brain'), 40, (line) => said.push(line));
      if (fails) await assert.rejects(run, /disk full/); else await run;
      assert.ok(said.filter((l) => /still creating the brain \(\d+ s\)/.test(l)).length >= 2, said.join(' | '));
      assert.equal(said.some((l) => /created in/.test(l)), !fails);
      const n = said.length;
      await sleep(150);
      assert.equal(said.length, n, 'the ticker stopped');
    }
  } finally { brain.init = real; fs.rmSync(dir, { recursive: true, force: true }); }
});
