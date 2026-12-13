/**
 * The embedder runs in one child process (elifant#48): the daemon's thread keeps turning while it embeds, disable() kills the
 * child, a child that ends is named and replaced after a back-off (three times an hour), no child outlives its daemon, and the
 * queue has a depth cap. The runtime is test/_slow-ort.js, which holds its thread as the real one does. The last test uses the
 * real model and is SKIPPED without it, never passed; fuller timings come from scripts/measure-worker.js on a spare machine.
 *
 * Run with: node --test test/embed-worker.test.js   (from daemon/)
 */
'use strict';
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { startDaemon } = require('./_inproc');

const embed = require('../src/embed');
const ORT = require.resolve('./_slow-ort');
const { BUSY_MS } = require('./_slow-ort');

const REAL_MODEL = embed.modelPath();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-worker-'));
const MODEL = path.join(dir, 'model.onnx');
fs.writeFileSync(MODEL, 'stand-in');
process.env.ELIFANT_MODEL_PATH = MODEL;

beforeEach(() => { embed._reset(); Object.assign(embed._testHooks, { ortModule: ORT, inThread: false, backoffMs: null, windowMs: null }); });
after(() => { embed._reset(); embed._testHooks.ortModule = null; fs.rmSync(dir, { recursive: true, force: true }); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const closed = (child) => new Promise((r) => child.once('close', r));
async function goneWithin(pid, ms) {
  const end = Date.now() + ms;
  while (alive(pid) && Date.now() < end) await sleep(50);
  return !alive(pid);
}

async function worstGap(work) {
  let last = Date.now(), worst = 0;
  const tick = setInterval(() => { const t = Date.now(); worst = Math.max(worst, t - last); last = t; }, 20);
  try {
    await new Promise((r) => setTimeout(r, 40));
    await work();
    await new Promise((r) => setTimeout(r, 40));
  } finally { clearInterval(tick); }
  return worst;
}

test('the daemon thread keeps turning while an embed runs (CONTROL: the same engine in this thread stalls it)', async () => {
  await embed.embedText('wake it');
  let vec;
  const off = await worstGap(async () => { vec = await embed.embedText('a note'); });
  assert.equal(vec.length, 768);
  assert.ok(off < 200, `worst gap ${off} ms with the child process`);
  embed._reset();
  embed._testHooks.inThread = true;
  await embed.embedText('wake it');
  const on = await worstGap(() => embed.embedText('a note'));
  assert.ok(on >= BUSY_MS - 50, `worst gap ${on} ms in this thread: the ticker can see a stall`);
});

test('disable() kills the child mid-embed; the embed in hand and the queued one are refused with the reason', async () => {
  await embed.embedText('wake it');
  const child = embed._child();
  assert.ok(alive(child.pid) && child.pid !== process.pid, 'there is a child process');
  const gone = closed(child);
  const first = embed.embedText('one').catch((e) => e.message);
  const second = embed.embedText('two').catch((e) => e.message);
  await sleep(100);
  const t0 = Date.now();
  embed.disable('switched off in a test');
  assert.equal(await first, 'switched off in a test');
  assert.ok(Date.now() - t0 < BUSY_MS - 200, 'it did not wait for the inference');
  assert.equal(await second, 'switched off in a test');
  await gone;
  assert.equal(alive(child.pid), false);
  assert.equal(embed._child(), null);
  assert.equal(embed.mayRestart(), false);
});

test('two children in one daemon, one after the other, both load and embed', async () => {
  assert.equal((await embed.embedText('first')).length, 768);
  const one = embed._child();
  const gone = closed(one);
  embed._reset();
  await gone;
  assert.equal((await embed.embedText('second')).length, 768);
  assert.notEqual(embed._child().pid, one.pid);
});

test('a child that ends is a named failure; after the back-off the next embed starts another (CONTROL: before it, refused)', async () => {
  embed._testHooks.backoffMs = [300, 300, 300];
  await embed.embedText('wake it');
  await assert.rejects(() => embed.embedText('word '.repeat(600)), /embedder process ended \(exit 7\).*first embed after 0\.3 s .*restart 1 of 3/s);
  assert.match(embed.status().error, /exit 7/);
  assert.equal(embed.mayRestart(), true);
  await assert.rejects(() => embed.embedText('too soon'), /exit 7/);
  await sleep(350);
  assert.equal((await embed.embedText('later')).length, 768);
  assert.equal(embed.status().ok, true);
});

test('past three restarts in an hour it stays off and says so (CONTROL: with an empty window it goes on)', async () => {
  embed._testHooks.backoffMs = [0, 0, 0];
  const crash = () => embed.embedText('word '.repeat(600)).then(() => '', (e) => e.message);
  for (let i = 1; i <= 3; i++) assert.match(await crash(), new RegExp(`restart ${i} of 3`));
  assert.match(await crash(), /stays off until the daemon is restarted/);
  assert.equal(embed.mayRestart(), false);
  await assert.rejects(() => embed.embedText('a short one'), /stays off/);
  assert.equal((await embed.selfTest()).ok, true, 'selfTest is a caller asking again, as it was');
  embed._reset();
  embed._testHooks.windowMs = 0;
  for (let i = 0; i < 5; i++) assert.match(await crash(), /restart 1 of 3/);
});

test('kill -9 of the child during an embed: /health answers, the embed is a 503 that names the signal, and the next one succeeds', async () => {
  embed._testHooks.backoffMs = [0, 0, 0];
  const d = await startDaemon();
  try {
    assert.equal((await embed.selfTest()).ok, true);
    const pid = embed._child().pid;
    const asked = d.json('/embed', 'POST', { text: 'in hand' });
    await sleep(150);
    process.kill(pid, 'SIGKILL');
    const r = await asked;
    assert.equal(r.status, 503, r.text);
    assert.match(r.json.error, /embedder process ended \(signal SIGKILL\)/);
    const h = await d.request('/health');
    assert.equal(h.status, 200);
    assert.match(h.json.embedder.error, /signal SIGKILL/);
    const again = await d.json('/embed', 'POST', { text: 'after' });
    assert.equal(again.status, 200, again.text);
    assert.notEqual(embed._child().pid, pid);
  } finally { embed._reset(); await d.close(); }
});

test('a memory saved after the child ended is embedded: the save starts the next child', async () => {
  embed._testHooks.backoffMs = [0, 0, 0];
  const brain = require('@mediagato/elifant');
  const d = await startDaemon();
  try {
    await brain.migrateEmbedDim(embed.EMBED_DIM, { model: embed.EMBED_MODEL_ID, version: embed.EMBED_VERSION, snapshot: false });
    await embed.embedText('wake it');
    const gone = closed(embed._child());
    process.kill(embed._child().pid, 'SIGKILL');
    await gone;
    await sleep(50);
    assert.equal(embed.mayRestart(), true);
    await brain.setMemory('missed.md', 'saved while there was no child', 't');
    await brain.setMemory('after.md', 'the kiln fires at cone six', 't');
    const waiting = async () => (await brain.getMemoriesNeedingEmbedding(10)).map((m) => m.filename).sort();
    assert.deepEqual(await waiting(), ['after.md', 'missed.md'], 'CONTROL: neither has a vector');
    await require('../src/backfill').embedOnSave('after.md', 'the kiln fires at cone six');
    assert.equal(embed.status().ok, true);
    const end = Date.now() + 15000;
    while ((await waiting()).length && Date.now() < end) await sleep(100);
    assert.deepEqual(await waiting(), [], 'the saved one, and the backfill took the missed one');
    await sleep(500);                       // the backfill's last look at the queue, before the brain closes
  } finally { embed._reset(); await d.close(); }
});

test('no orphan: a child goes when its daemon is killed, idle or mid-embed (CONTROL: it was alive before)', async () => {
  for (const busy of [false, true]) {
    const script = `
      const embed = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'embed'))});
      embed._testHooks.ortModule = ${JSON.stringify(ORT)};
      embed.embedText('once').then(() => {
        console.log(embed._child().pid);
        if (${busy}) embed.embedText('in hand').catch(() => {});
        setInterval(() => {}, 1000);
      });`;
    const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env } });
    try {
      const pid = Number(await new Promise((r) => parent.stdout.once('data', r)));
      assert.ok(pid > 0 && alive(pid), 'the child is there');
      await sleep(100);
      parent.kill('SIGKILL');
      assert.ok(await goneWithin(pid, 5000), `child ${pid} outlived its parent (${busy ? 'mid-embed' : 'idle'})`);
    } finally { parent.kill('SIGKILL'); }
  }
});

test('a runtime that will not load in the child reads as it did before, is not retried, and does not ask for a restart', async () => {
  embed._testHooks.ortModule = path.join(dir, 'no-such-runtime');
  await assert.rejects(() => embed.embedText('x'), /native runtime \(onnxruntime-node\) is not installed or will not load.*Loader said: .*no-such-runtime/s);
  assert.equal(embed.status().ok, false);
  assert.equal(embed.mayRestart(), false);
  assert.doesNotMatch(embed.status().error, /restart/i);
});

test('a child that ends while loading is a death, with what it wrote to stderr', async () => {
  const bad = path.join(dir, 'dies-on-load.js');
  fs.writeFileSync(bad, "require('node:fs').writeSync(2, 'the addon aborted\\n'); process.exit(9);\n");
  embed._testHooks.ortModule = bad;
  await assert.rejects(() => embed.embedText('x'), /embedder process ended \(exit 9\); it said: the addon aborted\. .*restart 1 of 3/s);
  assert.equal(embed.mayRestart(), true);
});

test('it runs from a folder with a space in its path', () => {
  const spaced = path.join(dir, 'a folder with spaces', 'embed');
  fs.cpSync(path.join(__dirname, '..', 'src', 'embed'), spaced, { recursive: true, filter: (f) => !f.endsWith('.onnx') });
  fs.copyFileSync(ORT, path.join(spaced, '..', 'slow ort.js'));
  const script = `
    const embed = require(${JSON.stringify(spaced)});
    embed._testHooks.ortModule = ${JSON.stringify(path.join(spaced, '..', 'slow ort.js'))};
    embed.embedText('once').then((v) => console.log(v.length, embed._child().spawnargs[1]));`;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env }, timeout: 20000 });
  assert.equal(r.status, 0, r.stderr || String(r.error));
  assert.equal(r.stdout.trim(), `768 ${path.join(spaced, 'worker.js')}`);
});

test('past the depth cap a caller is refused as busy, and the queue drains', async () => {
  embed._testHooks.inThread = true;
  const held = Array.from({ length: embed.QUEUE_MAX }, () => embed.embedText('queued'));
  await assert.rejects(() => embed.embedText('one too many'), (e) => e.code === 'EMBEDDER_BUSY');
  embed.disable('enough');
  await Promise.allSettled(held);
  assert.equal(embed.waiting(), 0);
});

test('an idle child does not keep the process alive', () => {
  const script = `
    const embed = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'embed'))});
    embed._testHooks.ortModule = ${JSON.stringify(ORT)};
    embed.embedText('once').then((v) => console.log(v.length));`;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env }, timeout: 20000 });
  assert.equal(r.status, 0, r.stderr || String(r.error));
  assert.equal(r.stdout.trim(), '768');
});

test('the real model: the daemon thread keeps turning during a 2,048-token embed, and a second child loads after the first ended',
  { skip: fs.existsSync(REAL_MODEL) ? false : 'the embedder model is not fetched (npm run fetch-model)' }, async () => {
    process.env.ELIFANT_MODEL_PATH = REAL_MODEL;
    embed._testHooks.ortModule = null;
    try {
      await embed.embedText('wake it');
      const long = 'the '.repeat(3000);
      const gap = await worstGap(() => embed.embedText(long));
      console.log(`# worst gap ${gap} ms`);
      assert.ok(gap < 200, `worst gap ${gap} ms`);
      const gone = closed(embed._child());
      embed._reset();
      await gone;
      assert.equal((await embed.embedText('again')).length, 768, 'the native runtime loads in a second child');
    } finally { process.env.ELIFANT_MODEL_PATH = MODEL; }
  });

test('a failed reconcile or check also switches off an embedder that would start again (CONTROL: one that cannot is left as it said)', async () => {
  const { reconcileNose, recheckNose } = require('../src/nose');
  for (const restarts of [true, false]) {
    const fake = { off: [], status: () => ({ ok: false, error: 'the embedder process ended' }), mayRestart: () => restarts, disable: (r) => fake.off.push(r) };
    const done = await reconcileNose(dir, { embed: fake, log: () => {} });
    assert.equal(done.action, 'skipped');
    assert.equal(fake.off.length, restarts ? 1 : 0);
    const checked = await recheckNose({ embed: fake, log: () => {}, brain: { getEmbedMeta: async () => ({ dim: 384, model: 'other', version: '1' }) } });
    assert.equal(checked.action, restarts ? 'disabled' : 'skipped');
  }
});
