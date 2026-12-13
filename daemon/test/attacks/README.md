# Attack scripts for the daemon's request gates

Neither file is run by `npm test` (their names do not end in `.test.js`). They are for a person, and for the day-one CI job (slice D8).

- `attacks.js`: raw HTTP requests against a RUNNING daemon, one line per case, each with what the contract expects. It includes positive controls that must be allowed, so a daemon that refuses everything cannot look secure. Exits 1 when any line is FAIL.

      elifantd --data-dir "$(mktemp -d)" --port 11500 --allow-origin chrome-extension://abcdefghijklmnopabcdefghijklmnop
      node daemon/test/attacks/attacks.js http://127.0.0.1:11500 chrome-extension://abcdefghijklmnopabcdefghijklmnop

  The owner-key cases run against a daemon started with the key on, and only they run then:

      D="$(mktemp -d)"; elifantd --init-key --data-dir "$D"; elifantd --require-key --data-dir "$D" --port 11501
      node daemon/test/attacks/attacks.js http://127.0.0.1:11501 --key-file "$D/elifant.key"

- `split-utf8-repro.js`: shows that a JSON body reader that does `buf += chunk` corrupts a multi-byte character split across two network chunks, and that collecting Buffers and decoding once does not. It prints both results.

Written by a cold security read of slice D2 (2026-12-04); run on a fresh container against the D2 branch: 100 PASS, 2 FAIL (a bad percent escape in a name answered 500).
