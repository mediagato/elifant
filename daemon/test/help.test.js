'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { BIN, tmp } = require('./_helpers');

test('--help prints usage and both env names, exits 0, and creates no data directory', () => {
  const parent = tmp('elifantd-help-');
  const dataDir = path.join(parent, 'would-be-data');
  const r = spawnSync(process.execPath, [BIN, '--data-dir', dataDir, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage: elifantd/);
  assert.match(r.stdout, /ELIFANT_DATA_DIR/);
  assert.match(r.stdout, /ELIFANT_PORT/);
  assert.equal(fs.existsSync(dataDir), false, 'no data dir created');
  assert.deepEqual(fs.readdirSync(parent), [], 'nothing was written beside it either');
  fs.rmSync(parent, { recursive: true, force: true });
});

test('--version prints the daemon version and exits 0', () => {
  const r = spawnSync(process.execPath, [BIN, '--version'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), require('../package.json').version);
});
