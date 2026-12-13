#!/usr/bin/env node
/**
 * Replace daemon/node_modules/@mediagato/elifant with a link to the kernel at this
 * repo's root (a junction on win32), so the daemon's tests always run against the
 * kernel in this repo and never the copy the registry served to `npm ci`.
 *
 * Run: npm run link-kernel   (from daemon/, after npm ci)
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..', '..');

// Remove what is at `target`, whatever it is, WITHOUT ever following a link into what it points
// at (here that is the repo root: a recursive remove that followed it would delete the checkout).
// Do not rely on what a recursive remove does with a link on any one Node version or platform:
// when lstat says link, remove the link itself (unlink, or a non-recursive rmdir where unlink is
// refused, as a junction can be); only a real directory is removed recursively.
function removeTarget(target) {
  let st;
  try { st = fs.lstatSync(target); } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
  if (st.isSymbolicLink()) {
    try { fs.unlinkSync(target); } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EISDIR' && e.code !== 'EACCES') throw e;
      fs.rmdirSync(target);                       // non-recursive: removes a junction, refuses a directory with content
    }
    return true;
  }
  fs.rmSync(target, { recursive: true, force: true });   // a real directory: the registry copy
  return true;
}

function linkKernel(scopeDir = path.join(__dirname, '..', 'node_modules', '@mediagato'), root = repoRoot) {
  const target = path.join(scopeDir, 'elifant');
  fs.mkdirSync(scopeDir, { recursive: true });
  removeTarget(target);
  fs.symlinkSync(root, target, process.platform === 'win32' ? 'junction' : 'dir');
  return target;
}

if (require.main === module) {
  console.log(`linked ${linkKernel()} -> ${repoRoot}`);
}

module.exports = { removeTarget, linkKernel };
