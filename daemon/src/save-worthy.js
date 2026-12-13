'use strict';
/**
 * Save-worthiness scorer -- the ONE judgment every silent-capture door uses
 * (an ambient auto-capture in a browser extension; an MCP path never needed this because an explicit
 * tool call from the calling model already IS the judgment).
 *
 * An old client-only heuristic gated on a bare first-person pronoun: neither necessary (facts ABOUT
 * someone else still matter -- "Sam has a 504 accommodation") nor sufficient (trivial physical/
 * momentary state has "I"/"my" too -- "my coffee is cold"). This scorer keeps the explicit-imperative
 * override absolute, then judges on fact-shape (a durable-fact noun, or a change-of-state verb next to
 * a specific referent) instead of person, with a first-person fallback for phrasing that hits neither.
 */

const EXPLICIT_IMPERATIVE = /^(remember(?:\s+(?:that|this|me|to|i))?\s|save\s+(?:to\s+memory|that|this|the\s+fact)|note\s+that|jot\s+(?:that|this|down)|make\s+a\s+note|add\s+to\s+memory|keep\s+in\s+mind|don'?t\s+forget)/i;

const COMMAND_VERB = /^(write|tell|explain|how do|how does|how can|what is|what's|what are|can you|could you|please|help|show|give|make|create|find|search|fix|debug|why|when does|where|who is)/i;

// Ambient/momentary first-person state -- not worth remembering next week.
// Checked BEFORE the fact-noun / first-person checks so it wins over a bare
// "my"/"I" match (the old heuristic's over-inclusive case).
const TRIVIAL_STATE =
  /\b(i'?m|i am|i feel|i just)\s+(so\s+)?(cold|hot|tired|hungry|thirsty|bored|sleepy|full|stuffed|exhausted|need\s+a\s+(minute|sec|second|moment|break)|gonna\s+(step\s+away|be\s+right\s+back))\b/i;
const TRIVIAL_OBJECT_STATE = /\bmy\s+(coffee|tea|food|drink|phone\s+battery)\s+(is|got|went)\b/i;

// Durable-fact nouns -- worth keeping regardless of who the sentence is
// about. Deliberately broad, not exhaustive: a miss here just falls through
// to the change-of-state and first-person checks below.
const FACT_NOUN =
  /\b(accommodation|deadline|due date|appointment|meeting|conference|schedule|birthday|anniversary|allerg(?:y|ic)|medication|diagnosis|prescription|address|phone number|email|password|curriculum|semester|grade|assignment|project|milestone|contract|invoice|salary|budget|renewal|expir(?:e|es|ation)|policy|preference|license|certification|deployment|migration|outage|incident|decision|deprecat(?:e|ed|ion))\b/i;

// A change-of-state / assignment verb next to a specific referent (a date,
// ordinal, or weekday) reads as a fact independent of person --
// "the deadline moved to the 14th" has neither "I" nor a FACT_NOUN hit
// without this.
const CHANGE_OF_STATE = /\b(moved to|changed to|switched to|rescheduled|postponed|renamed|updated to|assigned to|replaced by|has\s+(?:a|an|the)|have\s+(?:a|an|the)|needs\s+(?:a|an|the))\b/i;
const SPECIFIC_REFERENT =
  /\b(\d{1,4}(st|nd|rd|th)?|\d{1,2}\/\d{1,2}|monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;

// Fallback net for first-person phrasing that hits none of the above.
const FIRST_PERSON = /\b(my|i have|i am|i'm|i prefer|i need|i just|i'll|i love|i hate|i like|i don't|we have|we're|we just|we need|our)\b/i;

/**
 * @param {string} text
 * @returns {{ saveWorthy: boolean, reason: string }}
 */
function isSaveWorthy(text) {
  if (typeof text !== 'string') return { saveWorthy: false, reason: 'not a string' };
  const trimmed = text.trim();

  if (trimmed.length < 10 || trimmed.length > 500) return { saveWorthy: false, reason: 'length out of bounds' };

  // Explicit save imperatives ALWAYS fire, even though they read as commands.
  if (EXPLICIT_IMPERATIVE.test(trimmed)) return { saveWorthy: true, reason: 'explicit imperative' };

  if (COMMAND_VERB.test(trimmed)) return { saveWorthy: false, reason: 'command/request verb' };

  if (TRIVIAL_STATE.test(trimmed) || TRIVIAL_OBJECT_STATE.test(trimmed)) {
    return { saveWorthy: false, reason: 'trivial ambient state' };
  }

  if (FACT_NOUN.test(trimmed)) return { saveWorthy: true, reason: 'durable-fact noun' };
  if (CHANGE_OF_STATE.test(trimmed) && SPECIFIC_REFERENT.test(trimmed)) {
    return { saveWorthy: true, reason: 'change-of-state with specific referent' };
  }
  if (FIRST_PERSON.test(trimmed)) return { saveWorthy: true, reason: 'first-person declarative' };

  // A bare question with no preceding fact signal is where "?" actually
  // means "nothing new was stated" -- but checked LAST, not first, so a
  // fact-then-question compound ("I have a VTX account. Can I use it on
  // both platforms?") still saves on its factual clause instead of the
  // trailing "?" vetoing the whole message.
  if (trimmed.endsWith('?')) return { saveWorthy: false, reason: 'question' };

  return { saveWorthy: false, reason: 'no save-worthy signal' };
}

module.exports = { isSaveWorthy };
