// elifant#52: where a first open spends its time. node daemon/scripts/measure-first-open.js <elifant repo> [data dir, removed after]
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repo = path.resolve(process.argv[2]);
const dir = process.argv[3] || fs.mkdtempSync(path.join(os.tmpdir(), 'i52-'));
const at = () => Number(process.hrtime.bigint() / 1000000n);
const load = (name) => require(require.resolve(name, { paths: [repo] }));

async function phases(label, data) {
  const { PGlite } = load('@electric-sql/pglite');
  const { vector } = load('@electric-sql/pglite/vector');
  const brainDir = path.join(data, 'raw');
  fs.mkdirSync(brainDir, { recursive: true });
  let last = at(); let worst = 0;
  const tick = setInterval(() => { const n = at(); worst = Math.max(worst, n - last); last = n; }, 100);
  const t0 = at();
  const cpu0 = process.cpuUsage();
  const db = new PGlite(brainDir, { extensions: { vector } });
  await db.waitReady;
  const t1 = at();
  await db.exec('CREATE EXTENSION IF NOT EXISTS vector');
  const t2 = at();
  await db.close();
  clearInterval(tick);
  const cpu = process.cpuUsage(cpu0);
  console.log(`${label}: pglite ready ${t1 - t0} ms, vector extension ${t2 - t1} ms, close ${at() - t2} ms, cpu ${Math.round((cpu.user + cpu.system) / 1000)} ms, longest loop stall ${worst} ms`);
}

async function kernel(label, data) {
  const brain = require(path.join(repo, 'src', 'index.js'));
  const t0 = at();
  await brain.init(data);
  const t1 = at();
  await brain.close();
  console.log(`${label}: brain.init ${t1 - t0} ms, close ${at() - t1} ms`);
}

(async () => {
  console.log(`node ${process.version}, ${os.cpus().length} cpus, data ${dir}`);
  await phases('pglite alone, new', dir);
  await phases('pglite alone, existing', dir);
  await kernel('kernel, new', path.join(dir, 'k'));
  await kernel('kernel, existing', path.join(dir, 'k'));
  fs.rmSync(dir, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exit(1); });
