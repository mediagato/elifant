/**
 * The embed watchdog (elifantic/elifant#58, item 1): a child that holds one embed past the limit is killed, the embed is refused with
 * a named reason, and it counts as a death under the restart rules (back-off, three an hour). The limit is a config value, default
 * 300 s. The runtime is test/_hang-ort.js: a short text takes 600 ms and answers, a long one never returns.
 *
 * Run with: node --test test/embed-watchdog.test.js   (from daemon/)
 */
'use strict';
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const embed = require('../src/embed');
const config = require('../src/config');
const ORT = require.resolve('./_hang-ort');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-watchdog-'));
const MODEL = path.join(dir, 'model.onnx');
fs.writeFileSync(MODEL, 'stand-in');
process.env.ELIFANT_MODEL_PATH = MODEL;

const LIMIT_MS = 1500;
beforeEach(() => { embed._reset(); Object.assign(embed._testHooks, { ortModule: ORT, inThread: false, backoffMs: null, windowMs: null, embedTimeoutMs: LIMIT_MS }); });
after(() => { embed._reset(); embed._testHooks.ortModule = null; embed._testHooks.embedTimeoutMs = null; fs.rmSync(dir, { recursive: true, force: true }); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const HANG = 'word '.repeat(600);

test('a normal slow embed under the limit finishes (CONTROL), and one that never answers is killed at the limit, named, and counted as a death', async () => {
  embed._testHooks.backoffMs = [300, 300, 300];
  const t0 = Date.now();
  assert.equal((await embed.embedText('wake it')).length, 768, 'CONTROL: 600 ms of work under a 1.5 s limit is not touched');
  const child = embed._child();
  assert.ok(alive(child.pid));
  await sleep(LIMIT_MS + 400);          // an answered embed leaves no clock behind: the idle child is not killed at the limit
  assert.equal((await embed.embedText('again')).length, 768, 'CONTROL: the same child answers after the limit has passed');
  assert.equal(embed._child().pid, child.pid);
  const t1 = Date.now();
  await assert.rejects(() => embed.embedText(HANG), /did not answer an embed in 1\.5 s, so it was killed.*first embed after 0\.3 s .*restart 1 of 3/s);
  const took = Date.now() - t1;
  assert.ok(took >= LIMIT_MS - 100 && took < LIMIT_MS + 3000, `refused at the limit, not before and not long after: ${took} ms`);
  for (let i = 0; i < 40 && alive(child.pid); i++) await sleep(50);          // the kill is sent when it is refused; the exit follows
  assert.equal(alive(child.pid), false, 'the hung child is gone');
  assert.equal(embed.mayRestart(), true);
  assert.match(embed.status().error, /did not answer an embed/);
  await assert.rejects(() => embed.embedText('too soon'), /did not answer an embed/, 'before the back-off it stays refused');
  await sleep(350);
  assert.equal((await embed.embedText('later')).length, 768, 'after the back-off a new child embeds');
  assert.notEqual(embed._child().pid, child.pid);
  assert.equal(embed.status().ok, true);
  void t0;
});

test('a hang counts against the three restarts an hour: the fourth stays off until the daemon is restarted (CONTROL: an empty window goes on)', async () => {
  embed._testHooks.backoffMs = [0, 0, 0];
  const hang = () => embed.embedText(HANG).then(() => '', (e) => e.message);
  for (let i = 1; i <= 3; i++) assert.match(await hang(), new RegExp(`restart ${i} of 3`));
  assert.match(await hang(), /stays off until the daemon is restarted/);
  assert.equal(embed.mayRestart(), false);
  embed._reset();
  embed._testHooks.embedTimeoutMs = LIMIT_MS;
  embed._testHooks.windowMs = 0;
  for (let i = 0; i < 2; i++) assert.match(await hang(), /restart 1 of 3/);
});

test('an embed queued behind a hung one is refused with it, and a short one after the restart is not', async () => {
  embed._testHooks.backoffMs = [0, 0, 0];
  await embed.embedText('wake it');
  const first = embed.embedText(HANG).catch((e) => e.message);
  const second = embed.embedText('queued behind it').catch((e) => e.message);
  assert.match(await first, /did not answer an embed/);
  const queued = await second;
  assert.ok(/did not answer an embed|embedder process ended/.test(queued), queued);
  assert.equal((await embed.embedText('after')).length, 768, 'CONTROL: the next one runs on a new child');
});

test('a load that takes longer than the limit is not killed: the watchdog watches embeds, not the first load', async () => {
  process.env.HANG_ORT_LOAD_MS = String(LIMIT_MS + 1000);
  try {
    const t0 = Date.now();
    assert.equal((await embed.embedText('first, slow to load')).length, 768);
    assert.ok(Date.now() - t0 >= LIMIT_MS, 'CONTROL: the load really took longer than the limit');
  } finally { delete process.env.HANG_ORT_LOAD_MS; }
});

test('the limit the daemon hands in (setEmbedTimeoutMs) is the one used, and a bad one is refused', async () => {
  embed._testHooks.embedTimeoutMs = null;
  embed._testHooks.backoffMs = [0, 0, 0];
  assert.throws(() => embed.setEmbedTimeoutMs(0), /above 0/);
  assert.throws(() => embed.setEmbedTimeoutMs(NaN), /above 0/);
  try {
    embed.setEmbedTimeoutMs(LIMIT_MS);
    await assert.rejects(() => embed.embedText(HANG), /did not answer an embed in 1\.5 s/);
  } finally { embed.setEmbedTimeoutMs(300 * 1000); }
});

test('the limit is a config value: default 300 s, set by host option, flag or environment, and a value that is no number above 0 is refused', () => {
  assert.equal(config.DEFAULT_EMBED_TIMEOUT_S, 300);
  assert.equal(config.resolveEmbedTimeoutMs([], {}), 300000, 'the default');
  assert.equal(config.resolveEmbedTimeoutMs(['--embed-timeout', '12'], {}), 12000, 'the flag');
  assert.equal(config.resolveEmbedTimeoutMs(['--embed-timeout=1.5'], {}), 1500);
  assert.equal(config.resolveEmbedTimeoutMs([], { ELIFANT_EMBED_TIMEOUT: '45' }), 45000, 'the environment');
  assert.equal(config.resolveEmbedTimeoutMs(['--embed-timeout', '12'], { ELIFANT_EMBED_TIMEOUT: '45' }), 12000, 'the flag wins over the environment');
  config.configure({ embedTimeoutSeconds: 7 });
  try {
    assert.equal(config.resolveEmbedTimeoutMs(['--embed-timeout', '12'], {}), 7000, 'the host option wins over the flag');
  } finally { config.reset(); }
  for (const bad of ['0', '-5', 'soon', '', '1e3', 'NaN']) {
    if (bad === '') continue;
    assert.throws(() => config.resolveEmbedTimeoutMs(['--embed-timeout', bad], {}), config.ConfigError, `"${bad}" must be refused`);
  }
  assert.throws(() => config.resolveEmbedTimeoutMs([], { ELIFANT_EMBED_TIMEOUT: 'soon' }), config.ConfigError);
  assert.throws(() => config.resolveEmbedTimeoutMs(['--embed-timeout'], {}), config.ConfigError, 'a flag with no value');
});
