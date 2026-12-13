'use strict';
// A helper the degraded-mode tests run as a separate process (the kernel holds one brain per process, and the daemon under
// test must be the one that opens the brain in between).
//
//   node test/_brain-tool.js make <dataDir>   build a brain with three memories that each hold a 384-dim vector (the dim and
//                                             the model label the kernel gives every new brain)
//   node test/_brain-tool.js read <dataDir>   print { meta, needing, hits } as one JSON line: the recorded embedder identity,
//                                             how many memories wait for a vector, and, for each of the three vectors, which
//                                             memory the exact vector finds and at what distance (6 places)
const brain = require('@mediagato/elifant');

const axis = (i) => { const v = new Array(384).fill(0); v[i] = 1; return v; };
const NAMES = ['a.md', 'b.md', 'c.md'];

(async () => {
  const [mode, dir] = process.argv.slice(2);
  await brain.init(dir);
  try {
    if (mode === 'make') {
      for (let i = 0; i < NAMES.length; i++) {
        await brain.setMemory(NAMES[i], `memory number ${i} about topic ${NAMES[i]}`, 'test', 'instance', axis(i));
      }
    } else if (mode === 'read') {
      const meta = await brain.getEmbedMeta();
      const needing = (await brain.getMemoriesNeedingEmbedding(100)).length;
      const hits = [];
      for (let i = 0; i < NAMES.length; i++) {
        // The vector may have been dropped or re-dimensioned: a search that cannot run is part of the answer.
        try {
          const got = await brain.searchMemories({ queryEmbedding: axis(i), queryText: null, k: 1 });
          hits.push(got.length ? [got[0].filename, Number(got[0].distance).toFixed(6)] : []);
        } catch (e) { hits.push(['error', String(e.message).slice(0, 60)]); }
      }
      process.stdout.write(JSON.stringify({ meta, needing, hits }) + '\n');
    } else {
      throw new Error('usage: _brain-tool.js make|read <dataDir>');
    }
  } finally { await brain.close(); }
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
