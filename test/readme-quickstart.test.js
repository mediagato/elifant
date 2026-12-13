'use strict';
/**
 * The README Quickstart runs as written. A stranger's first act is to paste that block
 * into index.js and run it; if that fails, nothing after it is read.
 *
 * Takes the first fenced js block under "## Quickstart", writes it UNCHANGED to index.js
 * in a temp dir with the kernel resolvable from there (a symlink to this repo root, a
 * junction on win32), runs `node index.js` there, and asserts exit 0 AND the output.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');

function quickstartBlock() {
  const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
  const at = readme.search(/^## Quickstart\s*$/m);
  assert.ok(at >= 0, 'README.md has a "## Quickstart" heading');
  const rest = readme.slice(at).split('\n').slice(1);
  let inBlock = false;
  const lines = [];
  for (const line of rest) {
    if (!inBlock) {
      if (/^## /.test(line)) break; // next section reached with no js block
      if (/^```js\s*$/.test(line)) inBlock = true;
    } else {
      if (/^```\s*$/.test(line)) return lines.join('\n') + '\n';
      lines.push(line);
    }
  }
  assert.fail('no fenced js block under "## Quickstart"');
}

test('the README Quickstart block runs as written on this Node and prints what it stored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elifant-quickstart-'));
  try {
    fs.writeFileSync(path.join(dir, 'index.js'), quickstartBlock());
    const scope = path.join(dir, 'node_modules', '@mediagato');
    fs.mkdirSync(scope, { recursive: true });
    fs.symlinkSync(REPO, path.join(scope, 'elifant'), process.platform === 'win32' ? 'junction' : 'dir');

    const r = spawnSync(process.execPath, ['index.js'], { cwd: dir, encoding: 'utf8', timeout: 120000 });
    const where = `\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
    assert.equal(r.status, 0, `node index.js exited ${r.status}${where}`);
    assert.ok(r.stdout.includes('Cone 6 oxidation, 8h hold.'), `stdout holds the stored memory${where}`);
    assert.ok(r.stdout.includes('2026-08-01'), `stdout holds the stored state value${where}`);
  } finally {
    // The temp folder holds a link to the repo root. Unlink the link first, so the recursive
    // remove below can never be asked to walk into the checkout, whatever this Node and platform
    // do with a link inside a recursive remove.
    try { fs.unlinkSync(path.join(dir, 'node_modules', '@mediagato', 'elifant')); } catch {
      try { fs.rmdirSync(path.join(dir, 'node_modules', '@mediagato', 'elifant')); } catch {}   // a junction, where unlink is refused
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
