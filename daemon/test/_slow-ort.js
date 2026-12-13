'use strict';
// A stand-in for onnxruntime-node that holds its thread the way the real one does: the whole inference runs inside one
// setImmediate callback (onnxruntime-node 1.21.0, dist/backend.js). A text of over 500 tokens ends the process it runs in.
const BUSY_MS = 600;
class Tensor { constructor(type, data, dims) { this.data = data; this.dims = dims; } }
const InferenceSession = {
  create: async () => ({
    inputNames: ['input_ids', 'attention_mask', 'token_type_ids'],
    outputNames: ['last_hidden_state'],
    run: (feeds) => new Promise((resolve) => setImmediate(() => {
      const n = feeds.input_ids.dims[1];
      if (n > 500) process.exit(7);
      const until = Date.now() + BUSY_MS;
      while (Date.now() < until) { /* busy */ }
      resolve({ last_hidden_state: { data: new Float32Array(n * 768).fill(1) } });
    })),
    release: async () => {},
  }),
};
module.exports = { Tensor, InferenceSession, BUSY_MS };
