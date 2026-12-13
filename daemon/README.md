---
name: elifantd
type: daemon
status: pre-release
license: BSL-1.1
summary: The elifant daemon. One process owns a local memory brain and serves it over HTTP on 127.0.0.1, with an embedder bundled.
updated: 2026-12-06
verified: 2026-12-05
---

# elifantd

`elifantd` owns one local brain (a single-writer embedded database) and serves it as HTTP on `127.0.0.1`. Faces (a desktop app, a tray app, a command-line relay) do not own the memory: they connect to this process, or start it. It has no authentication and no TLS, on purpose: read [SECURITY.md](SECURITY.md) before you run it on a machine other people use.

Tested in CI on Node 22. Node 18 and Node 20 were spot-checked (nine of the test files that need no model passed on both); the model-backed tests were not run on them. `engines` says `>=18`: read that as "expected to work", not "tested".

## Run it

`@mediagato/elifantd` 0.2.0 is on npm (published 2026-12-13; it needs the kernel `@mediagato/elifant` 0.27.1 or later, which npm installs for you). Start it with `npx @mediagato/elifantd`. To run the code in this repository instead, which is what the tests and the rest of this file were run with, build it from a checkout and start it like this:

```
git clone <the elifant repository> && cd elifant
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci
cd daemon && ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci && npm run fetch-model && npm run link-kernel
node bin/elifantd.js
```

`npx @mediagato/elifantd` is the same thing. On Linux x64, set `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` for the install. The embedder's native runtime (`onnxruntime-node`) has an install script that tries to download GPU libraries from GitHub, which answers 404, and npm then silently drops the package. Without the runtime the daemon still starts, saves, and searches by words (`/health` says `embedder.ok: false` and why, and a search answers `degraded: lexical-only`), but it has no semantic search. Windows and macOS need nothing.

```
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npx @mediagato/elifantd
```

Save a memory. The write states its own trust tier (the default tier, `observed`; stating a tier above it needs the owner key, see below):

```
curl -s -X POST http://127.0.0.1:11436/memory -H 'content-type: application/json' \
  -d '{"filename":"kiln.md","content":"I fire stoneware to cone 6 in an electric kiln.","trust_tier":"tier-3-observed-external"}'
```

Search for it:

```
curl -s -X POST http://127.0.0.1:11436/memories/search -H 'content-type: application/json' \
  -d '{"query":"stoneware kiln"}'
```

The Doctor page, for a person at a browser: <http://127.0.0.1:11436/doctor>

To stop it: Ctrl+C in the terminal it runs in. A detached daemon (one a face started) has its process id in `<data dir>/elifantd.lock`.

## What it serves

Generated from the `routes` arrays the route modules export, by `scripts/route-table.js`; `test/readme-routes.test.js` fails when this table differs from the generated one. To regenerate: `node scripts/route-table.js --write README.md`. A face's own routes (`createDaemon` `routes`) are not listed here. The request and response of each route are in `spec/http-binding-v0.md` of the elifantic repository.

<!-- routes:begin -->
| Method | Path | Served by |
|---|---|---|
| GET | `/api/needs-decision` | bell.js |
| POST | `/api/needs-decision/resolve` | bell.js |
| GET | `/memories` | data.js |
| POST | `/memory` | data.js |
| POST | `/memory/score` | data.js |
| POST | `/memory/<name>/pin` | data.js |
| POST | `/memory/<name>/archive` | data.js |
| GET | `/memory/<name>` | data.js |
| DELETE | `/memory/<name>` | data.js |
| GET | `/state` | data.js |
| POST | `/state` | data.js |
| GET | `/state/<name>` | data.js |
| POST | `/state/<name>` | data.js |
| POST | `/capture` | data.js |
| GET | `/captures` | data.js |
| DELETE | `/captures` | data.js |
| GET | `/name` | data.js |
| POST | `/name` | data.js |
| GET | `/owner-names` | data.js |
| POST | `/owner-names` | data.js |
| GET | `/` | doctor.js |
| GET | `/doctor` | doctor.js |
| GET | `/health` | health.js |
| GET | `/export` | portability.js |
| POST | `/import` | portability.js |
| GET | `/efp/snapshots` | portability.js |
| POST | `/efp/snapshot` | portability.js |
| POST | `/efp/rollback` | portability.js |
| GET | `/efp/health` | portability.js |
| POST | `/embed` | search.js |
| POST | `/memories/search` | search.js |
<!-- routes:end -->

## Configuration

A value that was given and cannot be used is an error (the daemon exits 2): it never falls back to a default it was not asked for.

| Flag | Environment | What it does |
|---|---|---|
| `--data-dir <dir>` | `ELIFANT_DATA_DIR` | where the brain lives (default below) |
| `--port <n>` | `ELIFANT_PORT` | loopback port; default 11436; 0 asks the OS for a free one |
| `--allow-origin <origin>` (repeatable) | `ELIFANT_ALLOW_ORIGINS` (comma separated) | a browser origin that may call the daemon, in full |
| `--adopt-brain` | `ELIFANT_ADOPT_BRAIN=1` | take over a brain this daemon did not make |
| `--init-key` | | write the owner key file and exit |
| `--require-key` | `ELIFANT_REQUIRE_KEY=1` | refuse any caller that cannot prove it holds the owner key |
| `--default-write-tier <name>` | `ELIFANT_DEFAULT_WRITE_TIER` | the trust tier a write is stored with when it states none |
| `--no-nose` | `ELIFANT_NOSE=off` | switch the embedder off |
| `--adopt-nose` | | re-embed a brain whose vectors the bundled embedder did not make, after a backup |
| `--decay` | `ELIFANT_DECAY=on` | let the brain forget, one decay tick after each completed idle Keeper pass |
| `--embed-timeout <s>` | `ELIFANT_EMBED_TIMEOUT` | seconds the embedder may hold one embed before it is killed and counted as a death under the usual restart rules (three an hour); default 300 |
| `--help`, `--version` | | |

What the daemon deletes, and when. No memory or capture on its own, unless a host that embeds it configures retention (`createDaemon({ retention: [{ source, days }] })`); the standalone daemon has no setting for it. It does remove old copies and half-made folders: `brain.broken-*` quarantines beyond the newest two, once a fresh brain has opened after a recovery; `brain.pre-nose-*` backups beyond the new one and one earlier, at an embedder upgrade; a brain a first start left half-made, which is begun again. Snapshots are thinned by age: all from the last 7 days, then one a day to 30 days, one a week to 180 days and one a month after that. A monthly snapshot is not dropped for its age; over 200 snapshots the oldest of the last 7 days go first, and the older ones only after those.

Writes and trust tiers. A write that states no tier is stored as `observed` content on the standalone daemon; a face that embeds the daemon can set the default (`defaultWriteTier`). A writer that wants its words treated as the keyholder's sends `trust_tier` in the body. Without the owner key a local writer cannot state a tier above the default and cannot lift a row by overwriting it (a keyless overwrite of an existing row can only lower it). With `--require-key`, a request that proves the key can.

`POST /import` needs the `x-elifant` request header, and answers 403 without it. A legacy alias for the header is accepted only when a host configures one.

Delete empties the row and leaves a marker. Snapshots taken earlier keep the content for as long as they are kept (a monthly one is not dropped for its age), and rows synthesized from it are not rewritten.

### The owner key

Off by default. `elifantd --init-key` writes `<data dir>/elifant.key` (32 random bytes, stored as ONE LINE OF BASE64URL TEXT: a client decodes that line to its 32 bytes before it keys the HMAC, and a client that keys it with the file's raw bytes builds a wrong proof and is answered 401; mode 0600; it never replaces a key) and prints its path, never its value. `elifantd --require-key` then refuses every request that does not carry a proof: the headers `x-elifant-ts` (seconds since the epoch), `x-elifant-body-sha256` (the SHA-256 of the request body, the hash of nothing for a request with no body, on every request) `x-elifant-request-id` (16 random bytes as base64url, new for every request) and `x-elifant-proof` (an HMAC-SHA256, keyed by the key, over the time, the method, the path with its query, that hash and that id; the daemon verifies it before it reads any body, and takes each id once). The key itself is never sent, so a wrong daemon on the port cannot harvest it, and a proof made for one body is refused for another. The daemon proves it holds the key too: `GET /health` with an `x-elifant-nonce` header is answered with `key_proof`, which `connect()` verifies before it sends anything signed. `key_proof` shows that something holding the key answered that nonce for that brain folder; it does not show that the process on the port is that daemon, and a relay that forwards to the real one passes (SECURITY.md says what a relay gains and cannot do). The bridge `elifant-mcp` must be the version that sends a request id (a client written for daemon 0.1.0 does not, and every request of it is 401): an older bridge against this daemon fails at connect, and its message ("not this daemon's key, or the two clocks differ") is then not the true reason. A client that holds a key file for the data dir refuses a server that says no key is required unless `ELIFANT_ALLOW_KEYLESS=1`. The proof is good for 120 seconds (up to 240 when the client's clock is ahead by the full 120), so the two clocks must agree within two minutes. On requests that require a proof, the daemon answers 401 if the proof's timestamp is more than 2 seconds before the daemon started. If the client's clock is more than 2 seconds behind the daemon's, this rule blocks new requests after a restart until the daemon's uptime reaches the clock difference minus 2 seconds. A retry is a new request with a new id. A captured request cannot be sent again: SECURITY.md says what is left. It does not cover the Host header: see SECURITY.md for what that means. Pages a browser opens (`/doctor`) cannot send headers, so with the key on they answer 401; `/health` with a proof still answers in full, and without one answers the minimum. `--require-key` cannot start on a filesystem that does not keep Unix modes (WSL's `/mnt/c`, FAT, some network mounts): keep the data dir on a Linux filesystem. With or without the key, the daemon's lock is made with a hard link, so on a filesystem that has none it does not start.

## Where the data lives

`--data-dir`, then `ELIFANT_DATA_DIR`, then the platform's folder `Elifant`:

| Platform | Default |
|---|---|
| Windows | `%APPDATA%\Elifant` |
| macOS | `~/Library/Application Support/Elifant` |
| Linux | `$XDG_CONFIG_HOME/Elifant`, or `~/.config/Elifant` |

A face and a standalone daemon on one machine mount the same brain. Only one process may hold it: `<data dir>/elifantd.lock` decides which. A second starter asks the holder's `/health` (on the port the lock records) whether it holds this folder: if it does, the starter is refused as `ALREADY_RUNNING` (the command exits 0); if that cannot be confirmed (the holder is still starting, or the process in the lock is something else) it is refused as `LOCK_UNCONFIRMED` (exit 2) with the reason. A lock written before the machine last started, whose holder cannot be confirmed, is taken over. Otherwise, if no daemon is running, delete the lock file.

The ownership stamp, `<data dir>/elifant-owner.json`, says which build made a brain. A standalone daemon opens, without a flag, a brain with its own stamp, and an empty folder. It refuses a brain made by another product, or with no stamp, until you pass `--adopt-brain` (which records what was there in the stamp). A brain last opened by a newer build is refused and left untouched. A refusal does not open or change the brain. It can still create the data folder, write the log, and take over and then remove a lock that a dead process left.

## The embedder

The daemon bundles `nomic-embed-text-v1.5` (int8, 137 MB, 768 dimensions), run through `onnxruntime-node` in a child process, so the daemon keeps answering while it embeds and a crash of the embedder does not take the process that holds the brain. A child that ends is replaced after a back-off, at most three times an hour.

- One embed reads at most 2,048 tokens (`/health` carries `embedder.max_tokens`). A save result carries `embedded_tokens` and `truncated`, so a cut text is said to be cut. Embeds run one at a time; one at the cap takes about 1 GB.
- Degraded mode: the daemon starts and answers without a working embedder. `/health` says `embedder.ok: false` and why; `POST /embed` answers 503; a search with words only answers `degraded: lexical-only`; a search with a `queryEmbedding` you made works as ever.
- `--no-nose` switches the embedder off: nothing is loaded, embedded or reconciled. `--adopt-nose` re-embeds a brain whose vectors another model made, after a backup; without it such a brain keeps its vectors and the embedder stays off for the run.
- Inside an Electron host the embedder child (`fork` runs the shell's own binary there) is untested.

## Build a face on it

```js
// connect to the running daemon, or start it and wait: ./connect
const { connect, ownerKeyHeaders } = require('@mediagato/elifantd/connect');
const base = await connect({ spawn: true });          // 'http://127.0.0.1:11436'
```

`connect` resolves the daemon's base URL, or rejects. `connect` refuses a daemon that holds another folder: the rejection has `code: 'NOT_YOURS'`, names both folders, and says to start your own daemon on a free port. With the owner key on, sign each request with `ownerKeyHeaders({ method, path, body })`, `body` being the bytes you will send (omit it for a request with none).

```js
// run the daemon inside your own process, with your own routes and origin rule: createDaemon
const { createDaemon } = require('@mediagato/elifantd');
const daemon = createDaemon({ dataDir, port: 0, nose: false });
await daemon.start();            // rejects with code ALREADY_RUNNING, LOCK_UNCONFIRMED, PORT_TAKEN, BRAIN_REFUSED or REOPEN_FAILED
console.log(daemon.port);        // the live port
await daemon.stop();
```

The origin rule depends on which process owns the port: a daemon a face started applies that face's rule, a standalone one applies the strict default. `GET /health` reports `name` and `origin_policy`.

```js
// the embedder on its own: ./embed
const embed = require('@mediagato/elifantd/embed');
const vector = await embed.embedText('a note', 'document');     // 768 numbers
```

## Licence

Business Source License 1.1: `LICENSE` is the licence text, and the licence file of the kernel it runs on carries the same terms. The bundled third-party files (the embedder model, the vocabulary and tokenizer settings) are outside the Licensed Work: their notices are in `THIRD-PARTY.md`.
