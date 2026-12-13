/**
 * elifantd singleton lock. Validates the liveness-aware, PID-reuse-resistant
 * lock that prevents two processes from opening the single-writer PGlite brain.
 *
 * Run with: node --test test/elifantd-lock.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const elifantd = require('../src/lock');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'elifantd-lock-')); }
function lockOf(dir) { return path.join(dir, 'elifantd.lock'); }

test('acquireSingleton writes a JSON identity lock and returns its path', () => {
  const dir = tmp();
  const p = elifantd.acquireSingleton(dir);
  assert.equal(p, lockOf(dir));
  const h = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(h.pid, process.pid);
  assert.ok(h.startedAt && h.exe, 'records startedAt + exe');
});

test('a second acquire while the live owner holds it returns null (no double-writer)', () => {
  const dir = tmp();
  assert.ok(elifantd.acquireSingleton(dir));            // we hold it (live pid, same boot)
  assert.equal(elifantd.acquireSingleton(dir), null, 'cannot acquire a lock a live process holds');
});

test('a DEAD-pid stale lock is reclaimed', () => {
  const dir = tmp();
  fs.writeFileSync(lockOf(dir), JSON.stringify({ pid: 0x7ffffffe, startedAt: new Date().toISOString(), exe: 'ghost' }));
  assert.ok(elifantd.acquireSingleton(dir), 'dead-pid lock reclaimed');
  assert.equal(JSON.parse(fs.readFileSync(lockOf(dir), 'utf8')).pid, process.pid);
});

test('a lock naming our own pid, written before this process began, is reclaimed (PID 1 in a container)', () => {
  const dir = tmp();
  // our OWN (live) pid, but startedAt long before this process → must be treated as stale
  fs.writeFileSync(lockOf(dir), JSON.stringify({ pid: process.pid, startedAt: '1999-01-01T00:00:00Z', exe: 'old' }));
  assert.ok(elifantd.acquireSingleton(dir), 'old lock reclaimed despite a live (reused) PID');
  assert.notEqual(JSON.parse(fs.readFileSync(lockOf(dir), 'utf8')).startedAt, '1999-01-01T00:00:00Z');
});

test('readLockHolder accepts the legacy bare-integer format (back-compat)', () => {
  const dir = tmp();
  fs.writeFileSync(lockOf(dir), '4321');
  const h = elifantd.readLockHolder(lockOf(dir));
  assert.equal(h.pid, 4321);
  assert.equal(h.startedAt, null);
});

test('readLockHolder returns null for empty/garbage', () => {
  const dir = tmp();
  fs.writeFileSync(lockOf(dir), '');
  assert.equal(elifantd.readLockHolder(lockOf(dir)), null);
  fs.writeFileSync(lockOf(dir), 'not json {');
  assert.equal(elifantd.readLockHolder(lockOf(dir)), null);
});

test('a released (unlinked) lock can be re-acquired', () => {
  const dir = tmp();
  const p = elifantd.acquireSingleton(dir);
  fs.unlinkSync(p);
  assert.ok(elifantd.acquireSingleton(dir), 're-acquire after release');
});
