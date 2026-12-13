'use strict';
// scripts/link-kernel.js must remove a LINK as a link. Its target is the repo root: a removal
// that followed the link would delete the checkout (elifantic/elifant#33 item 3).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { removeTarget, linkKernel } = require('../scripts/link-kernel');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'link-kernel-'));
  const kernel = path.join(root, 'kernel');            // stands in for the repo root
  fs.mkdirSync(kernel);
  fs.writeFileSync(path.join(kernel, 'precious.txt'), 'the checkout');
  fs.mkdirSync(path.join(kernel, 'src'));
  fs.writeFileSync(path.join(kernel, 'src', 'index.js'), '// kernel');
  return { root, kernel, scope: path.join(root, 'node_modules', '@mediagato') };
}
const link = (kernel, at) => fs.symlinkSync(kernel, at, process.platform === 'win32' ? 'junction' : 'dir');

test('removing a link leaves what it points at untouched', () => {
  const { root, kernel, scope } = sandbox();
  fs.mkdirSync(scope, { recursive: true });
  const target = path.join(scope, 'elifant');
  link(kernel, target);
  assert.equal(removeTarget(target), true);
  assert.throws(() => fs.lstatSync(target), { code: 'ENOENT' }, 'the link is gone');
  assert.equal(fs.readFileSync(path.join(kernel, 'precious.txt'), 'utf8'), 'the checkout', 'the file the link pointed at is still there');
  assert.ok(fs.existsSync(path.join(kernel, 'src', 'index.js')), 'and so is its sub-directory');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a real directory (the registry copy) is removed with its content', () => {
  const { root, scope } = sandbox();
  const target = path.join(scope, 'elifant');
  fs.mkdirSync(path.join(target, 'src'), { recursive: true });
  fs.writeFileSync(path.join(target, 'src', 'index.js'), '// registry copy');
  assert.equal(removeTarget(target), true);
  assert.throws(() => fs.lstatSync(target), { code: 'ENOENT' });
  fs.rmSync(root, { recursive: true, force: true });
});

test('nothing there is not an error', () => {
  const { root, scope } = sandbox();
  assert.equal(removeTarget(path.join(scope, 'elifant')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('linkKernel run twice in a row relinks without touching the kernel', () => {
  const { root, kernel, scope } = sandbox();
  const t1 = linkKernel(scope, kernel);
  assert.equal(fs.realpathSync(t1), fs.realpathSync(kernel));
  const t2 = linkKernel(scope, kernel);                    // the second run removes a link
  assert.equal(t1, t2);
  assert.equal(fs.realpathSync(t2), fs.realpathSync(kernel));
  assert.equal(fs.readFileSync(path.join(kernel, 'precious.txt'), 'utf8'), 'the checkout');
  fs.rmSync(path.join(scope, 'elifant'));                  // unlink: do not follow
  fs.rmSync(root, { recursive: true, force: true });
});

test('a registry copy is replaced by the link', () => {
  const { root, kernel, scope } = sandbox();
  fs.mkdirSync(path.join(scope, 'elifant', 'src'), { recursive: true });
  fs.writeFileSync(path.join(scope, 'elifant', 'package.json'), '{}');
  linkKernel(scope, kernel);
  assert.equal(fs.realpathSync(path.join(scope, 'elifant')), fs.realpathSync(kernel));
  fs.rmSync(path.join(scope, 'elifant'));
  fs.rmSync(root, { recursive: true, force: true });
});
