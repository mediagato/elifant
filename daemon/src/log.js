'use strict';
// File logger. The daemon runs detached (its stdio is ignored by the parent), so console
// output goes nowhere — tee everything to <dataDir>/logs/elifantd.log so a headless
// daemon is actually debuggable. stderr too, for terminal runs.
// (Split out of elifantd.js so the lock and open modules can share it.)
const fs = require('node:fs');
const path = require('node:path');

let _logStream = null;

function openLogFile(dataDir) {
  try {
    const logDir = path.join(dataDir, 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    _logStream = fs.createWriteStream(path.join(logDir, 'elifantd.log'), { flags: 'a' });
  } catch {}
}

function closeLogFile() {
  const s = _logStream;
  _logStream = null;
  return new Promise((resolve) => { if (s) s.end(resolve); else resolve(); });
}

function log(...args) {
  const parts = args.map((a) => {
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  });
  const line = `[${new Date().toISOString()}] ${parts.join(' ')}\n`;
  try { process.stderr.write(line); } catch {}
  try { if (_logStream) _logStream.write(line); } catch {}
}

module.exports = { log, openLogFile, closeLogFile };
