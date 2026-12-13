/**
 * elifant#70 d: the embedder belongs to the daemon that is running. A host that stops one gets the engine's memory back, and
 * the next daemon in the same process starts the embedder from the beginning. The runtime is test/_hang-ort.js.
 *
 * Run with: node --test test/embed-restart.test.js   (from daemon/)
 */
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmp } = require('./_helpers');

const dir = tmp('embed-restart-');
fs.writeFileSync(path.join(dir, 'model.onnx'), 'stand-in');
process.env.ELIFANT_MODEL_PATH = path.join(dir, 'model.onnx');

const { createDaemon } = require('../src');
const embed = require('../src/embed');
embed._testHooks.ortModule = require.resolve('./_hang-ort');
after(() => { embed._reset(); embed._testHooks.ortModule = null; fs.rmSync(dir, { recursive: true, force: true }); });

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid) { for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !alive(pid); }
const run = async (options, during) => {
  const d = createDaemon({ dataDir: path.join(dir, 'data'), port: 0, ...options });
  await d.start();
  try { return await during(); } finally { await d.stop(); }
};

test('stop() ends the engine\'s process', async () => {
  const pid = await run({}, async () => { assert.equal(embed.status().ok, true, JSON.stringify(embed.status())); return embed._child().pid; });
  assert.ok(await gone(pid), 'the child is still running after stop()');
});

test('a daemon started after one with the embedder off has it on again (CONTROL: the first had it off)', async () => {
  await run({ nose: false }, async () => assert.equal(embed.status().ok, false));
  await run({}, async () => assert.equal(embed.status().ok, true, JSON.stringify(embed.status())));
  await run({ nose: false }, async () => assert.match(embed.status().error, /switched off/));
});

// elifant#78
test('startOver() leaves a reason a host gave (CONTROL: it clears the daemon\'s own stop)', async () => {
  embed._reset();
  embed.shutdown();
  assert.equal(embed.status().error, 'the daemon has stopped', 'CONTROL: the stop left its reason');
  embed.startOver();
  assert.equal(embed.status().error, null, 'CONTROL: and startOver cleared it');
  embed._reset();
  embed.disable('the host switched the embedder off');
  embed.startOver();
  assert.equal(embed.status().error, 'the host switched the embedder off');
  assert.equal(embed.status().ok, false);
  await assert.rejects(embed.embedText('anything'), /the host switched the embedder off/);
  assert.equal(embed._child(), null, 'no engine was started');
  embed._reset();
});

test('a request after stop() is refused with the stop\'s reason and starts no engine', async () => {
  await run({}, async () => assert.equal(embed.status().ok, true, JSON.stringify(embed.status())));
  assert.equal(embed._child(), null, 'CONTROL: stop() ended the engine');
  await assert.rejects(embed.embedText('after the stop'), /the daemon has stopped/);
  assert.equal(embed._child(), null, 'the refused request started no engine');
  assert.equal(embed.status().error, 'the daemon has stopped');
});
