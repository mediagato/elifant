'use strict';
/** Who a request speaks as, for the routes that can leave a keyholder's mark on a row. */
const brain = require('@mediagato/elifant');
const config = require('../config');
const { raiseRefusal } = require('../write-tier');

// This request proved the owner key, on a daemon that requires it.
const isKeyholder = (res) => config.resolveRequireKey() && res._ownerProof === true;

// null when this request may raise a row to the keyholder's own tier, otherwise why not. The rule a stated `trust_tier`
// follows (elifant#54): a proved owner key, or a face that configured that tier as its default write tier.
const vouchRefusal = (res) => raiseRefusal(brain.TRUST_TIERS[0], config.resolveDefaultWriteTier(),
  { keyRequired: config.resolveRequireKey(), proved: isKeyholder(res) });

// The tokens the keyholder said mean them (kernel 0.27.0), for the inject guard's second argument. undefined on a kernel that has none, and when
// the read fails: the guard then treats every name as a third party, which is the safe side (a memory stays marked).
async function ownerNamesOf() {
  if (typeof brain.getOwnerNames !== 'function') return undefined;
  try { return await brain.getOwnerNames(); } catch (e) { console.warn('[api] could not read the owner names:', e && e.message); return undefined; }
}

module.exports = { isKeyholder, vouchRefusal, ownerNamesOf };
