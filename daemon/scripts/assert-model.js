#!/usr/bin/env node
'use strict';
// The prepack step: `npm pack` and `npm publish` fail unless the exact model file is in place, so a tarball without the
// model (which would boot degraded for every user) cannot be made by accident. Checks the size first (cheap) and then the
// sha256, both from src/embed/model-meta.js.
//
//   node scripts/assert-model.js            exit 0 and one line when the file is the pinned model, exit 1 and the reason when not
//
// `npm pack` ALSO has to carry the file: a file on disk is not a file in the tarball. scripts/assert-packed.js checks that
// (run in CI after fetch-model).
const fs = require('node:fs');
const { sha256File } = require('./fetch-model');

async function assertModel(meta) {
  const { MODEL_PATH, SIZE_BYTES, SHA256 } = meta;
  let size;
  try { size = fs.statSync(MODEL_PATH).size; }
  catch { throw new Error(`the model file is missing (${MODEL_PATH}); run "npm run fetch-model" first`); }
  if (size !== SIZE_BYTES) throw new Error(`the model file is ${size} bytes, not ${SIZE_BYTES} (${MODEL_PATH})`);
  const sha = await sha256File(MODEL_PATH);
  if (sha !== SHA256) throw new Error(`the model file's sha256 is ${sha}, not ${SHA256} (${MODEL_PATH})`);
  return { size, sha };
}

module.exports = { assertModel };

if (require.main === module) {
  assertModel(require('../src/embed/model-meta')).then(
    (r) => { console.log(`assert-model: ok (${r.size} bytes, sha256 ${r.sha})`); process.exit(0); },
    (e) => { console.error(`assert-model: ${e.message}`); process.exit(1); },
  );
}
