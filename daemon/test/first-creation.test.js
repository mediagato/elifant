/**
 * A first start that is interrupted (elifant#63): creating a brain takes 20 to 40 s, and a keyholder who pressed Ctrl+C in it used to leave a
 * half-made folder with no owner stamp, which the next start refused (--adopt-brain). The stamp is now written FIRST, marked `creating`, and the final
 * stamp replaces it once the brain is open; a start that finds `creating` begins the folder again.
 *
 * Run with: node --test test/first-creation.test.js   (from daemon/)
 */
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tmp, freePort, sleep, boot, health, waitServe, waitExit, tail } = require('./_helpers');
const { decide, writeStamp, readStamp, stampPath } = require('../src/stamp');

const kids = [];
const dirs = [];
const dir = (p) => { const d = tmp(p); dirs.push(d); return d; };
after(async () => {
  for (const k of kids) k.kill();
  for (const k of kids) await waitExit(k);
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const FAMILY = 'elifantd';
const decideOn = (d) => decide({ dataDir: d, brainDir: path.join(d, 'brain'), family: FAMILY, kernel: '99.0.0', adopt: false });
const withBrain = (d) => { fs.mkdirSync(path.join(d, 'brain'), { recursive: true }); fs.writeFileSync(path.join(d, 'brain', 'PG_VERSION'), '16'); };

test('decide: a brain whose stamp says creating, of this family, is begun again; without that mark, or of another family, it is refused as before', () => {
  const half = dir('first-creation-');
  withBrain(half);
  writeStamp(half, { family: FAMILY, creating: true, kernel: '1.0.0' });
  const d = decideOn(half);
  assert.equal(d.action, 'open');
  assert.equal(d.kind, 'recreate');

  const noStamp = dir('first-creation-');
  withBrain(noStamp);
  assert.equal(decideOn(noStamp).action, 'refuse', 'CONTROL: a brain with no stamp at all is still refused');

  const other = dir('first-creation-');
  withBrain(other);
  writeStamp(other, { family: 'someone-elses', creating: true, kernel: '1.0.0' });
  assert.equal(decideOn(other).action, 'refuse', 'CONTROL: another family\'s creating stamp is not ours to remove');

  const owned = dir('first-creation-');
  withBrain(owned);
  writeStamp(owned, { family: FAMILY, kernel: '1.0.0' });
  assert.equal(decideOn(owned).kind, 'owned', 'CONTROL: a finished stamp is an owned brain, never recreated');

  const falsy = dir('first-creation-');
  withBrain(falsy);
  writeStamp(falsy, { family: FAMILY, creating: 'yes', kernel: '1.0.0' });
  assert.equal(decideOn(falsy).kind, 'owned', 'CONTROL: only creating === true counts');
});

// Start a daemon, wait until the brain folder has started to fill and nothing serves yet, then signal it.
async function interruptedFirstStart(signal) {
  const d = dir('first-creation-');
  const port = await freePort();
  const child = boot(kids, d, port, ['--no-nose']);
  const brain = path.join(d, 'brain');
  const end = Date.now() + 120000;
  while (Date.now() < end && !child._exited) {
    let n = 0; try { n = fs.readdirSync(brain).length; } catch { /* not yet */ }
    if (n > 0) break;
    await sleep(100);
  }
  assert.ok(!child._exited, 'the first start ended by itself before it could be interrupted' + tail(child));
  assert.equal(await health(port), null, 'it is not serving yet: the interruption is in the middle of creating');
  child.kill(signal);
  assert.ok(await waitExit(child), 'the interrupted start ended');
  return { d, brain };
}

for (const signal of ['SIGINT', 'SIGKILL']) {
  test(`a first start interrupted by ${signal} while it creates its brain: the next start serves, on a fresh brain`, async () => {
    const { d, brain } = await interruptedFirstStart(signal);
    const left = readStamp(d);
    assert.ok(left.stamp && left.stamp.creating === true, 'the interrupted start left a stamp that says creating: ' + JSON.stringify(left));
    const port = await freePort();
    const second = boot(kids, d, port, ['--no-nose']);
    const h = await waitServe(second, port);
    assert.ok(h, 'the second start serves instead of refusing for want of a stamp' + tail(second));
    const final = readStamp(d).stamp;
    assert.equal(final.creating, undefined, 'and the final stamp has no creating mark');
    assert.equal(final.family, FAMILY);
    assert.ok(fs.existsSync(path.join(brain, 'PG_VERSION')), 'with a whole brain');
    second.kill();
    await waitExit(second);
    // and it restarts as an owned brain, with what was saved kept (the recreate is for a half-made brain only)
    const port2 = await freePort();
    const third = boot(kids, d, port2, ['--no-nose']);
    assert.ok(await waitServe(third, port2), 'a third start serves too' + tail(third));
    third.kill();
    await waitExit(third);
  });
}

test('a finished brain is never recreated: what a keyholder saved survives a restart', async () => {
  const d = dir('first-creation-');
  const port = await freePort();
  const a = boot(kids, d, port, ['--no-nose']);
  assert.ok(await waitServe(a, port), 'first start' + tail(a));
  const saved = await new Promise((resolve) => {
    const body = JSON.stringify({ filename: 'kept.md', content: 'saved before the restart', trust_tier: 'tier-3-observed-external' });
    const r = require('node:http').request({ host: '127.0.0.1', port, path: '/memory', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.end(body);
  });
  assert.equal(saved, 200);
  a.kill();
  await waitExit(a);
  const port2 = await freePort();
  const b = boot(kids, d, port2, ['--no-nose']);
  assert.ok(await waitServe(b, port2), 'restart' + tail(b));
  const got = await new Promise((resolve) => {
    require('node:http').get({ host: '127.0.0.1', port: port2, path: '/memory/kept.md' }, (res) => { let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => resolve({ status: res.statusCode, text: t })); });
  });
  assert.equal(got.status, 200, 'the saved memory is still there: ' + got.text);
  assert.match(got.text, /saved before the restart/);
  assert.ok(!fs.existsSync(stampPath(d)) || readStamp(d).stamp.creating === undefined);
  b.kill();
  await waitExit(b);
});
