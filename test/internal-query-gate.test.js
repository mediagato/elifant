'use strict';
// audit 2026-07-21 (MEDIUM): _internal.query was raw unrestricted SQL on a plain export. Without
// ELIFANT_TEST_INTERNALS=1 it must be read-only. (The npm test script switches the flag on for the rest of the suite,
// so this file turns it off for its own checks and restores it.)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const brain = require('../src/index.js');

test('_internal.query refuses writes and multi-statement SQL unless the test flag is on', async () => {
  const saved = process.env.ELIFANT_TEST_INTERNALS;
  delete process.env.ELIFANT_TEST_INTERNALS;
  try {
    const q = brain._internal.query;
    for (const sql of [
      'DELETE FROM memories',
      "UPDATE memories SET content = 'x'",
      'DROP TABLE memories',
      'SELECT 1; DELETE FROM memories',
      'WITH d AS (DELETE FROM memories RETURNING *) SELECT * FROM d',
      '/* hi */ delete from memories',
      '-- c\nINSERT INTO memories(filename) VALUES (\'a\')',
    ]) {
      assert.throws(() => q(sql), /read-only/, sql);
    }
  } finally {
    if (saved === undefined) delete process.env.ELIFANT_TEST_INTERNALS; else process.env.ELIFANT_TEST_INTERNALS = saved;
  }
});

test('_internal.query still reads with a plain SELECT, and writes work with the flag (positive controls)', async () => {
  const saved = process.env.ELIFANT_TEST_INTERNALS;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elifant-iq-'));
  try {
    await brain.init(dir);
    delete process.env.ELIFANT_TEST_INTERNALS;
    const r = await brain._internal.query('SELECT 1 AS n');
    assert.equal(r.rows[0].n, 1);
    const r2 = await brain._internal.query('select count(*)::int AS n from memories;');
    assert.equal(typeof r2.rows[0].n, 'number');
    process.env.ELIFANT_TEST_INTERNALS = '1';
    await brain._internal.query("UPDATE memories SET updated_at = updated_at WHERE filename = 'none'");
  } finally {
    if (saved === undefined) delete process.env.ELIFANT_TEST_INTERNALS; else process.env.ELIFANT_TEST_INTERNALS = saved;
    try { await brain.close(); } catch (_) {}
  }
});

test('a SELECT that writes through a function is refused by the database (READ ONLY transaction)', async () => {
  const saved = process.env.ELIFANT_TEST_INTERNALS;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elifant-iq-'));
  try {
    await brain.init(dir);
    process.env.ELIFANT_TEST_INTERNALS = '1';
    await brain._internal.query('CREATE SEQUENCE iq_seq');
    delete process.env.ELIFANT_TEST_INTERNALS;
    const q = brain._internal.query;
    for (const sql of ["SELECT setval('iq_seq', 5)", "SELECT nextval('iq_seq')",
                       'SELECT * INTO iq_copy FROM memories']) {
      await assert.rejects(() => q(sql), /read-only transaction|read only|cannot execute/i, sql);
    }
    // a refused statement leaves the connection usable: no stuck open transaction, and nothing was written
    assert.equal((await q('SELECT 1 AS n')).rows[0].n, 1);
    assert.equal(typeof (await q('SELECT count(*)::int AS n FROM memories')).rows[0].n, 'number');
    process.env.ELIFANT_TEST_INTERNALS = '1';
    const seq = await brain._internal.query("SELECT is_called FROM iq_seq");
    assert.equal(seq.rows[0].is_called, false);               // the sequence was never advanced
    await assert.rejects(() => brain._internal.query('SELECT * FROM iq_copy'));   // and the table was never made
    // a harmless read whose text contains a write word is fine
    delete process.env.ELIFANT_TEST_INTERNALS;
    assert.equal((await q("SELECT 'update me' LIKE '%update%' AS hit")).rows[0].hit, true);
  } finally {
    if (saved === undefined) delete process.env.ELIFANT_TEST_INTERNALS; else process.env.ELIFANT_TEST_INTERNALS = saved;
    try { await brain.close(); } catch (_) {}
  }
});
