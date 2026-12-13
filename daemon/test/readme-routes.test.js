/**
 * The route table in daemon/README.md is generated from the `routes` arrays the route modules export (scripts/route-table.js).
 * This fails when the README's table differs from the generated one, and shows it can: the same check with a route added to
 * one module (not regenerated) differs, and a README with the table removed is refused.
 *
 * Run with: node --test test/readme-routes.test.js   (from daemon/)
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadModules, table, tableIn, replaceTable, BEGIN, END } = require('../scripts/route-table');

const README = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');

test('the route table in the README is the generated one', () => {
  const held = tableIn(README);
  assert.notEqual(held, null, `README.md needs a ${BEGIN} line and a ${END} line around the table`);
  assert.equal(held, table(loadModules()), 'the table differs from the code: run  node scripts/route-table.js --write README.md');
});

test('every route module is listed, and a module without a routes array is refused', () => {
  const mods = loadModules();
  assert.ok(mods.length >= 6 && mods.every((m) => Array.isArray(m.routes) && m.routes.length > 0), mods.map((m) => m.file).join(', '));
  assert.throws(() => table([...mods, { file: 'forgot.js', routes: undefined }]), /does not export a routes array/);
});

test('CONTROL: a route added to a module and not regenerated makes the README differ; regenerating makes it match again', () => {
  const mods = loadModules();
  const added = mods.map((m, i) => (i === 0 ? { ...m, routes: [...m.routes, { method: 'GET', path: '/added-in-a-test' }] } : m));
  const stale = tableIn(README);
  assert.notEqual(stale, table(added), 'the README would not match a code that serves one more route');
  const regenerated = replaceTable(README, table(added));
  assert.equal(tableIn(regenerated), table(added), 'after regenerating it matches');
  assert.match(table(added), /\/added-in-a-test/);
});

test('CONTROL: a README without the markers is refused, not passed', () => {
  assert.equal(tableIn('# no table here\n'), null);
  assert.throws(() => replaceTable('# no table here\n', 'x'), /needs a/);
});
