'use strict';
// The embedder's child process: owns one engine and answers { id, op, ... } with { id, value } or { id, error }.
const { createEngine } = require('./engine');

let engine = null;

// No orphan: the daemon going away, however it went, closes the channel. An inference in hand holds this thread, so the
// exit comes when it returns.
process.on('disconnect', () => process.exit(0));
const reply = (message) => { if (process.connected) process.send({ ...message, rssKb: process.resourceUsage().maxRSS }, () => {}); };

process.on('message', async ({ id, op, opts, text }) => {
  try {
    if (op === 'load') engine = createEngine({ modelFile: opts.modelFile, maxTokens: opts.maxTokens, loadOrt: () => require(opts.ortModule) });
    const e = await engine;
    reply({ id, value: op === 'embed' ? await e.embed(text) : null });
  } catch (err) {
    reply({ id, error: (err && err.message) || String(err) });
  }
});
