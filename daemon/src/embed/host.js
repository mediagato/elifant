'use strict';
// Where the engine runs. startChild(): in a child process of the daemon's, so the daemon answers while it embeds
// (elifant#48), a crash or an out-of-memory kill of the embedder takes the child and not the process that holds the brain, and
// a new one can be started (onnxruntime-node loads in one thread per process lifetime, so a second worker thread never could).
// startInThread(): in this thread, for tests that stand in for onnxruntime-node through this thread's require.
//
// Both answer at once with { child, ready, embed(text), stop(reason) }: stop() works while the load is still running.
const path = require('node:path');
const { fork } = require('node:child_process');
const { createEngine } = require('./engine');

const STDERR_TAIL = 300;

function startInThread(opts) {
  const engine = createEngine({ ...opts, loadOrt: () => require(opts.ortModule) });
  let running = Promise.resolve(), stopped = null;
  return {
    child: null,
    ready: engine.then(() => {}),
    embed: (text) => {
      if (stopped) return Promise.reject(new Error(stopped));
      const run = engine.then((e) => e.embed(text));
      running = run.catch(() => {});
      return run;
    },
    // This thread cannot be interrupted: the session is released after the embed in hand.
    stop: (reason) => {
      stopped = reason;
      return Promise.all([engine, running]).then(([e]) => e.release()).catch(() => {});
    },
  };
}

// THE WATCHDOG (elifantic/elifant#58). An embed the child has not answered within embedTimeoutMs is a hang: the child is killed, the
// embed in hand and any queued are refused, and it counts as a death (onDeath, the same restart rules: back-off, three an hour). The
// load is not watched: a first load of the model is slow on a slow disk, and it has its own failure ('exited'). null or 0: no watchdog.
//
// onDeath(error) is called when a LOADED child ends without stop() having been asked for. A child that ends before it has
// loaded rejects `ready` with the same error. Either way the error carries died: true; a load the engine itself refused
// (the runtime missing, a bad model) does not.
function startChild(opts, onDeath, embedTimeoutMs) {
  const child = fork(path.join(__dirname, 'worker.js'), [], {
    execArgv: [],                                   // not the daemon's --inspect or a test runner's flags
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],     // stdout is the daemon's own; stderr is passed on and its tail kept
    serialization: 'advanced',
    windowsHide: true,
  });
  const pending = new Map();
  let next = 0, stopped = null, dead = null, loaded = false, tail = '', peakKb = 0;

  child.stderr.on('data', (d) => { tail = (tail + d).slice(-STDERR_TAIL); process.stderr.write(d); });
  // An idle child must not keep the daemon's process alive; one with a question in hand must.
  const hold = (on) => {
    const f = on ? 'ref' : 'unref';
    child[f]();
    if (child.channel) child.channel[f]();
    if (typeof child.stderr[f] === 'function') child.stderr[f]();
  };
  const failAll = (err) => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(err); }
    pending.clear();
  };
  const die = (how) => {
    if (dead) return;
    const said = tail.trim().split('\n').pop();
    dead = Object.assign(new Error(`the embedder process ended (${how})${said ? `; it said: ${said}` : ''}`), { died: true });
    failAll(dead);
    if (loaded && !stopped && onDeath) onDeath(dead);
  };

  child.on('message', ({ id, value, error, rssKb }) => {
    if (rssKb) peakKb = Math.max(peakKb, rssKb);
    const p = pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(id);
    if (!pending.size) hold(false);
    if (error === undefined) p.resolve(value); else p.reject(new Error(error));
  });
  // 'close', not 'exit': by then what it wrote to stderr has been read.
  child.on('close', (code, signal) => die(signal ? `signal ${signal}` : `exit ${code}`));
  child.on('error', (e) => { if (child.pid === undefined) die(`it did not start: ${e.message}`); });

  const ask = (message) => new Promise((resolve, reject) => {
    if (stopped) { reject(new Error(stopped)); return; }
    if (dead) { reject(dead); return; }
    const id = ++next;
    const entry = { resolve, reject, timer: null };
    // The clock runs while the child holds THIS embed, not while it waits behind another: embeds go one at a time (index.js), so a
    // queue never builds in here. A late answer after the kill finds nothing pending and is dropped.
    if (message.op === 'embed' && embedTimeoutMs > 0) {
      entry.timer = setTimeout(() => {
        if (dead || stopped || !pending.has(id)) return;
        die(`it did not answer an embed in ${embedTimeoutMs / 1000} s, so it was killed`);
        child.kill('SIGKILL');
      }, embedTimeoutMs);
      entry.timer.unref();
    }
    pending.set(id, entry);
    hold(true);
    // A send that fails means the child is going: 'close' says how.
    child.send({ ...message, id }, () => {});
  });

  const ready = ask({ op: 'load', opts }).then(() => { loaded = true; }, (e) => { stop(e.message); throw e; });

  // Kill it now, mid-embed or not: the memory goes back to the operating system. What was asked is refused with `reason`.
  function stop(reason) {
    if (stopped) return;
    stopped = reason;
    failAll(new Error(reason));
    if (!dead) { hold(true); child.kill('SIGKILL'); }
  }

  return { child, ready, embed: (text) => ask({ op: 'embed', text }), stop, peakKb: () => peakKb };
}

module.exports = { startInThread, startChild };
