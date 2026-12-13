#!/usr/bin/env node
'use strict';
// What does the kernel's pre-action snapshot add to a real Nose reconcile on a brain of a few thousand memories?
//
// K4 makes `migrateEmbedDim` take a snapshot before it drops the vector column (default on, `snapshot: false` skips), and the
// daemon's reconcile (src/nose.js) ALSO copies the whole brain folder first. Both stay (the copy survives a corrupt open, the
// snapshot is restorable through the kernel). This puts a number on the extra snapshot:
//
//   node scripts/measure-k4-snapshot.js [memories=3000] [bytesPerMemory=600]
//
// It builds ONE brain of N memories that each hold a 384-dim vector (what a stock brain holds), closes it, copies the folder
// twice, and on each copy times the same `migrateEmbedDim(768, ...)`: once with the kernel's default and once with
// `snapshot: false`. It also times the folder copy the daemon makes (fs.cpSync), so the three costs are side by side.
//
// Needs a kernel with K4 (so `snapshot: false` means something); on a kernel without it the two runs are the same and the
// script says so. Heavy (builds thousands of rows): run it on a spare machine, not a laptop.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('@mediagato/elifant');
const N = Number(process.argv[2] || 3000);
const BYTES = Number(process.argv[3] || 600);

const ms = (t0) => Math.round(Number(process.hrtime.bigint() - t0) / 1e6);
const dirSize = (d) => { let n = 0; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); n += e.isDirectory() ? dirSize(p) : fs.statSync(p).size; } return n; };
const vec = (i) => { const v = new Array(384).fill(0); v[i % 384] = 1; v[(i * 7 + 1) % 384] += 0.5; return v; };

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'k4-measure-'));
  const base = path.join(root, 'base');
  console.log(`kernel ${require('@mediagato/elifant/package.json').version}; ${N} memories of about ${BYTES} bytes each, 384-dim vectors; ${root}`);

  await brain.init(base);
  const filler = 'lorem ipsum dolor sit amet '.repeat(Math.ceil(BYTES / 27)).slice(0, BYTES);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < N; i++) await brain.setMemory(`m${i}.md`, `memory ${i}: ${filler}`, 'measure', 'instance', vec(i));
  console.log(`built in ${ms(t0)} ms`);
  await brain.close();
  const size = dirSize(path.join(base, 'brain'));
  console.log(`brain folder: ${(size / 1048576).toFixed(1)} MB`);

  // The folder copy the daemon makes before it migrates.
  const copyTo = path.join(root, 'copy');
  const tc = process.hrtime.bigint();
  fs.cpSync(path.join(base, 'brain'), copyTo, { recursive: true });
  const copyMs = ms(tc);
  console.log(`folder copy (what nose.js does first): ${copyMs} ms`);

  const results = {};
  for (const [label, opts] of [['default (snapshot on)', {}], ['snapshot: false', { snapshot: false }]]) {
    const dir = path.join(root, label.replace(/\W+/g, '-'));
    fs.cpSync(base, dir, { recursive: true });
    await brain.init(dir);
    const before = typeof brain.listSnapshots === 'function' ? (await brain.listSnapshots({})).length : null;
    const t = process.hrtime.bigint();
    const queued = await brain.migrateEmbedDim(768, { model: 'nomic-embed-text-v1.5', version: '4', ...opts });
    const took = ms(t);
    const after = typeof brain.listSnapshots === 'function' ? (await brain.listSnapshots({})).length : null;
    await brain.close();
    results[label] = { took, queued, snapshots: before === null ? 'n/a' : after - before };
    console.log(`migrateEmbedDim, ${label}: ${took} ms, ${queued} memories queued, snapshots taken: ${results[label].snapshots}`);
  }
  const on = results['default (snapshot on)'], off = results['snapshot: false'];
  console.log('');
  console.log(on.snapshots === 0 || on.snapshots === 'n/a'
    ? 'NOTE: the default run took no snapshot: this kernel does not have K4, so the two runs are the same. Re-run on a kernel with K4.'
    : `extra cost of the kernel's snapshot: ${on.took - off.took} ms on top of ${off.took} ms (${(100 * (on.took - off.took) / Math.max(1, off.took)).toFixed(0)}%); the folder copy is ${copyMs} ms and is paid either way`);
  fs.rmSync(root, { recursive: true, force: true });
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
