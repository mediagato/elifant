'use strict';
/**
 * Daemon configuration. RESOLVED WHEN THE DAEMON STARTS, never at require time: the
 * source this was ported from read its port at module load, which left a test no way
 * to use an ephemeral port. Every value below is computed by a function call.
 */

const os = require('node:os');
const path = require('node:path');

const DATA_DIR_NAME = 'Elifant';
const DEFAULT_PORT = 11436;
const HOST = '127.0.0.1';
const API_HEADER = 'x-elifant';

let _overrides = {};

// A value that was GIVEN and cannot be used is an error, never a quiet fallback: a typo in
// a port or a data dir must not start the daemon on the default brain. bin/elifantd.js
// prints the message and exits 2.
class ConfigError extends Error {}

// A host process sets { dataDir, port, name, version }. Later slices add fields.
// Calling it again merges; an undefined value is ignored.
function configure(overrides = {}) {
  const next = { ..._overrides };
  for (const [k, v] of Object.entries(overrides)) if (v !== undefined) next[k] = v;
  _overrides = next;
  return _overrides;
}

function reset() { _overrides = {}; }

// The value of `--name <v>` or `--name=<v>`; undefined when the flag is absent. A flag with no
// value after it (nothing, an empty string, or the next flag) is a ConfigError.
function flag(argv, name) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name) {
      const v = argv[i + 1];
      if (v === undefined || v === '' || v.startsWith('--')) throw new ConfigError(`${name} needs a value`);
      return v;
    }
    if (argv[i].startsWith(name + '=')) {
      const v = argv[i].slice(name.length + 1);
      if (v === '') throw new ConfigError(`${name} needs a value`);
      return v;
    }
  }
  return undefined;
}

// Every shell resolves the SAME brain dir, so a daemon spawned by any surface mounts the
// keyholder's one brain. The platform default must equal the path a GUI host's own userData
// resolves to, or the daemon would open a different (empty) brain. The engine reads
// ELIFANT_DATA_DIR only; a shell that has its own name for it maps that name itself.
function resolveDataDir(argv = process.argv.slice(2), env = process.env) {
  // A relative folder is made absolute where it is given: /health reports it, and a client reads that from its own working
  // directory (elifant#70).
  const absolute = (p) => (path.isAbsolute(p) ? p : path.resolve(p));
  if (_overrides.dataDir) return absolute(_overrides.dataDir);
  const fromFlag = flag(argv, '--data-dir');
  if (fromFlag) return absolute(fromFlag);
  if (env.ELIFANT_DATA_DIR) return absolute(env.ELIFANT_DATA_DIR);
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, DATA_DIR_NAME);
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', DATA_DIR_NAME);
  }
  const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdg, DATA_DIR_NAME);
}

function parsePort(raw, where) {
  const n = /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n > 65535) throw new ConfigError(`${where} "${raw}" is not a port (a whole number from 0 to 65535)`);
  return n;
}

// Order: configure() override, --port, ELIFANT_PORT, the default. The first one
// that is PRESENT decides; if it is not a port the daemon refuses to start (it does not fall back
// to a later one, and an invalid flag does not hide a valid environment value).
function resolvePort(argv = process.argv.slice(2), env = process.env) {
  if (_overrides.port !== undefined) return parsePort(_overrides.port, 'the configured port');
  const fromFlag = flag(argv, '--port');
  if (fromFlag !== undefined) return parsePort(fromFlag, '--port');
  if (env.ELIFANT_PORT) return parsePort(env.ELIFANT_PORT, 'ELIFANT_PORT');
  return DEFAULT_PORT;
}

// ── Request gates (D2) ───────────────────────────────────────────────────────
//
// Origins, besides the daemon's own, that may call it from a browser. A host process sets
// `allowedOrigins` (configure()) to an array of exact origin strings or to a function (origin) => boolean.
// { list, fn } is what the origin gate reads, and it reads ONLY what was configured: the flag and the
// environment are read once, by bin/elifantd.js, through parseAllowedOrigins(), and handed to configure().
// A host that embeds the daemon and passes its own function is therefore never widened by a flag or a
// variable it did not ask for. With neither a list nor a function, only the built-in rule applies.
function resolveAllowedOrigins() {
  const set = _overrides.allowedOrigins;
  if (typeof set === 'function') return { list: [], fn: set };
  return { list: Array.isArray(set) ? set.map(String).filter(Boolean) : [], fn: null };
}

// A value --allow-origin and ELIFANT_ALLOW_ORIGINS accept: an http or https origin written the way a browser writes
// it (no path, no trailing slash, no default port spelled out), or a browser extension's origin. Anything else would
// start the daemon and admit nothing, with no message, which is the quiet failure #33 forbids.
const EXTENSION_ORIGIN = /^(chrome|moz)-extension:\/\/[a-z0-9-]+$/;
function validOriginValue(v) {
  if (EXTENSION_ORIGIN.test(v)) return true;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === v;
  } catch { return false; }
}

// The origins named on the command line and in ELIFANT_ALLOW_ORIGINS (comma separated), validated. Called ONCE, by the
// bin. A flag with no value, and any value validOriginValue refuses, is a ConfigError (the daemon exits 2).
function parseAllowedOrigins(argv = process.argv.slice(2), env = process.env) {
  const out = [];
  const take = (v, where) => {
    if (!validOriginValue(v)) {
      throw new ConfigError(`${where} "${v}" is not an origin (an http or https origin such as https://app.example.com or http://localhost:5173, with no path and no trailing slash, or chrome-extension://<id>)`);
    }
    out.push(v);
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--allow-origin') {
      const v = argv[i + 1];
      if (v === undefined || v === '' || v.startsWith('--')) throw new ConfigError('--allow-origin needs a value');
      take(argv[++i], '--allow-origin');
    } else if (argv[i].startsWith('--allow-origin=')) {
      const v = argv[i].slice('--allow-origin='.length);
      if (v === '') throw new ConfigError('--allow-origin needs a value');
      take(v, '--allow-origin');
    }
  }
  if (env.ELIFANT_ALLOW_ORIGINS) {
    for (const s of String(env.ELIFANT_ALLOW_ORIGINS).split(',').map((x) => x.trim()).filter(Boolean)) take(s, 'ELIFANT_ALLOW_ORIGINS');
  }
  return out;
}

// 'default' when only the built-in rule applies, 'custom' when a host function or any added origin
// is in force. /health reports it, so a face can tell whether the daemon that answered can serve it.
function originPolicy() {
  const { list, fn } = resolveAllowedOrigins();
  return fn || list.length > 0 ? 'custom' : 'default';
}

// The custom request headers a browser caller may send (advertised in CORS preflight answers).
function resolveApiHeaders() {
  const set = _overrides.apiHeaders;
  const list = Array.isArray(set) ? set : [API_HEADER];
  return [...new Set(list.map((h) => String(h).toLowerCase()).filter(Boolean))];
}

// Optional hook supplied by a host process: (req) => { ok: true } | { ok: false, status, error }
// (or a promise of one). Default: allow. Runs after the Host gate, before anything else.
function resolveAuthorize() { return typeof _overrides.authorize === 'function' ? _overrides.authorize : null; }

// Callbacks a host process or a later slice installs. A missing one is a no-op.
function resolveHooks() {
  const h = _overrides.hooks || {};
  return { onMemorySaved: typeof h.onMemorySaved === 'function' ? h.onMemorySaved : () => {} };
}

// The optional owner key (key.js, D9). OFF unless a host sets `requireKey: true` or the bin read `--require-key` /
// ELIFANT_REQUIRE_KEY=1 (parseRequireKey, called ONCE by the bin and handed to configure()). The key itself is read once
// at start and held as `ownerKey` (32 bytes); a request never reads the file.
function parseRequireKey(argv = process.argv.slice(2), env = process.env) {
  return argv.includes('--require-key') || env.ELIFANT_REQUIRE_KEY === '1';
}
function resolveRequireKey() { return _overrides.requireKey === true; }
function resolveOwnerKey() { return Buffer.isBuffer(_overrides.ownerKey) ? _overrides.ownerKey : null; }

// The trust tier an HTTP write is stored with when it states none (write-tier.js, D10). The standalone daemon's default is
// observed content; a face that embeds the daemon configures `defaultWriteTier: 'tier-1-keyholder-direct'` to keep the
// kernel's own default. `--default-write-tier <name>` or ELIFANT_DEFAULT_WRITE_TIER, read ONCE by the bin
// (parseDefaultWriteTier) and handed to configure(). A name that is not a tier a write can state is a ConfigError.
function checkWriteTier(name, where) {
  const why = require('./write-tier').refusal(name);
  if (why) throw new ConfigError(`${where}: ${why.replace(/^unknown trust_tier/, 'unknown trust tier')}`);
  return name;
}
function resolveDefaultWriteTier() {
  return _overrides.defaultWriteTier === undefined
    ? require('./write-tier').OBSERVED
    : checkWriteTier(_overrides.defaultWriteTier, 'the configured defaultWriteTier');
}
function parseDefaultWriteTier(argv = process.argv.slice(2), env = process.env) {
  const fromFlag = flag(argv, '--default-write-tier');
  if (fromFlag !== undefined) return checkWriteTier(fromFlag, '--default-write-tier');
  if (env.ELIFANT_DEFAULT_WRITE_TIER) return checkWriteTier(env.ELIFANT_DEFAULT_WRITE_TIER, 'ELIFANT_DEFAULT_WRITE_TIER');
  return undefined;
}

function resolveName() { return _overrides.name || 'elifantd'; }

// Which kind of daemon this is. Written into the ownership stamp (stamp.js): a brain stamped by another family is
// refused unless the keyholder adopts it. Also reported by /health, so a face can decide whether to attach (it cannot
// tell a face from a keyholder who passed --allow-origin by `origin_policy`).
function resolveFamily() { return _overrides.family || 'elifantd'; }

// Take over a brain this family did not make (no stamp, or another family's): `--adopt-brain`, ELIFANT_ADOPT_BRAIN=1, or the
// host option `adoptBrain`. A bare flag; it takes no value.
function resolveAdoptBrain(argv = process.argv.slice(2), env = process.env) {
  if (_overrides.adoptBrain !== undefined) return _overrides.adoptBrain === true;
  return argv.includes('--adopt-brain') || env.ELIFANT_ADOPT_BRAIN === '1';
}

// The embedder (the Nose, D4). `--no-nose` or ELIFANT_NOSE=off, or the host option `noNose: true`, switches it off: it is
// never loaded, nothing is reconciled, nothing is embedded, and /health says so. A bare flag.
function resolveNoNose(argv = process.argv.slice(2), env = process.env) {
  if (_overrides.noNose !== undefined) return _overrides.noNose === true;
  return argv.includes('--no-nose') || String(env.ELIFANT_NOSE || '').toLowerCase() === 'off';
}

// How long the embedder's child may hold one embed before the watchdog kills it and counts a death (embed/host.js). In seconds:
// `--embed-timeout <s>`, ELIFANT_EMBED_TIMEOUT, or the host option `embedTimeoutSeconds`; default 300 (the slowest embed measured is
// 9 s at the 2,048-token cap on a 6-core rig, so 300 s is over thirty times that and still bounds a hang). A value that is not a
// number above 0 is a ConfigError, never a quiet fallback. Returns milliseconds.
const DEFAULT_EMBED_TIMEOUT_S = 300;
function resolveEmbedTimeoutMs(argv = process.argv.slice(2), env = process.env) {
  let raw = _overrides.embedTimeoutSeconds;
  let from = 'embedTimeoutSeconds';
  if (raw === undefined) { raw = flag(argv, '--embed-timeout'); from = '--embed-timeout'; }
  if (raw === undefined && env.ELIFANT_EMBED_TIMEOUT) { raw = env.ELIFANT_EMBED_TIMEOUT; from = 'ELIFANT_EMBED_TIMEOUT'; }
  if (raw === undefined) return DEFAULT_EMBED_TIMEOUT_S * 1000;
  const s = typeof raw === 'number' ? raw : (/^\d+(\.\d+)?$/.test(String(raw).trim()) ? Number(raw) : NaN);
  if (!Number.isFinite(s) || s <= 0) throw new ConfigError(`${from} must be a number of seconds above 0, not "${raw}"`);
  return Math.round(s * 1000);
}

// Take over a brain whose vectors this build did not make (a model it never shipped, vectors in a brain labelled with the
// kernel's default model, a brain a newer build embedded) and re-embed it, after a backup: `--adopt-nose` or the host
// option `adoptNose`. Without it such a brain keeps its vectors and the embedder stays off for the run. A bare flag.
function resolveAdoptNose(argv = process.argv.slice(2)) {
  if (_overrides.adoptNose !== undefined) return _overrides.adoptNose === true;
  return argv.includes('--adopt-nose');
}

// What the daemon calls itself in what it asks the keyholder (the Bell). A host sets `displayName`.
function resolveDisplayName() { return _overrides.displayName || 'elifantd'; }

// Which captures the daily sweep deletes (capture-retention.js): a host sets `retention: [{ source, days }]`. EMPTY by
// default, and an empty table deletes nothing. An entry without a source would be a delete by age alone, across every
// source, so a table that is not exactly this shape is refused.
function resolveRetention() {
  const set = _overrides.retention;
  if (set === undefined) return [];
  const good = (r) => r && typeof r.source === 'string' && r.source.trim() !== '' && Number.isFinite(r.days) && r.days > 0;
  if (!Array.isArray(set) || !set.every(good)) throw new ConfigError('retention must be an array of { source: a non-empty string, days: a number above 0 }');
  return set.map(({ source, days }) => ({ source, days }));
}

// Forgetting (the kernel's decayTick after each completed idle Keeper pass). OFF unless asked for: `--decay`,
// ELIFANT_DECAY=on, or the host option `decay: true`. A bare flag.
function resolveDecay(argv = process.argv.slice(2), env = process.env) {
  if (_overrides.decay !== undefined) return _overrides.decay === true;
  return argv.includes('--decay') || String(env.ELIFANT_DECAY || '').toLowerCase() === 'on';
}

// What a shell that embeds the daemon adds (createDaemon, index.js): its own version, reported by /health as
// `shell_version`, and its own route modules, tried after every gate and after the built-in routes.
function resolveShellVersion() { return _overrides.shellVersion || null; }
function resolveShellRoutes() { return Array.isArray(_overrides.shellRoutes) ? _overrides.shellRoutes : []; }

function resolveVersion() { return _overrides.version || require('../package.json').version; }

module.exports = {
  DATA_DIR_NAME, DEFAULT_PORT, HOST, API_HEADER, ConfigError,
  configure, reset, resolveDataDir, resolvePort, resolveName, resolveFamily, resolveAdoptBrain, resolveNoNose, resolveAdoptNose, resolveVersion, resolveEmbedTimeoutMs, DEFAULT_EMBED_TIMEOUT_S,
  parseRequireKey, resolveRequireKey, resolveOwnerKey, parseDefaultWriteTier, resolveDefaultWriteTier,
  resolveDisplayName, resolveRetention, resolveDecay, resolveShellVersion, resolveShellRoutes,
  resolveAllowedOrigins, parseAllowedOrigins, validOriginValue, originPolicy, resolveApiHeaders, resolveAuthorize, resolveHooks,
};
