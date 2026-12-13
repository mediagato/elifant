#!/usr/bin/env node
'use strict';

const USAGE = `elifantd — the elifant daemon: owns the local brain and serves it on 127.0.0.1.

Usage: elifantd [--data-dir <dir>] [--port <n>] [--allow-origin <origin>]... [--adopt-brain] [--no-nose | --adopt-nose]
                [--require-key] [--default-write-tier <name>] [--embed-timeout <s>] [--decay]
       elifantd --init-key [--data-dir <dir>]
       elifantd --help | --version

  --data-dir <dir>        where the brain lives (env ELIFANT_DATA_DIR; default: the platform's Elifant folder)
  --port <n>              loopback port to serve on (env ELIFANT_PORT; default 11436; 0 asks the OS for a free one)
  --allow-origin <origin> a browser origin that may call the daemon, in full, e.g. chrome-extension://<id>
                          (repeatable; env ELIFANT_ALLOW_ORIGINS, comma separated). The daemon's own origin is
                          always allowed; every other origin, and the opaque origin "null", is refused.
  --adopt-brain           take over a brain this daemon did not make (no owner stamp, or another family's), and
                          record what was there in the stamp (env ELIFANT_ADOPT_BRAIN=1). Without it such a brain
                          is refused and nothing is changed.
  --init-key              write <data dir>/elifant.key (mode 0600), print its PATH (never the value) and exit.
                          It never replaces a key: exit 2 if the file exists.
  --require-key           refuse any caller that cannot prove it holds that file (env ELIFANT_REQUIRE_KEY=1).
                          No key file: exit 2.
  --default-write-tier <name>
                          the trust tier an HTTP write is stored with when it states none (env
                          ELIFANT_DEFAULT_WRITE_TIER; default tier-3-observed-external). A write states its own with
                          the body field trust_tier. An unknown name: exit 2.
  --no-nose              switch the embedder off (env ELIFANT_NOSE=off): it is never loaded, nothing is embedded,
                          nothing in the brain's vectors is changed. Saves still work; search falls back to words.
  --embed-timeout <s>     seconds the embedder may hold one embed before it is killed and counted as a death, under the
                          usual restart rules (env ELIFANT_EMBED_TIMEOUT; default 300)
  --decay                 let the brain forget: after each completed idle Keeper pass, one decay tick of the kernel
                          (env ELIFANT_DECAY=on). Off by default.
  --adopt-nose            re-embed a brain whose vectors the bundled embedder did not make (another model, vectors in
                          a brain labelled with the default model, or a brain a newer build embedded), after a
                          backup. Without it such a brain keeps its vectors and the embedder stays off for the run.
`;

const argv = process.argv.slice(2);

if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (argv.includes('--version')) {
  console.log(require('../package.json').version);
  process.exit(0);
}

// An unknown flag is an error, before any directory is created: `--datadir <dir>` (a typo)
// used to start on the default data dir, which is the keyholder's real brain.
const WITH_VALUE = new Set(['--data-dir', '--port', '--allow-origin', '--default-write-tier', '--embed-timeout']);
const BARE = new Set(['--adopt-brain', '--init-key', '--require-key', '--no-nose', '--adopt-nose', '--decay']);   // a flag with no value
for (let i = 0; i < argv.length; i++) {
  if (BARE.has(argv[i])) continue;
  const name = argv[i].split('=')[0];
  if (!WITH_VALUE.has(name)) {
    process.stderr.write(`elifantd: unknown argument "${argv[i]}"\n\n${USAGE}`);
    process.exit(2);
  }
  if (!argv[i].includes('=')) i++;          // the value after the flag is checked by config, below
}

// A value that was given and cannot be used (a bad port, a flag with nothing after it, a bad
// ELIFANT_PORT) is an error too: the daemon does not fall back to a default it was not asked for.
const config = require('../src/config');
let allowedOrigins;
let defaultWriteTier;
let embedTimeoutMs;
try {
  config.resolveDataDir();
  config.resolvePort();
  // The flag and the variable are read ONCE, here, validated, and handed to the daemon as configuration. Nothing below
  // reads them again, so a request never sees a list the keyholder did not give this process.
  allowedOrigins = config.parseAllowedOrigins();
  defaultWriteTier = config.parseDefaultWriteTier();
  embedTimeoutMs = config.resolveEmbedTimeoutMs();
} catch (e) {
  if (!(e instanceof config.ConfigError)) throw e;
  process.stderr.write(`elifantd: ${e.message}\n`);
  process.exit(2);
}
if (allowedOrigins.length > 0) config.configure({ allowedOrigins });
if (defaultWriteTier !== undefined) config.configure({ defaultWriteTier });
config.configure({ embedTimeoutSeconds: embedTimeoutMs / 1000 });

// The owner key (src/key.js). `--init-key` makes the key file and exits; it never starts the daemon and never prints the
// value. `--require-key` (or ELIFANT_REQUIRE_KEY=1) switches the check on: the key file is read ONCE, here, before anything
// else starts, and a missing one is exit 2 with a message that names --init-key.
const ownerKey = require('../src/key');
if (argv.includes('--init-key')) {
  try {
    const file = ownerKey.initKey(config.resolveDataDir());
    process.stdout.write(`${file}\n`);
    process.exit(0);
  } catch (e) {
    if (!(e instanceof ownerKey.KeyError)) throw e;
    process.stderr.write(`elifantd: ${e.message}\n`);
    process.exit(2);
  }
}
if (config.parseRequireKey()) {
  try {
    config.configure({ requireKey: true, ownerKey: ownerKey.loadKey(config.resolveDataDir()) });
  } catch (e) {
    if (!(e instanceof ownerKey.KeyError)) throw e;
    process.stderr.write(`elifantd: ${e.message}\n`);
    process.exit(2);
  }
}

const { log } = require('../src/log');
require('../src/elifantd').main().catch((e) => {
  log('[elifantd] fatal:', (e && e.stack) || e);
  process.exit(1);
});
