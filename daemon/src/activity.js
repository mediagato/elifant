'use strict';
// Keyholder-activity mark for the Keeper's idle gate (slice D5 reads it). Searches, saves and deletes
// mean a human is actively using the product; the GET polling a face does every minute is the product
// watching itself and must not count. POST /capture is excluded too: the capture stream is ambient
// PERCEPTION (feeders post machine-generated events on their own clock, e.g. a tab watcher
// heartbeating every ~70 s, which held the Keeper off for ever), not keyholder action. A keyholder who
// is really engaged still marks activity through the searches their surfaces fire.

let lastActivityAt = Date.now();

function markActivity(now = Date.now()) { lastActivityAt = now; }

function keeperIdleFor(now = Date.now()) { return now - lastActivityAt; }

module.exports = { markActivity, keeperIdleFor };
