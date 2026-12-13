'use strict';
// Single source of truth for the bundled embedder's model identity. The model FILE is never committed (it is 137 MB):
// scripts/fetch-model.js downloads it into this folder and verifies the hash below, and scripts/assert-model.js (the
// prepack step) refuses to pack a tarball without exactly this file. Both read THIS file, so the hash cannot drift
// between "what we downloaded" and "what we verify shipped".
//
// nomic-embed-text-v1.5, int8 ONNX. int8 holds the recall win and is the smallest variant that does (q4, uint8 and fp16
// were all larger or worse).
//
// The URL is pinned to a COMMIT of the model repository, not `resolve/main`: with the hash pinned too, the first upstream
// change to `main` would otherwise break every build. The commit below was read from the `x-repo-commit` header of a HEAD
// request for the file; the same request at this commit answers `x-linked-etag` equal to SHA256 and `x-linked-size` equal
// to SIZE_BYTES (HEAD only, 2026-12-04; the 137 MB body was not downloaded when this was written).
const path = require('node:path');

const MODEL_FILENAME = 'model_nomic_int8.onnx';
const MODEL_PATH = path.join(__dirname, MODEL_FILENAME);
const REVISION = 'e9b6763023c676ca8431644204f50c2b100d9aab';
const URL = `https://huggingface.co/nomic-ai/nomic-embed-text-v1.5/resolve/${REVISION}/onnx/model_int8.onnx`;
const SHA256 = 'b4342336debaea79de872370664b0aaeb67dea4605513d00ee236ea871a81f27';
const SIZE_BYTES = 137296292;

module.exports = { MODEL_FILENAME, MODEL_PATH, REVISION, URL, SHA256, SIZE_BYTES };
