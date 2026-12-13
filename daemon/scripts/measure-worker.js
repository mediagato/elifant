'use strict';
// What an embed costs the daemon's own thread, with the real model (elifant#48). Run on a spare machine:
//   npm run fetch-model && node scripts/measure-worker.js
// "thread" is the control (the engine in the main thread); "process" is the daemon's way, a child process. For each: the
// worst gap of a 20 ms ticker while one text of about N tokens embeds, the time it took, and the peak memory of this process
// and of the child. The process run then ends and restarts the child five times, so a restart that fails shows.
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SIZES = [126, 575, 1294, 2048];
const TICK_MS = 20;

async function child(mode, runtime) {
  const embed = require('../src/embed');
  embed._testHooks.inThread = mode === 'thread';
  if (runtime) embed._testHooks.ortModule = runtime;
  const rssMb = () => Math.round(process.memoryUsage().rss / 1048576);
  async function timed(fn) {
    let last = Date.now(), worst = 0;
    const tick = setInterval(() => { const t = Date.now(); worst = Math.max(worst, t - last); last = t; }, TICK_MS);
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    await fn();
    const ms = Date.now() - t0;
    await new Promise((r) => setTimeout(r, 100));
    clearInterval(tick);
    return { ms, worst };
  }
  const idle = await timed(() => new Promise((r) => setTimeout(r, 1000)));
  console.log(`${mode}: idle control, worst gap ${idle.worst} ms`);
  const st = await embed.selfTest();
  if (!st.ok) throw new Error(st.error);
  for (const n of SIZES) {
    const text = 'the '.repeat(n - 6);
    const { ms, worst } = await timed(() => embed.embedText(text));
    console.log(`${mode}: ${embed.measure(text).embedded_tokens} tokens, ${ms} ms, worst gap ${worst} ms`);
  }
  const childMb = () => Math.round(embed._childPeakKb() / 1024);
  if (mode === 'process') {
    console.log(`${mode}: child peak RSS ${childMb()} MB`);
    for (let i = 1; i <= 5; i++) {
      embed._reset();
      await new Promise((r) => setTimeout(r, 1000));
      const ended = rssMb();
      await embed.embedText('the kiln fires at cone six');
      console.log(`${mode}: reload ${i}, daemon ${ended} MB with no child, ${rssMb()} MB with one; child ${childMb()} MB`);
    }
  }
  console.log(`${mode}: this process peak RSS ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`);
  embed.disable('measured');
}

async function main() {
  if (process.argv[2] === '--child') return child(process.argv[3], process.argv[4]);
  const runtime = process.argv[2] ? path.resolve(process.argv[2]) : '';   // a stand-in runtime, to check this script itself
  for (const mode of ['thread', 'process']) {
    const r = spawnSync(process.execPath, [__filename, '--child', mode, runtime], { stdio: 'inherit', timeout: 600000 });
    if (r.status !== 0) { console.error(`measure-worker: the ${mode} run ended with status ${r.status} ${r.signal || ''}`); process.exitCode = 1; }
  }
}

main().catch((e) => { console.error(`measure-worker: ${e.message}`); process.exit(1); });
