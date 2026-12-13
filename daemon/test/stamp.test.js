/**
 * D1c (elifantic/elifant#35): the ownership stamp. A daemon opens only a brain it may, and never empties one it cannot read.
 *
 * Against the REAL daemon (a child process), with a throwaway data dir and an ephemeral port. A refusal exits 2 and
 * changes nothing: the test hashes every file under the data dir before and after. The one exception is the daemon's own
 * log folder, which a refusal appends to (that is where the reason is kept); it is left out of the hash and said so here.
 * A hash that cannot see a change proves nothing, so the hash itself has a control.
 *
 * Run with: node --test test/stamp.test.js   (from daemon/)
 */
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const brain = require('@mediagato/elifant');
const stamp = require('../src/stamp');
const { tmp, freePort, sleep, boot, waitServe, waitExit, tail } = require('./_helpers');

const KERNEL = require('@mediagato/elifant/package.json').version;
const DAEMON = require('../package.json').version;

const kids = [];
const dirs = [];
const mk = () => { const d = tmp('elifantd-stamp-'); dirs.push(d); return d; };

after(async () => {
  for (const k of kids) { try { if (!k._exited) k.kill(); } catch {} }
  await sleep(300);
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

// A hash over every file under the data dir (paths and bytes), the daemon's own log folder left out.
function treeHash(root) {
  const h = crypto.createHash('sha256');
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const rel = path.relative(root, p);
      if (rel === 'logs') continue;
      const st = fs.statSync(p);
      if (st.isDirectory()) { h.update('d:' + rel + '\n'); walk(p); }
      else { h.update('f:' + rel + '\n'); h.update(fs.readFileSync(p)); }
    }
  };
  walk(root);
  return h.digest('hex');
}

// A brain made by the kernel library alone, as an embedder would: no stamp.
async function kernelBrain(dir, rows = ['a note']) {
  await brain.init(dir);
  for (let i = 0; i < rows.length; i++) await brain.setMemory(`n${i}.md`, rows[i], 'test');
  await brain.close();
}

const readStamp = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'elifant-owner.json'), 'utf8'));
const brokenDirs = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith('brain.broken-'));

async function runToExit(dir, extra = [], env) {
  const port = await freePort();
  const child = boot(kids, dir, port, extra);
  assert.ok(await waitExit(child, 30000), 'the daemon exited' + tail(child));
  return child;
}

test('CONTROL for the hash: it sees a changed byte, a new file and a removed file', async () => {
  const dir = mk();
  fs.mkdirSync(path.join(dir, 'brain'));
  fs.writeFileSync(path.join(dir, 'brain', 'x'), 'one');
  const base = treeHash(dir);
  fs.writeFileSync(path.join(dir, 'brain', 'x'), 'two');
  assert.notEqual(treeHash(dir), base, 'a changed byte');
  fs.writeFileSync(path.join(dir, 'brain', 'x'), 'one');
  assert.equal(treeHash(dir), base, 'and back');
  fs.writeFileSync(path.join(dir, 'brain', 'y'), '');
  assert.notEqual(treeHash(dir), base, 'a new file');
  fs.rmSync(path.join(dir, 'brain', 'y'));
  fs.rmSync(path.join(dir, 'brain', 'x'));
  assert.notEqual(treeHash(dir), base, 'a removed file');
  fs.mkdirSync(path.join(dir, 'logs'));
  fs.writeFileSync(path.join(dir, 'logs', 'l'), 'noise');
  const withLog = treeHash(dir);
  fs.writeFileSync(path.join(dir, 'logs', 'l'), 'more noise');
  assert.equal(treeHash(dir), withLog, 'the daemon\'s own log folder is the one thing left out');
});

test('a fresh directory: the stamp is written, with this family and both versions', async () => {
  const dir = mk();
  const port = await freePort();
  const child = boot(kids, dir, port);
  assert.ok(await waitServe(child, port), 'it starts' + tail(child));
  const s = readStamp(dir);
  assert.equal(s.family, 'elifantd');
  assert.equal(s.name, 'elifantd');
  assert.equal(s.daemon, DAEMON);
  assert.equal(s.kernel, KERNEL);
  // The embedder is recorded exactly when it passed its self test (the model fetched and the native runtime installed);
  // without it nothing made any vector, and the stamp claims nothing. /health says which of the two this run is.
  const { embedder } = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  assert.deepEqual(s.embed, embedder.ok ? { model: 'nomic-embed-text-v1.5', dim: 768, version: '4' } : null, JSON.stringify(embedder));
  assert.equal(s.adopted_from, null);
  assert.ok(s.created_at && s.opened_at && !Number.isNaN(Date.parse(s.created_at)));
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'written by rename: no temp file is left');
  child.kill();
  await waitExit(child);
});

test('a brain made by the kernel library alone (no stamp): exit 2, nothing changed; with --adopt-brain it opens and the stamp says what it adopted', async () => {
  const dir = mk();
  await kernelBrain(dir, ['I owe the landlord 900', 'second note']);
  const before = treeHash(dir);
  const refused = await runToExit(dir);
  assert.equal(refused._code, 2, 'exit 2' + tail(refused));
  assert.match(refused._stderr, /no owner stamp: a brain made by an earlier build or by the kernel library/);
  assert.match(refused._stderr, /--adopt-brain/);
  assert.match(refused._stderr, /--data-dir/);
  assert.equal(treeHash(dir), before, 'every file under the data dir is the same, byte for byte');
  assert.ok(!fs.existsSync(path.join(dir, 'elifant-owner.json')), 'no stamp was written');
  assert.ok(!fs.existsSync(path.join(dir, 'elifantd.lock')), 'the lock was released');
  assert.deepEqual(brokenDirs(dir), []);

  // CONTROL: the same directory with --adopt-brain opens, and nothing was lost
  const port = await freePort();
  const child = boot(kids, dir, port, ['--adopt-brain']);
  assert.ok(await waitServe(child, port), 'it opens with --adopt-brain' + tail(child));
  const s = readStamp(dir);
  assert.equal(s.family, 'elifantd');
  assert.match(s.adopted_from.found, /no owner stamp/);
  assert.equal(s.adopted_from.stamp, null);
  assert.ok(s.adopted_from.at);
  child.kill();
  await waitExit(child);
  await brain.init(dir);
  assert.equal((await brain.getMemory('n0.md')).content, 'I owe the landlord 900', 'the brain was adopted whole');
  await brain.close();
});

test('ELIFANT_ADOPT_BRAIN=1 adopts too, and --adopt-brain=1 is an unknown argument', async () => {
  const dir = mk();
  await kernelBrain(dir);
  const port = await freePort();
  const { spawn } = require('node:child_process');
  const { BIN } = require('./_helpers');
  const child = spawn(process.execPath, [BIN, '--data-dir', dir, '--port', String(port)], { env: { ...process.env, ELIFANT_ADOPT_BRAIN: '1' }, stdio: 'ignore' });
  kids.push(child);
  let exited = false; child.on('exit', () => { exited = true; });
  child._exited = false; child.on('exit', () => { child._exited = true; });
  assert.ok(await waitServe(child, port), 'it opens with the environment variable');
  assert.match(readStamp(dir).adopted_from.found, /no owner stamp/);
  child.kill();
  while (!exited) await sleep(50);

  const bad = await runToExit(mk(), ['--adopt-brain=1']);
  assert.equal(bad._code, 2);
  assert.match(bad._stderr, /unknown argument "--adopt-brain=1"/);
});

test('a stamp of another family is refused the same way, and adopted with --adopt-brain, the stamp recording whose it was', async () => {
  const dir = mk();
  await kernelBrain(dir);
  const theirs = { family: 'othershell', name: 'othershell', daemon: '9.9.9', kernel: KERNEL, embed: null, created_at: '2026-01-01T00:00:00Z', opened_at: '2026-01-02T00:00:00Z', adopted_from: null };
  stamp.writeStamp(dir, theirs);
  const before = treeHash(dir);
  const refused = await runToExit(dir);
  assert.equal(refused._code, 2, tail(refused));
  assert.match(refused._stderr, /owner stamp of another family \("othershell"\)/);
  assert.equal(treeHash(dir), before, 'nothing changed');
  assert.deepEqual(brokenDirs(dir), []);

  const port = await freePort();
  const child = boot(kids, dir, port, ['--adopt-brain']);
  assert.ok(await waitServe(child, port), 'CONTROL: adopted' + tail(child));
  const s = readStamp(dir);
  assert.equal(s.family, 'elifantd');
  assert.match(s.adopted_from.found, /another family \("othershell"\)/);
  assert.deepEqual(s.adopted_from.stamp, theirs, 'the stamp that was here is kept inside the new one');
  child.kill();
  await waitExit(child);
});

test('a stamp whose kernel is one minor higher: exit 2, no brain.broken-* folder, hash unchanged, also with --adopt-brain (control: one minor LOWER opens and is updated)', async () => {
  const dir = mk();
  await kernelBrain(dir);
  const [maj, min] = stamp.majorMinor(KERNEL);
  const base = { family: 'elifantd', name: 'elifantd', daemon: '1.0.0', embed: null, created_at: '2026-01-01T00:00:00Z', opened_at: '2026-01-02T00:00:00Z', adopted_from: null };
  stamp.writeStamp(dir, { ...base, kernel: `${maj}.${min + 1}.0` });
  const before = treeHash(dir);
  for (const extra of [[], ['--adopt-brain']]) {
    const r = await runToExit(dir, extra);
    assert.equal(r._code, 2, JSON.stringify(extra) + tail(r));
    assert.match(r._stderr, new RegExp(`last opened by a newer build \\(kernel ${maj}\\.${min + 1}\\.0`));
    assert.match(r._stderr, new RegExp(`this one is kernel ${KERNEL.replace(/\./g, '\\.')}`));
    assert.deepEqual(brokenDirs(dir), [], 'the brain was not moved aside');
    assert.equal(treeHash(dir), before, 'nothing changed ' + JSON.stringify(extra));
    assert.ok(!fs.existsSync(path.join(dir, 'elifantd.lock')), 'the lock was released');
  }

  // CONTROL: a stamp one minor LOWER opens, and is updated
  stamp.writeStamp(dir, { ...base, kernel: min > 0 ? `${maj}.${min - 1}.0` : `${maj - 1}.99.0` });
  const port = await freePort();
  const child = boot(kids, dir, port);
  assert.ok(await waitServe(child, port), 'a lower stamp opens' + tail(child));
  const s = readStamp(dir);
  assert.equal(s.kernel, KERNEL, 'the stamp now names the running kernel');
  assert.equal(s.daemon, DAEMON);
  assert.notEqual(s.opened_at, base.opened_at, 'opened_at moved');
  assert.equal(s.created_at, base.created_at, 'created_at did not');
  child.kill();
  await waitExit(child);
});

test('an unreadable stamp is a refusal, not "no stamp" (and not a fresh brain)', async () => {
  const dir = mk();
  await kernelBrain(dir);
  fs.writeFileSync(path.join(dir, 'elifant-owner.json'), '{ not json');
  const before = treeHash(dir);
  const r = await runToExit(dir, ['--adopt-brain']);
  assert.equal(r._code, 2, tail(r));
  assert.match(r._stderr, /cannot be used: it is not valid JSON/);
  assert.equal(treeHash(dir), before);
  assert.deepEqual(brokenDirs(dir), []);
});

test('a brain that passed the check and then fails to open is still quarantined, never after a refusal', async () => {
  // A stamp of this family on a brain folder that is not a brain: it passes the check, fails to open, and the
  // quarantine of openBrainResilient (unchanged) moves it aside and starts a fresh one.
  const dir = mk();
  fs.mkdirSync(path.join(dir, 'brain'));
  fs.writeFileSync(path.join(dir, 'brain', 'garbage'), 'not a postgres cluster');
  stamp.writeStamp(dir, { family: 'elifantd', name: 'elifantd', daemon: '1.0.0', kernel: KERNEL, embed: null, created_at: '2026-01-01T00:00:00Z', opened_at: '2026-01-02T00:00:00Z', adopted_from: null });
  const port = await freePort();
  const child = boot(kids, dir, port);
  assert.ok(await waitServe(child, port, 240000), 'it recovers' + tail(child));   // a failed open, then a creation (elifant#75)
  assert.equal(brokenDirs(dir).length, 1, 'the quarantine ran for a brain that passed the check');
  child.kill();
  await waitExit(child);
});

// ── the pure decision, without a process ────────────────────────────────────

test('decide(): the cases, with the controls', () => {
  const dir = mk();
  const brainDir = path.join(dir, 'brain');
  const args = { dataDir: dir, brainDir, family: 'elifantd', kernel: '0.26.1', adopt: false };
  assert.equal(stamp.decide(args).action, 'open', 'a missing brain folder is fresh');
  fs.mkdirSync(brainDir);
  assert.equal(stamp.decide(args).kind, 'fresh', 'an empty one too');
  fs.writeFileSync(path.join(brainDir, 'f'), 'x');
  assert.equal(stamp.decide(args).action, 'refuse', 'a non-empty brain with no stamp');
  assert.equal(stamp.decide({ ...args, adopt: true }).kind, 'adopt');
  stamp.writeStamp(dir, { family: 'elifantd', kernel: '0.26.0' });
  assert.equal(stamp.decide(args).kind, 'owned', 'CONTROL: its own stamp, an older patch');
  stamp.writeStamp(dir, { family: 'elifantd', kernel: '0.27.0' });
  assert.equal(stamp.decide(args).action, 'refuse', 'one minor higher');
  stamp.writeStamp(dir, { family: 'elifantd', kernel: '1.0.0' });
  assert.equal(stamp.decide({ ...args, adopt: true }).action, 'refuse', 'one major higher, adopt or not');
  stamp.writeStamp(dir, { family: 'elifantd', kernel: '0.26.9' });
  assert.equal(stamp.decide(args).kind, 'owned', 'a higher PATCH is not a newer build');
  stamp.writeStamp(dir, { family: 'elifantd' });
  assert.equal(stamp.decide(args).kind, 'owned', 'a stamp with no kernel field is not refused');
  assert.equal(stamp.majorMinor('v1.2.3-rc1')[1], 2);
  assert.equal(stamp.majorMinor('banana'), null);
});

// elifant#50: no brain/ folder, and a database beside it that the kernel's init would rename back.
for (const sibling of ['brain.old', 'brain.new']) {
  test(`only ${sibling}, no stamp: exit 2 and nothing changed; with --adopt-brain the brain comes back whole`, async () => {
    const dir = mk();
    await kernelBrain(dir, ['I owe the landlord 900']);
    fs.renameSync(path.join(dir, 'brain'), path.join(dir, sibling));
    const before = treeHash(dir);
    const refused = await runToExit(dir);
    assert.equal(refused._code, 2, 'exit 2' + tail(refused));
    assert.ok(refused._stderr.includes(path.join(dir, sibling)), 'the folder is named' + tail(refused));
    assert.match(refused._stderr, /--adopt-brain/);
    assert.equal(treeHash(dir), before, 'every file under the data dir is the same, byte for byte');
    assert.ok(!fs.existsSync(path.join(dir, 'brain')), 'nothing was moved back');

    // CONTROL: adopted, it opens and the row is there
    const port = await freePort();
    const child = boot(kids, dir, port, ['--adopt-brain']);
    assert.ok(await waitServe(child, port), 'it opens with --adopt-brain' + tail(child));
    assert.match(readStamp(dir).adopted_from.found, /no owner stamp/);
    child.kill();
    await waitExit(child);
    await brain.init(dir);
    assert.equal((await brain.getMemory('n0.md')).content, 'I owe the landlord 900');
    await brain.close();
  });
}

test('decide(): a sibling database is checked like a brain; our own stamp opens it; a sibling with no database is nothing', () => {
  const dir = mk();
  const brainDir = path.join(dir, 'brain');
  const args = { dataDir: dir, brainDir, family: 'elifantd', kernel: KERNEL, adopt: false };
  fs.mkdirSync(path.join(dir, 'brain.old'));
  assert.equal(stamp.decide(args).kind, 'fresh', 'CONTROL: an empty brain.old holds nothing to bring back');
  fs.writeFileSync(path.join(dir, 'brain.old', 'PG_VERSION'), '16');
  assert.equal(stamp.decide(args).action, 'refuse');
  fs.mkdirSync(brainDir);
  assert.equal(stamp.decide(args).action, 'refuse', 'an empty brain/ beside it changes nothing');
  stamp.writeStamp(dir, { family: 'elifantd', kernel: KERNEL });
  assert.equal(stamp.decide(args).kind, 'owned', 'CONTROL: our own interrupted rollback opens');
  stamp.writeStamp(dir, { family: 'elifantd', kernel: '999.0.0' });
  assert.equal(stamp.decide(args).action, 'refuse', 'and a newer build\'s is still refused');
});
