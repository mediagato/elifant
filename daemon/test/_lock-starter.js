/**
 * One starter for test/lock-race.test.js: a process that waits for the agreed millisecond, tries for the lock, says whether it
 * got it, and stays alive (a winner that exited would rightly be taken over). argv[2]: the lock module, default the real one.
 */
'use strict';
const lock = require(process.argv[2] || '../src/lock');

process.on('message', ({ dir, at }) => {
  while (Date.now() < at) { /* spin: a timer would spread the starters over milliseconds */ }
  let got;
  try { got = !!lock.acquireSingleton(dir); } catch (e) { got = String((e && e.message) || e); }
  process.send({ got });
});
process.on('disconnect', () => process.exit(0));
process.send({ ready: true });
