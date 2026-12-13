/**
 * The shared save-worthiness scorer (src/save-worthy.js): two false negatives now save (third-person facts with no
 * first-person pronoun), two false positives now reject (trivial first-person ambient state), and the signal is
 * fact-shape, not person.
 *
 * Run with: node --test test/save-worthy.test.js   (from daemon/)
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { isSaveWorthy } = require('../src/save-worthy.js');

test('false negatives now save: third-person facts with no first-person pronoun', () => {
  assert.equal(isSaveWorthy('Sam has a 504 accommodation').saveWorthy, true);
  assert.equal(isSaveWorthy('the deadline moved to the 14th').saveWorthy, true);
});

test('false positives now reject: trivial first-person ambient state', () => {
  assert.equal(isSaveWorthy('my coffee is cold').saveWorthy, false);
  assert.equal(isSaveWorthy('I just need a minute').saveWorthy, false);
});

test('explicit imperative overrides everything, even command phrasing', () => {
  assert.equal(isSaveWorthy('remember that Sam has a 504').saveWorthy, true);
  assert.equal(isSaveWorthy("don't forget the deadline moved").saveWorthy, true);
});

test('questions are never save-worthy', () => {
  assert.equal(isSaveWorthy('what is Sam\'s accommodation?').saveWorthy, false);
});

test('a fact-then-question compound saves on the fact, not vetoed by the trailing "?"', () => {
  // The old endsWith('?') gate ran FIRST and rejected the whole message, so "I have a VTX account as well as a TBM
  // account. Can I put it into both platforms?" never saved despite opening with a first-person fact.
  assert.equal(isSaveWorthy('I have a VTX account as well as a TBM account. Can I put it into both platforms?').saveWorthy, true);
});

test('command/request verbs at sentence start are rejected', () => {
  assert.equal(isSaveWorthy('can you explain the 504 process').saveWorthy, false);
  assert.equal(isSaveWorthy('write a summary of the deadline').saveWorthy, false);
});

test('length bounds still apply', () => {
  assert.equal(isSaveWorthy('short').saveWorthy, false); // < 10 chars
  assert.equal(isSaveWorthy('x'.repeat(501)).saveWorthy, false); // > 500 chars
});

test('first-person declaratives with no fact-noun still save (fallback net)', () => {
  assert.equal(isSaveWorthy('I just installed a new app').saveWorthy, true);
});

test('first-person fact statements save via the fact-noun path', () => {
  assert.equal(isSaveWorthy('I have a parent-teacher conference Tuesday at 4pm').saveWorthy, true);
});

test('non-string input is rejected, not thrown', () => {
  assert.equal(isSaveWorthy(null).saveWorthy, false);
  assert.equal(isSaveWorthy(undefined).saveWorthy, false);
});
