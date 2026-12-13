# Security

## What this is

`elifantd` is an unauthenticated HTTP server on loopback that owns your memory. There is no TLS, no login and no multi-user separation. Anything that can send it an HTTP request from this machine can read and change the whole brain.

## What the gates stop

The daemon refuses a website you merely visit. For every request, the router runs these in this order, and a route runs only after them: the Host gate, then the host's own authorize function (a face may supply one; the standalone daemon has none), then the origin gate and the answer to a preflight, then the owner key when it is switched on, then the route. The content-type rule is not in the router: it runs inside every handler that reads a JSON body. `POST /import` takes a binary body, which a content type cannot guard, so it is protected by a required `x-elifant` header instead (403 without it). The three gates that matter most against a website:

1. **The Host gate.** A rebinding attack points a name the attacker owns at `127.0.0.1`, so the page reaches the daemon as the same origin and reads the answers. The one header that still tells it apart is `Host`, which carries the page's name and which a page cannot set. A request whose `Host` is not `127.0.0.1`, `localhost` or `[::1]` on the port the daemon is live on is refused.
2. **The origin gate.** A cross-origin page is refused (the request, not only the answer headers), unless its exact origin was added with `--allow-origin` or `ELIFANT_ALLOW_ORIGINS`. The opaque origin `null` is always refused: a sandboxed frame or a `data:` document has it, any website can make one, and reflecting it was a full read and write of the brain. A browser extension's origin is not trusted by its scheme: a hostile extension has one too. A request with no `Origin` header (curl, a relay, a native client) is let through, because a page's script cannot send one without it. One exception: a request with no `Origin` that a browser marks `Sec-Fetch-Site: cross-site` (a navigation, an image or a frame from another site, which could not read the answer but could have the browser save `/export` into Downloads) is refused.
3. **The content-type gate.** A write with a JSON body must be `application/json`. A `text/plain` form post is the usual cross-origin write that needs no preflight; this refuses it. (For `POST /import`, the required `x-elifant` header does this job: a custom header is never CORS-simple, so a cross-origin page must preflight, and a hostile origin's preflight is refused.)

The origin rule in force depends on which process owns the port: a daemon a face started applies that face's rule, a standalone daemon the strict default. `GET /health` reports `name` and `origin_policy`.

## What nothing here stops

Any program running as you can read and write everything. That is the design: access to your account already owns the brain's files, and a local HTTP server adds nothing to that. The daemon does not tighten the file mode of the data directory or the brain in it: they follow your umask and the folder above them. On a machine other people use, make the data directory private yourself.

## What loopback does not mean

Every user on the machine can reach `127.0.0.1`. So can a container on host networking, WSL2 in mirrored networking mode, and anyone holding an `ssh -L` forward. The Host gate stops a browser and nothing else, because any other client sets `Host` to whatever it likes. On a shared machine this daemon is readable and writable by the other users.

## Never

- bind it beyond loopback;
- put it behind a reverse proxy or a tunnel;
- share its network namespace with a container you do not trust.

## The optional owner key

Off by default. `elifantd --init-key` makes `<data dir>/elifant.key` (mode 0600); `elifantd --require-key` then refuses a request that does not prove it holds the key.

What it protects against: a local user who is not you, and a website, writing as the keyholder. Without the key a local writer cannot state a trust tier above the daemon's default (`observed`) and cannot lift a row by overwriting it, pinning it or merging a pair on the Bell; with the key it can.

How it works: the key is never sent. A request carries `x-elifant-ts`, `x-elifant-body-sha256` (the SHA-256 of the body, of nothing for a request with none, on every request of every method), `x-elifant-request-id` (a new random value for each request) and `x-elifant-proof`, an HMAC over the time, the method, the path with its query, that hash and that id. The daemon checks the proof with the header's hash before it reads any body, then hashes the body and compares it with the header. A wrong daemon on the port cannot harvest the key, because it never receives it. A proof is good once: the daemon takes each request id before it reads the body and refuses it afterwards, and refuses a time from before it started, so a captured request cannot be sent again, with its own body or another.

A client does send its proof to whatever answers the port, so a process that holds the port is handed one signed request. The daemon's own proof narrows that and does not remove it: `connect()` sends a fresh nonce with `GET /health`, and the daemon answers with `key_proof`, an HMAC under the key over `health`, the nonce and its brain folder. `connect()` signs nothing for a server that cannot show it. What `key_proof` shows is that something holding the key answered this nonce for this brain folder. It does not show that the process on this port is that daemon: the proof does not name the port.

- **A server that squats the port while the daemon is down** has no key to make a `key_proof` with, so it is refused before anything is signed.
- **A relay does pass the check.** A process that holds port A and forwards each request to the real daemon on port B hands back the real daemon's `key_proof`. What it gains: it reads every request body and every answer, it can forge any answer (answers carry no proof), it can drop a write and answer "saved", it can delay a request for up to 120 seconds, and it can hold a signed request back and send it once, unchanged, while the 120-second window is open. What it cannot do: make a request the client did not make that a route will run, change the method, the path, the query or the body of one a route runs, use a proof after the window, or learn the key. A proof it held back can be sent once with another body, which the daemon buffers and refuses. Capturing a request from your own loopback traffic needs the owner's own privileges; holding a port does not.

What it does not cover:

- **The Host header is not in the proof.** Single use means a proof the daemon has seen is no use to anyone. A proof it has not seen (held back by a relay, above) is good once, for up to 120 seconds, and up to 240 when the client's clock runs ahead by the full 120, so the two clocks must agree within two minutes.
- **A proof that never reached the daemon can carry any body once, and nothing caps connections.** The HMAC covers the hash the header states, not the body, and the body is read before it is compared with that hash. One held-back proof buys one read of up to 50 MB, hashed and refused. A request that fails the shape, HMAC or single-use check is 401 with `Connection: close` and its body is never read; a body larger than 50 MB is refused with 413.
- **Ids are kept in memory.** A restarted daemon refuses anything timed before it started (2 seconds of slack), so a restart does not bring old proofs back.
- **A proof is not bound to a port.** The proof names no port and the project has chosen not to add one, so a swap of the process on the port between two requests, with no failed request in between, is not detected. A client that finds the daemon gone and another server on the port asks for `key_proof` again before it signs anything.
- **A client that holds a key file refuses a server that says no key is required**, because an impostor that says so would otherwise be trusted. `connect()` and the lock-holder check answer it with the key file's path; `ELIFANT_ALLOW_KEYLESS=1` says the keyless server is meant (a daemon you started without `--require-key`).
- **It does not separate you from your own account.** A process running as the same operating-system user can read the key file and the brain folder directly. The key separates the keyholder from other local users and from websites, not from a program you run.
- Pages a browser opens cannot send headers, so `/doctor` answers 401 with the key on.
- `--require-key` cannot start on a filesystem that does not keep Unix modes (WSL's `/mnt/c`, FAT, some network mounts): the key file's mode check cannot pass there.

## Dependencies

One dependency's install script may fetch optional GPU binaries on Linux x64 (`onnxruntime-node`). `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` stops it. The daemon makes no outbound request at run time; the embedder model is bundled.

## Reporting a problem

Report a security problem by email to steve@mediagato.com, not in a public issue. Say what you ran and what happened. Do not send a real brain, a key or anyone's memories: a description is enough, and a minimal reproduction is better.
