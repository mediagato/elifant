/**
 * elifantd resilient-open test (src/open.js).
 *
 * Covers the quarantine-and-retry path in the brain DAEMON so it has the same
 * corruption resilience a GUI host's own resilient open has. Without it, a corrupt
 * brain dir would crash the daemon on boot (exit 1) instead of being quarantined +
 * recreated.
 *
 * This poisons the brain dir so brain.init fails, and asserts the corrupt dir is
 * moved aside to brain.broken-<ts> and a fresh brain opens (recovered:true). It never
 * binds a port and only touches a throwaway temp dir.
 *
 * Run with: node --test test/elifantd.test.js   (from daemon/)
 */
'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openBrainResilient } = require('../src/open');
const brain = require('@mediagato/elifant');

after(async () => { try { await brain.close(); } catch {} });

test('openBrainResilient quarantines a corrupt brain dir and recovers fresh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elifantd-test-'));
  const brainDir = path.join(dir, 'brain');
  // Poison: a FILE where the data dir should be -> brain.init can't mkdir it -> throws,
  // forcing the catch -> quarantine -> fresh-retry path.
  fs.writeFileSync(brainDir, 'not a postgres data directory');

  const r = await openBrainResilient(dir, brainDir);

  assert.equal(r.recovered, true, 'should report recovery');
  assert.ok(r.quarantine && fs.existsSync(r.quarantine), 'corrupt dir moved aside to a quarantine path');
  const broken = fs.readdirSync(dir).filter((n) => n.startsWith('brain.broken-'));
  assert.equal(broken.length, 1, 'exactly one brain.broken-<ts> created');
  assert.ok(fs.statSync(brainDir).isDirectory(), 'a fresh brain dir was created');
  assert.ok(fs.readdirSync(brainDir).length > 0, 'fresh brain has content (init succeeded)');
});
