'use strict';
/**
 * "@mediagato/elifantd": the daemon as a library. A face (a desktop app, a tray app) does not own the memory. It connects
 * to the daemon or starts it (./connect), or runs it in its own process with createDaemon() and adds its own routes.
 */
const brain = require('@mediagato/elifant');
const config = require('./config');
const lock = require('./lock');
const { main, boot } = require('./elifantd');
const { openBrainResilient } = require('./open');
const router = require('./http/router');
const { allowedOrigin, hostAllowed } = require('./http/gates');
const { importRejectReason } = require('./http/routes/portability');
const { startBackfill } = require('./backfill');
const { startDailySnapshot, stopDailySnapshot, catchUpSnapshot } = require('./sched/snapshot');
const { startKeeper, stopKeeper } = require('./sched/keeper');
const { keeperIdleFor } = require('./activity');
const { waitForDaemon, DEFAULTS } = require('./wait');
const { readMigrationMarker } = require('./nose');

// The options createDaemon() takes, and the configuration name of each.
const OPTIONS = {
  dataDir: 'dataDir', port: 'port', name: 'name', displayName: 'displayName', version: 'shellVersion', family: 'family',
  allowedOrigins: 'allowedOrigins', apiHeaders: 'apiHeaders', authorize: 'authorize', routes: 'shellRoutes',
  adoptBrain: 'adoptBrain', adoptNose: 'adoptNose', retention: 'retention', decay: 'decay',
  defaultWriteTier: 'defaultWriteTier', requireKey: 'requireKey',
  nose: null, beforeOpen: null,
};

let owner = null;   // the kernel keeps one brain per process, so one daemon per process runs at a time

function overridesFrom(options) {
  const out = {};
  for (const [k, v] of Object.entries(options)) {
    // A misspelt option (allowedOrigin) must not start a daemon that silently ignores it.
    if (!Object.prototype.hasOwnProperty.call(OPTIONS, k)) throw new config.ConfigError(`createDaemon: unknown option "${k}"`);
    if (OPTIONS[k] && v !== undefined) out[OPTIONS[k]] = v;
  }
  if (options.nose !== undefined) {
    if (typeof options.nose !== 'boolean') throw new config.ConfigError('createDaemon: nose is true or false');
    out.noNose = !options.nose;
  }
  if (options.beforeOpen !== undefined && typeof options.beforeOpen !== 'function') throw new config.ConfigError('createDaemon: beforeOpen is a function');
  const shape = (m) => m && typeof m.route === 'function' && Array.isArray(m.routes);
  if (options.routes !== undefined && !(Array.isArray(options.routes) && options.routes.every(shape))) {
    throw new config.ConfigError('createDaemon: routes is an array of modules, each { route(method, path, req, res, url), routes: [{ method, path }] }');
  }
  return out;
}

// A daemon in this process: { start(), stop(), port, dataDir }. start() does what the bin does (lock, ownership stamp,
// brain, embedder, listener, schedulers) but never ends the process and installs no signal handler: a refusal is a
// rejection whose `code` is ALREADY_RUNNING, LOCK_UNCONFIRMED, PORT_TAKEN, BRAIN_REFUSED or REOPEN_FAILED. stop() gives the brain and the
// lock back and puts the configuration back as it was.
function createDaemon(options = {}) {
  const overrides = overridesFrom(options);
  let running = null;
  let starting = null;
  let before = null;
  const restore = () => { config.reset(); config.configure(before); owner = null; };

  const daemon = {
    start() {
      if (starting) return starting;
      if (owner) return Promise.reject(new Error('createDaemon: a daemon is already running in this process'));
      owner = daemon;
      before = { ...config.configure() };
      starting = (async () => {
        try {
          config.configure(overrides);
          running = await boot({ beforeOpen: options.beforeOpen });
          return daemon;
        } catch (e) {
          restore();
          starting = null;
          throw e;
        }
      })();
      return starting;
    },
    async stop() {
      if (!starting) return;
      try { await starting; } catch { return; }
      const r = running;
      if (!r) return;
      running = null;
      try { await r.stop(); } finally { restore(); starting = null; }
    },
    // The live port while it runs (port 0 asks the OS for one); the configured one otherwise.
    get port() { return running ? running.port : (options.port !== undefined ? options.port : config.resolvePort()); },
    get dataDir() { return running ? running.dataDir : (options.dataDir || config.resolveDataDir()); },
  };
  return daemon;
}

module.exports = {
  createDaemon, main, config, ...lock, openBrainResilient,
  // The kernel instance the daemon uses. The kernel keeps its database in module-level state, so a host that requires
  // its own second copy talks to a brain that was never opened: a host takes the kernel from here.
  brain,
  waitForDaemon, DEFAULTS, readMigrationMarker,
  start: router.start, stop: router.stop, route: router.route, allowedOrigin, hostAllowed, importRejectReason,
  startBackfill, startDailySnapshot, stopDailySnapshot, catchUpSnapshot, startKeeper, stopKeeper, keeperIdleFor,
  HOST: config.HOST,
  get PORT() { return config.resolvePort(); },
};
