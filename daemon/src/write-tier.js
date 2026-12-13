'use strict';
/**
 * Whose words an HTTP write carries (D10). A memory that arrives over HTTP and says nothing about who wrote it is stored as
 * observed content on the standalone daemon (`tier-3-observed-external`); a face that embeds the daemon keeps the kernel's
 * own default (the keyholder's words) by configuring `defaultWriteTier: 'tier-1-keyholder-direct'`. A writer that wants its
 * words treated as the keyholder's says so, in the body: `trust_tier`. Saying so for a tier ABOVE the daemon's default needs
 * the owner key (elifant#54): the key is required and this request proved it. Without it a write may state the default or a
 * less trusted tier.
 *
 * A bare overwrite depends on the key too (elifant#56). The kernel's rule (K3) is that an update which states no tier keeps the
 * row's, and stating a LOWER one lowers it. With the key required and proved, a bare write to an existing row states nothing and
 * the row keeps what it holds. Without it, the default is stated, so new content cannot go on wearing a tier above the default:
 * a lowering, or nothing when the row is already at or below it, never a raise.
 */
const brain = require('@mediagato/elifant');

const OBSERVED = 'tier-3-observed-external';
const SYNTHESIZED = 'tier-2-synthesized';   // the Mind's own tier: no caller may state it

// The names a write may state, most trusted first.
function statable() { return brain.TRUST_TIERS.filter((t) => t !== SYNTHESIZED); }

// null when `name` is a tier a write may state; otherwise the text that says what is allowed.
function refusal(name) {
  if (typeof name === 'string' && statable().includes(name)) return null;
  return `unknown trust_tier ${JSON.stringify(name)} (a write can state one of: ${statable().join(', ')})`;
}

// null when this request may state `name` (a statable tier) on a daemon whose default write tier is `fallback`; otherwise the
// text of the 403. TRUST_TIERS runs most trusted first, so "above" is a smaller index.
function raiseRefusal(name, fallback, { keyRequired, proved }) {
  if (brain.TRUST_TIERS.indexOf(name) >= brain.TRUST_TIERS.indexOf(fallback)) return null;
  if (keyRequired && proved) return null;
  const lacks = keyRequired
    ? 'this request carried no valid proof of the owner key'
    : 'this daemon does not require the owner key (create it with "elifantd --init-key" and start with --require-key)';
  return `trust_tier ${name} is above this daemon's default write tier (${fallback}), which only the owner key can state: ${lacks}`
    + (keyRequired ? ' (--require-key, "elifantd --init-key")' : '') + '. Nothing was written.';
}

// Run `write(options)` for a row that may or may not exist. `stated` is the caller's own tier or undefined; `exists` says
// whether a live row is there; `fallback` is the configured default; `keyholder` says this request proved the required owner
// key. Returns the tier that was stated to the kernel, or null when none was (the row keeps what it holds).
async function writeWithTier({ stated, exists, fallback, keyholder, write }) {
  if (stated !== undefined) {
    await write({ trustTier: stated, raise: true });          // the writer said it on purpose
    return stated;
  }
  if (exists && keyholder) { await write({}); return null; }
  try {
    await write({ trustTier: fallback });
    return fallback;
  } catch (e) {
    // The row, live or deleted, holds a tier below the default. Stating the default would be a raise, which only a writer may
    // ask for: keep what it holds.
    if (!/refusing to raise/.test(String(e && e.message))) throw e;
    await write({});
    return null;
  }
}

module.exports = { OBSERVED, statable, refusal, raiseRefusal, writeWithTier };
