'use strict';
// Are two paths the same folder, the way the platform compares folders: resolved, no trailing separator, case-folded on Windows
// and macOS (their file systems ignore case by default) and not elsewhere. `platform` is for tests.
//
// Copyright (c) 2026 Steve Kingsley <steve@mediagato.com>
const path = require('node:path');

function foldFolder(p, platform = process.platform) {
  let r = path.resolve(p);
  if (r.length > path.parse(r).root.length) r = r.replace(/[\\/]+$/, '');
  return platform === 'win32' || platform === 'darwin' ? r.toLowerCase() : r;
}

const sameFolder = (a, b, platform) => foldFolder(a, platform) === foldFolder(b, platform);

module.exports = { foldFolder, sameFolder };
