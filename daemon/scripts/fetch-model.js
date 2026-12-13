#!/usr/bin/env node
'use strict';
// Fetch the bundled embedder's model (137 MB) into src/embed/, once, and verify it.
//
//   npm run fetch-model            download if absent (or present but not complete), verify the sha256
//   npm run fetch-model -- --force download again over a file whose hash differs
//
// Nothing downloads at install or at run: this is a step a person (or CI) runs on purpose. The URL, size and sha256 come
// from src/embed/model-meta.js, the one place that names the model.
//
//   - IDEMPOTENT: a file that is already there with the right size and hash is left untouched ("already present").
//   - It REFUSES a file whose hash differs: the download goes to a `.part` file, is hashed as it arrives, and only a file
//     with exactly the pinned hash is renamed into place. A mismatch deletes the `.part` and exits 1; the model path never
//     holds a wrong file because of this script. A wrong file already there is not overwritten without --force.
//   - Exit 0 on success, 1 on any failure (network, size, hash).
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const http = require('node:http');

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

// GET `url` following up to 8 redirects, streaming the body to `dest`. Resolves { bytes, sha256 }.
function download(url, dest, redirects = 8) {
  return new Promise((resolve, reject) => {
    const get = url.startsWith('https:') ? https.get : http.get;
    const req = get(url, { headers: { 'user-agent': 'elifantd-fetch-model' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('too many redirects'));
        return download(new URL(res.headers.location, url).toString(), dest, redirects - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode} from ${new URL(url).host}`)); }
      const h = crypto.createHash('sha256');
      let bytes = 0;
      const out = fs.createWriteStream(dest);
      res.on('data', (c) => { h.update(c); bytes += c.length; });
      res.on('error', reject);
      out.on('error', reject);
      out.on('finish', () => resolve({ bytes, sha256: h.digest('hex') }));
      res.pipe(out);
    });
    req.on('error', reject);
  });
}

// Returns { status: 'present' | 'fetched' } or throws. `meta` is { URL, SHA256, SIZE_BYTES, MODEL_PATH }.
async function fetchModel(meta, { force = false, log = () => {} } = {}) {
  const { URL: url, SHA256, SIZE_BYTES, MODEL_PATH } = meta;
  if (fs.existsSync(MODEL_PATH)) {
    const size = fs.statSync(MODEL_PATH).size;
    const sha = size === SIZE_BYTES ? await sha256File(MODEL_PATH) : null;
    if (sha === SHA256) { log(`already present: ${MODEL_PATH} (${size} bytes, sha256 ok)`); return { status: 'present' }; }
    if (!force) {
      throw new Error(`${MODEL_PATH} exists but is not the pinned model (size ${size}${sha ? `, sha256 ${sha}` : ''}); delete it or pass --force`);
    }
    log(`replacing ${MODEL_PATH} (--force)`);
  }
  fs.mkdirSync(require('node:path').dirname(MODEL_PATH), { recursive: true });
  const part = `${MODEL_PATH}.part`;
  log(`downloading ${url}`);
  let got;
  try { got = await download(url, part); }
  catch (e) { try { fs.unlinkSync(part); } catch {} throw e; }
  if (got.bytes !== SIZE_BYTES || got.sha256 !== SHA256) {
    try { fs.unlinkSync(part); } catch {}
    throw new Error(`the download is not the pinned model: ${got.bytes} bytes (want ${SIZE_BYTES}), sha256 ${got.sha256} (want ${SHA256}); nothing was kept`);
  }
  fs.renameSync(part, MODEL_PATH);
  log(`fetched: ${MODEL_PATH} (${got.bytes} bytes, sha256 ok)`);
  return { status: 'fetched' };
}

module.exports = { fetchModel, sha256File };

if (require.main === module) {
  fetchModel(require('../src/embed/model-meta'), { force: process.argv.includes('--force'), log: (m) => console.log(`fetch-model: ${m}`) })
    .then(() => process.exit(0), (e) => { console.error(`fetch-model: ${e.message}`); process.exit(1); });
}
