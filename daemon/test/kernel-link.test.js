'use strict';
// The daemon's tests must run against the kernel in THIS repo, never the registry copy
// `npm ci` installed. scripts/link-kernel.js makes that so; this test fails if it was not run.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('@mediagato/elifant resolves to the kernel under this repo root', () => {
  const repoSrc = path.join(path.resolve(__dirname, '..', '..'), 'src') + path.sep;
  let resolved;
  try {
    resolved = fs.realpathSync(require.resolve('@mediagato/elifant'));
  } catch (e) {
    assert.fail(`@mediagato/elifant did not resolve (${e.code}). Run: npm run link-kernel (in daemon/)`);
  }
  assert.ok(resolved.startsWith(repoSrc),
    `@mediagato/elifant resolved to ${resolved}, not under ${repoSrc}. Run: npm run link-kernel (in daemon/)`);
});
