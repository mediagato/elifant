#!/usr/bin/env node
'use strict';
// A file on disk is not a file in the tarball. This asks npm what `npm pack` WOULD put in the package (a dry run, nothing
// written) and checks the model is listed at its exact size, 137,296,292 bytes. Run in CI after `npm run fetch-model`.
//
//   node scripts/assert-packed.js      exit 0 and one line, or exit 1 and the reason
//
// `--ignore-scripts` keeps the prepack step (assert-model) out of this: that is a separate check, and this one must be
// able to say "the file is not in the package" even when the file on disk is perfect.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const meta = require('../src/embed/model-meta');

// The entries npm would pack, from `npm pack --dry-run --json`: [{ path, size }].
function packedFiles(cwd) {
  const out = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32',
  });
  const parsed = JSON.parse(out);
  return (parsed[0] && parsed[0].files) || [];
}

// Everything that may ship from src/embed. A half download or a backup beside the model is 137 MB nobody asked for.
const EMBED_FILES = ['embeddable.js', 'engine.js', 'host.js', 'index.js', 'model-meta.js', 'tokenizer.js', 'tokenizer_config.json', 'vocab.txt', 'worker.js',
  meta.MODEL_FILENAME];

function check(files) {
  const stray = files.filter((f) => f.path.startsWith('src/embed/') && !EMBED_FILES.includes(f.path.slice('src/embed/'.length)));
  if (stray.length) throw new Error(`the package npm would build holds files that do not belong under src/embed: ${stray.map((f) => f.path).join(', ')}`);
  const want = `src/embed/${meta.MODEL_FILENAME}`;
  const hit = files.find((f) => f.path === want);
  if (!hit) throw new Error(`${want} is NOT in the package npm would build (${files.length} files listed); a root-level .gitignore entry is overridden by "files", a nested ignore file is not`);
  if (hit.size !== meta.SIZE_BYTES) throw new Error(`${want} is in the package at ${hit.size} bytes, not ${meta.SIZE_BYTES}`);
  return hit;
}

module.exports = { check, packedFiles };

if (require.main === module) {
  try {
    const hit = check(packedFiles(path.join(__dirname, '..')));
    console.log(`assert-packed: ok (${hit.path}, ${hit.size} bytes)`);
  } catch (e) { console.error(`assert-packed: ${e.message}`); process.exit(1); }
}
