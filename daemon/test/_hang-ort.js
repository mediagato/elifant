'use strict';
// A stand-in for onnxruntime-node whose inference never returns for a long text, the way a hung native call does: the thread is
// held for good, so only a kill from outside ends it. A text of over 500 tokens hangs; a short one takes BUSY_MS and answers.
// HANG_ORT_LOAD_MS (environment): a slow first load, as a big model on a slow disk is, which the watchdog must leave alone.
const BUSY_MS = 600;
class Tensor { constructor(type, data, dims) { this.data = data; this.dims = dims; } }
const session = {
  inputNames: ['input_ids', 'attention_mask', 'token_type_ids'],
  outputNames: ['last_hidden_state'],
  run: (feeds) => new Promise((resolve) => setImmediate(() => {
    const n = feeds.input_ids.dims[1];
    if (n > 500) for (;;) { /* hung */ }
    const until = Date.now() + BUSY_MS;
    while (Date.now() < until) { /* busy */ }
    resolve({ last_hidden_state: { data: new Float32Array(n * 768).fill(1) } });
  })),
  release: async () => {},
};
const InferenceSession = {
  create: async () => {
    const slow = Number(process.env.HANG_ORT_LOAD_MS || 0);
    if (slow) await new Promise((r) => setTimeout(r, slow));
    return session;
  },
};
module.exports = { Tensor, InferenceSession, BUSY_MS };
