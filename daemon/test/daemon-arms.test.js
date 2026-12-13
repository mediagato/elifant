/**
 * The real daemon arms the daily snapshot and the Keeper, and decay only when asked.
 *
 * Run with: node --test test/daemon-arms.test.js   (from daemon/)
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { tmp, freePort, sleep, boot, waitServe, waitExit, tail } = require('./_helpers');

test('the real daemon arms the snapshot and the Keeper; --decay and ELIFANT_DECAY=on say so (control: without, no decay)', async () => {
  const kids = [];
  const dir = tmp('elifantd-arm-');
  const armed = async (args, decayEnv) => {
    const port = await freePort();
    const before = process.env.ELIFANT_DECAY;
    process.env.ELIFANT_DECAY = decayEnv || '';
    const child = boot(kids, dir, port, ['--no-nose', ...args]);
    if (before === undefined) delete process.env.ELIFANT_DECAY; else process.env.ELIFANT_DECAY = before;
    try {
      assert.ok(await waitServe(child, port), 'it serves' + tail(child));
      for (let i = 0; i < 100 && !/keeper armed/.test(child._stderr); i++) await sleep(100);
      return child._stderr;
    } finally {
      child.kill();
      await waitExit(child);
    }
  };
  try {
    const plain = await armed([]);
    assert.match(plain, /daily auto-snapshot armed/);
    assert.match(plain, /keeper armed \(idle scheduler\)/);
    assert.match(await armed(['--decay']), /keeper armed \(idle scheduler, decay on\)/);
    assert.match(await armed([], 'on'), /keeper armed \(idle scheduler, decay on\)/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
