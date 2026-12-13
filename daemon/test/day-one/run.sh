#!/bin/bash
# The day-one test (elifantic/elifant#32): what a stranger does on the first day, run against the PACKED tarballs and nothing else.
#
#   run.sh               the whole run; prints a table of step, seconds and PASS/FAIL, exits 1 on any FAIL
#   run.sh --self-test   the same code with one deliberately wrong expectation (step 2); it MUST exit non-zero
#
# Input: the two tarballs `npm pack` built (the kernel at the root, the daemon in daemon/), in /tmp or named by KERNEL_TGZ and DAEMON_TGZ.
# It installs them into a fresh empty project (never `npm i -g`: a global install nests the registry's kernel under the daemon, so the
# job would test a published kernel and not the packed one), then runs what the issue lists. It uses no repo checkout: run it from /.
# Output: DAY_ONE_OUT (default /tmp/day-one-out): table.txt and elifantd.log. Needs node (>=18), tar, sh; curl is not needed (node does the requests).
#
# Environment: DAY_ONE_PORT (default 11436), DAY_ONE_OUT, KERNEL_TGZ, DAEMON_TGZ.
#
# Copyright (c) 2026 Steve Kingsley <steve@mediagato.com>
set -u
SELF_TEST=0; [ "${1:-}" = "--self-test" ] && SELF_TEST=1
PORT="${DAY_ONE_PORT:-11436}"
OUT="${DAY_ONE_OUT:-/tmp/day-one-out}"
APP=/tmp/day-one-app
BRAIN=/tmp/day-one-brain
mkdir -p "$OUT"; : > "$OUT/table.txt"; : > "$OUT/elifantd.log"
KERNEL_TGZ="${KERNEL_TGZ:-$(ls /tmp/mediagato-elifant-[0-9]*.tgz 2>/dev/null | head -n 1)}"
DAEMON_TGZ="${DAEMON_TGZ:-$(ls /tmp/mediagato-elifantd-*.tgz 2>/dev/null | head -n 1)}"
MODEL_BYTES=137296292
FAILS=0
CORE_SECONDS=0       # steps 1 to 4 together (the 120 s budget)

now() { date +%s.%N; }
secs() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.1f", b - a }'; }
# row <name> <PASS|FAIL|INFO|SKIP> <seconds> <note>
row() {
  printf '%-52s %-5s %7s  %s\n' "$1" "$2" "$3" "$4" | tee -a "$OUT/table.txt"
  [ "$2" = FAIL ] && FAILS=$((FAILS + 1))
  return 0
}
# the request helper: node's http, because fetch cannot set Host and curl is not in the slim images. Prints "<status> <content-type>" then the body.
cat > /tmp/day-one-http.js <<'JS'
const http = require('node:http');
const [method, url, ...rest] = process.argv.slice(2);
const headers = {}; let body;
for (let i = 0; i < rest.length; i++) { if (rest[i] === '-H') { const s = rest[++i]; const k = s.indexOf(':'); headers[s.slice(0, k).trim()] = s.slice(k + 1).trim(); } else if (rest[i] === '-d') body = rest[++i]; }
if (body !== undefined) { headers['content-type'] = headers['content-type'] || 'application/json'; headers['content-length'] = Buffer.byteLength(body); }
const u = new URL(url);
const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
  let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => { console.log(`${res.statusCode} ${res.headers['content-type'] || ''}`); console.log(t); });
});
req.on('error', (e) => { console.log(`000 ${e.code || e.message}`); console.log(''); });
req.setTimeout(20000, () => req.destroy(new Error('timeout')));
if (body !== undefined) req.write(body);
req.end();
JS
http() { node /tmp/day-one-http.js "$@"; }
status_of() { head -n 1 | cut -d' ' -f1; }
body_of() { tail -n +2; }
jget() { node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{try{const j=JSON.parse(s);const v=process.argv[1].split('.').reduce((a,k)=>a==null?a:a[k],j);console.log(v===undefined?'':typeof v==='object'?JSON.stringify(v):v)}catch(e){console.log('')}})" "$1"; }

DPID=""; LOCKFILE=""
# Stop the daemon the way a person does (SIGTERM). The process to signal is the one in the lock file, not `npx` (which does not pass the
# signal on to the node process it started), then npx itself; wait for both.
stop_daemon() {
  local pid=""
  [ -n "$LOCKFILE" ] && [ -f "$LOCKFILE" ] && pid=$(jget pid < "$LOCKFILE")
  [ -n "$pid" ] && kill "$pid" 2>/dev/null
  local i; for i in $(seq 1 100); do { [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; } && break; sleep 0.1; done
  [ -n "$DPID" ] && kill "$DPID" 2>/dev/null && wait "$DPID" 2>/dev/null
  DPID=""; LOCKFILE=""
}
trap 'stop_daemon' EXIT
# boot <dir> <port> <logfile> [args]: starts the installed daemon in the app, with `npx --no-install elifantd` as a stranger types it
boot() { local dir="$1" port="$2" log="$3"; shift 3; LOCKFILE="$dir/elifantd.lock"; (cd "$APP" && exec npx --no-install elifantd --data-dir "$dir" --port "$port" "$@") >> "$log" 2>&1 & DPID=$!; }
# wait_health <port> <seconds>: 0 when GET /health answers 200 within the time
wait_health() { local i; for i in $(seq 1 "$2"); do [ "$(http GET "http://127.0.0.1:$1/health" | status_of)" = 200 ] && return 0; kill -0 "$DPID" 2>/dev/null || return 1; sleep 1; done; return 1; }

echo "day-one: node $(node -v), $(uname -sm), uid $(id -u)$([ "$SELF_TEST" = 1 ] && echo ', SELF-TEST (one expectation is deliberately wrong)')" | tee -a "$OUT/table.txt"
printf '%-52s %-5s %7s  %s\n' STEP RESULT SECONDS NOTE | tee -a "$OUT/table.txt"

# ---- 0. what was packed ----------------------------------------------------------------------------------------------------------------
[ -f "$KERNEL_TGZ" ] && [ -f "$DAEMON_TGZ" ] || { row "0 the tarballs exist" FAIL 0 "kernel='$KERNEL_TGZ' daemon='$DAEMON_TGZ'"; exit 1; }
row "0 the tarballs exist" PASS 0 "$(basename "$KERNEL_TGZ") $(basename "$DAEMON_TGZ")"
t=$(now)
SIZE=$(tar -tzvf "$DAEMON_TGZ" 2>/dev/null | awk '/model_nomic_int8\.onnx$/ { print $3 }' | head -n 1)
if [ "$SIZE" = "$MODEL_BYTES" ]; then row "0 the model is in the daemon tarball" PASS "$(secs "$t" "$(now)")" "$SIZE bytes"; else row "0 the model is in the daemon tarball" FAIL "$(secs "$t" "$(now)")" "found '${SIZE:-nothing}', want $MODEL_BYTES"; fi
KVER=$(tar -xzOf "$KERNEL_TGZ" package/package.json | jget version)
DDEP=$(tar -xzOf "$DAEMON_TGZ" package/package.json | jget dependencies.@mediagato/elifant)
case "$KVER" in
  *-*) if [ "$DDEP" = "$KVER" ]; then row "0 prerelease kernel: exact dependency" PASS 0 "kernel $KVER, daemon asks $DDEP"; else row "0 prerelease kernel: exact dependency" FAIL 0 "kernel $KVER, but the daemon asks '$DDEP': a prerelease does not satisfy a range and npm would nest a second kernel"; fi ;;
  *) row "0 prerelease kernel: exact dependency" INFO 0 "not applicable: kernel $KVER is not a prerelease (daemon asks '$DDEP')" ;;
esac

# ---- 1. install, with the documented recipe -----------------------------------------------------------------------------------------------
install_into() {   # <dir> <env assignment or ''> ; the fresh empty project every time
  rm -rf "$1"; mkdir -p "$1"; (cd "$1" && npm init -y > /dev/null 2>&1 && env $2 npm i --no-fund --no-audit "$KERNEL_TGZ" "$DAEMON_TGZ" > "$1/install.log" 2>&1); return $?
}
t=$(now)
install_into "$APP" "ONNXRUNTIME_NODE_INSTALL_CUDA=skip"; RC=$?
COPIES=$(find "$APP/node_modules" -path '*node_modules/@mediagato/elifant/package.json' 2>/dev/null | wc -l)
INSTALLED=$(jget version < "$APP/node_modules/@mediagato/elifant/package.json" 2>/dev/null)
T1=$(secs "$t" "$(now)")
if [ "$RC" = 0 ] && [ "$COPIES" = 1 ] && [ "$INSTALLED" = "$KVER" ]; then row "1 install both tarballs, one kernel, the packed one" PASS "$T1" "npm exit 0, 1 copy of @mediagato/elifant, version $INSTALLED"
else row "1 install both tarballs, one kernel, the packed one" FAIL "$T1" "npm exit $RC, $COPIES copies, installed '${INSTALLED:-none}', packed $KVER (see $APP/install.log)"; fi
CORE_SECONDS=$(awk -v a="$CORE_SECONDS" -v b="$T1" 'BEGIN { print a + b }')

# ---- 2. the kernel README's Quickstart, extracted from the installed package and run as written ----------------------------------------
t=$(now)
awk '/^## Quickstart/ { q = 1; next } q && /^```js/ { c = 1; next } q && c && /^```/ { exit } q && c { print }' "$APP/node_modules/@mediagato/elifant/README.md" > "$APP/quickstart.js"
WANT="Cone 6 oxidation, 8h hold."
[ "$SELF_TEST" = 1 ] && WANT="Cone 9 reduction, never printed by the real quickstart"
QOUT=$(cd "$APP" && timeout 120 node quickstart.js 2>&1); QRC=$?
T2=$(secs "$t" "$(now)")
if [ -s "$APP/quickstart.js" ] && [ "$QRC" = 0 ] && printf '%s' "$QOUT" | grep -qF "$WANT"; then row "2 the kernel Quickstart, as written" PASS "$T2" "prints: $(printf '%s' "$QOUT" | head -n 1 | cut -c1-60)"
else row "2 the kernel Quickstart, as written" FAIL "$T2" "exit $QRC, wanted '$WANT', got: $(printf '%s' "$QOUT" | head -n 2 | tr '\n' ' ' | cut -c1-100)"; fi
CORE_SECONDS=$(awk -v a="$CORE_SECONDS" -v b="$T2" 'BEGIN { print a + b }')
if [ "$SELF_TEST" = 1 ]; then
  echo "day-one: self-test done; failures: $FAILS (the deliberately wrong expectation must be one of them)" | tee -a "$OUT/table.txt"
  [ "$FAILS" -gt 0 ] && exit 1
  echo "day-one: SELF-TEST PASSED, WHICH MEANS THE HARNESS CANNOT FAIL" | tee -a "$OUT/table.txt"; exit 0
fi

# ---- 3. the daemon, saving and searching ---------------------------------------------------------------------------------------------------------
rm -rf "$BRAIN"
t=$(now); boot "$BRAIN" "$PORT" "$OUT/elifantd.log"
# A first start on a fresh brain was measured at 21 to 42 s (and once over 180 s), so a 30 s cap would sit inside the spread and flake: the wait is
# 120 s, which the 120 s budget over steps 1 to 4 bounds anyway. It fails only on a daemon that exits or does not serve in that time; the measured
# seconds are printed, never asserted against a smaller number.
if wait_health "$PORT" 120; then
  H=$(http GET "http://127.0.0.1:$PORT/health" | body_of)
  if [ "$(printf '%s' "$H" | jget ok)" = true ] && [ "$(printf '%s' "$H" | jget embedder.ok)" = true ]; then row "3 elifantd serves, ok and embedder.ok" PASS "$(secs "$t" "$(now)")" "first start took $(secs "$t" "$(now)") s"
  else row "3 elifantd serves, ok and embedder.ok" FAIL "$(secs "$t" "$(now)")" "health: $(printf '%s' "$H" | cut -c1-200)"; fi
else row "3 elifantd serves, ok and embedder.ok" FAIL "$(secs "$t" "$(now)")" "no /health in 120 s, or the daemon exited (see elifantd.log)"; fi
T3=$(secs "$t" "$(now)"); CORE_SECONDS=$(awk -v a="$CORE_SECONDS" -v b="$T3" 'BEGIN { print a + b }')
t=$(now)
W=$(http POST "http://127.0.0.1:$PORT/memory" -d '{"filename":"kiln.md","content":"I fire stoneware to cone 6 in an electric kiln","trust_tier":"tier-3-observed-external"}')
S=$(http POST "http://127.0.0.1:$PORT/memories/search" -d '{"query":"pottery oven temperature"}')
TOP=$(printf '%s' "$S" | body_of | jget hits.0.filename)
T4=$(secs "$t" "$(now)"); CORE_SECONDS=$(awk -v a="$CORE_SECONDS" -v b="$T4" 'BEGIN { print a + b }')
if [ "$(printf '%s' "$W" | status_of)" = 200 ] && [ "$TOP" = "kiln.md" ]; then row "4 save, then search by meaning: the memory is the top hit" PASS "$T4" "'pottery oven temperature' -> $TOP"
else row "4 save, then search by meaning: the memory is the top hit" FAIL "$T4" "write $(printf '%s' "$W" | status_of), top hit '${TOP:-none}'"; fi

# ---- 5. the Doctor, and the refusals ----------------------------------------------------------------------------------------------------------------
t=$(now); D=$(http GET "http://127.0.0.1:$PORT/doctor")
if [ "$(printf '%s' "$D" | status_of)" = 200 ] && printf '%s' "$D" | head -n 1 | grep -q 'text/html'; then row "5 GET /doctor is 200 text/html" PASS "$(secs "$t" "$(now)")" ""; else row "5 GET /doctor is 200 text/html" FAIL "$(secs "$t" "$(now)")" "$(printf '%s' "$D" | head -n 1)"; fi
t=$(now); O=$(http GET "http://127.0.0.1:$PORT/memories" -H "Origin: null" | status_of)
if [ "$O" = 403 ]; then row "5 CONTROL: Origin null on GET /memories is refused" PASS "$(secs "$t" "$(now)")" "403"; else row "5 CONTROL: Origin null on GET /memories is refused" FAIL "$(secs "$t" "$(now)")" "got $O"; fi
t=$(now); HS=$(http GET "http://127.0.0.1:$PORT/health" -H "Host: evil.example:$PORT" | status_of)
if [ "$HS" = 403 ]; then row "5 CONTROL: Host evil.example is refused" PASS "$(secs "$t" "$(now)")" "403"; else row "5 CONTROL: Host evil.example is refused" FAIL "$(secs "$t" "$(now)")" "got $HS"; fi
t=$(now); (cd "$APP" && timeout 60 npx --no-install elifantd --data-dir "$BRAIN" --port "$PORT" > "$OUT/second.log" 2>&1); SRC=$?
STILL=$(http GET "http://127.0.0.1:$PORT/health" | status_of)
if [ "$SRC" = 0 ] && [ "$STILL" = 200 ]; then row "5 CONTROL: a second elifantd on the same dir exits 0, the first serves on" PASS "$(secs "$t" "$(now)")" "$(head -n 1 "$OUT/second.log" | cut -c1-80)"
else row "5 CONTROL: a second elifantd on the same dir exits 0, the first serves on" FAIL "$(secs "$t" "$(now)")" "second exit $SRC, first /health $STILL: $(head -n 2 "$OUT/second.log" | tr '\n' ' ' | cut -c1-100)"; fi

# ---- 6. stop, and the lock is gone ------------------------------------------------------------------------------------------------------------------
t=$(now); stop_daemon; sleep 1
if [ ! -e "$BRAIN/elifantd.lock" ]; then row "6 stop the daemon: the lock file is gone" PASS "$(secs "$t" "$(now)")" ""; else row "6 stop the daemon: the lock file is gone" FAIL "$(secs "$t" "$(now)")" "$(cat "$BRAIN/elifantd.lock")"; fi

# ---- 7. a brain with no ownership stamp is refused and left byte for byte alone -------------------------------------------------------------------
t=$(now); NS=/tmp/day-one-nostamp; rm -rf "$NS"; mkdir -p "$NS"
(cd "$APP" && node -e "const b=require('@mediagato/elifant');(async()=>{await b.init('$NS');await b.setMemory('mine.md','a brain some other product made');await b.close();})().catch(e=>{console.error(e);process.exit(1)})") > "$OUT/nostamp-make.log" 2>&1
hashes() { (cd "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum); }
hashes "$NS" > "$OUT/nostamp-before.txt"
(cd "$APP" && timeout 60 npx --no-install elifantd --data-dir "$NS" --port "$((PORT + 1))" > "$OUT/nostamp.log" 2>&1); NRC=$?
hashes "$NS" > "$OUT/nostamp-after.txt"
# The brain (everything under brain/) and the absence of a stamp are what "left alone" means. The daemon's own log (logs/) is not the brain: it is
# listed in the note, not asserted, so a refusal that writes a log line is not a failure and one that touches the brain is.
ALLDIFF=$(diff "$OUT/nostamp-before.txt" "$OUT/nostamp-after.txt" | grep '^[<>]' | awk '{ print $1 $3 }')
DIFFS=$(printf '%s\n' "$ALLDIFF" | grep -v '\./logs/' | tr '\n' ' ' | cut -c1-200)
OUTSIDE=$(printf '%s\n' "$ALLDIFF" | grep '\./logs/' | tr '\n' ' ' | cut -c1-100)
if [ -d "$NS/brain" ] && [ "$NRC" = 2 ] && [ -z "${DIFFS// /}" ] && [ ! -e "$NS/elifant-owner.json" ]; then row "7 a brain with no stamp: exit 2, brain and stamp untouched" PASS "$(secs "$t" "$(now)")" "no stamp written; the daemon's own log: ${OUTSIDE:-none}"
else row "7 a brain with no stamp: exit 2, brain and stamp untouched" FAIL "$(secs "$t" "$(now)")" "exit $NRC, brain dir $([ -d "$NS/brain" ] && echo made || echo MISSING), changed: ${DIFFS:-nothing}, stamp $([ -e "$NS/elifant-owner.json" ] && echo WRITTEN || echo absent)"; fi

# ---- 8. a first start killed at about 4 s, then started again: the second start serves on a whole brain (elifant#63) ------------------------------
# A first start takes 20 to 40 s, so a kill at 4 s lands inside brain creation. The daemon stamps a brain it is about to make as `creating` first,
# so the next start knows the folder is its own and begins it again; without that stamp the folder is refused (step 7). The kill is SIGKILL, which
# leaves the half-made folder as it was (no cleanup runs).
# kill_first_start <dir> <port> <log>: boots on a fresh dir, waits for the stamp to exist, then kills the daemon dead at 4 s after the boot.
kill_first_start() {
  rm -rf "$1"; : > "$3"
  local t0; t0=$(now); boot "$1" "$2" "$3"
  # wait for the stamp AND the lock: the lock names the node process, and a kill with no lock to read would only reach npx
  local i; for i in $(seq 1 150); do [ -f "$1/elifant-owner.json" ] && [ -f "$LOCKFILE" ] && break; kill -0 "$DPID" 2>/dev/null || break; sleep 0.1; done
  local el; el=$(secs "$t0" "$(now)"); awk -v e="$el" 'BEGIN { exit !(e < 4) }' && sleep "$(awk -v e="$el" 'BEGIN { printf "%.1f", 4 - e }')"
  local pid=""; [ -f "$LOCKFILE" ] && pid=$(jget pid < "$LOCKFILE")
  [ -n "$pid" ] && kill -9 "$pid" 2>/dev/null
  [ -n "$DPID" ] && kill -9 "$DPID" 2>/dev/null; wait "$DPID" 2>/dev/null
  DPID=""; LOCKFILE=""
}
# restart_serves <dir> <port> <log>: starts again on the killed dir; returns 0 only if it serves ok and embedder.ok, the stamp is final (no
# `creating`), and a memory saved there comes back as the top hit of a search. Prints what it saw in RESTART_NOTE.
RESTART_NOTE=""
restart_serves() {
  : > "$3"; boot "$1" "$2" "$3"
  if ! wait_health "$2" 120; then RESTART_NOTE="no /health in 120 s: $(tail -n 2 "$3" | tr '\n' ' ' | cut -c1-120)"; stop_daemon; return 1; fi
  local h w s top creating
  h=$(http GET "http://127.0.0.1:$2/health" | body_of)
  creating=$(jget creating < "$1/elifant-owner.json" 2>/dev/null)
  w=$(http POST "http://127.0.0.1:$2/memory" -d '{"filename":"kiln.md","content":"I fire stoneware to cone 6 in an electric kiln","trust_tier":"tier-3-observed-external"}' | status_of)
  s=$(http POST "http://127.0.0.1:$2/memories/search" -d '{"query":"pottery oven temperature"}'); top=$(printf '%s' "$s" | body_of | jget hits.0.filename)
  stop_daemon
  RESTART_NOTE="ok=$(printf '%s' "$h" | jget ok) embedder.ok=$(printf '%s' "$h" | jget embedder.ok) creating='${creating:-}' write=$w top='${top:-none}'"
  [ "$(printf '%s' "$h" | jget ok)" = true ] && [ "$(printf '%s' "$h" | jget embedder.ok)" = true ] && [ -z "$creating" ] && [ "$w" = 200 ] && [ "$top" = "kiln.md" ]
}
K1=/tmp/day-one-killed; t=$(now); kill_first_start "$K1" "$((PORT + 4))" "$OUT/killed-first.log"
KSTAMP=$(jget creating < "$K1/elifant-owner.json" 2>/dev/null)
if [ "$KSTAMP" != true ]; then row "8 first start killed at 4 s, started again: serves on a whole brain" FAIL "$(secs "$t" "$(now)")" "the killed folder's stamp does not say creating ('${KSTAMP:-no stamp}'): the kill missed brain creation, so nothing was tested"
elif restart_serves "$K1" "$((PORT + 4))" "$OUT/killed-second.log"; then row "8 first start killed at 4 s, started again: serves on a whole brain" PASS "$(secs "$t" "$(now)")" "$RESTART_NOTE"
else row "8 first start killed at 4 s, started again: serves on a whole brain" FAIL "$(secs "$t" "$(now)")" "$RESTART_NOTE"; fi
# CONTROL: the same kill, but the stamp removed, which is what a daemon without the creating stamp leaves. The same check MUST fail, or step 8 measures nothing.
# It counts only if the daemon said why: a restart that failed for any other reason (a port, a crash) proves nothing about the stamp.
K2=/tmp/day-one-killed-control; t=$(now); kill_first_start "$K2" "$((PORT + 5))" "$OUT/killed-control-first.log"; rm -f "$K2/elifant-owner.json"
if restart_serves "$K2" "$((PORT + 5))" "$OUT/killed-control-second.log"; then row "8 CONTROL: the same kill with no creating stamp does not serve" FAIL "$(secs "$t" "$(now)")" "the check passed without the stamp, so step 8 cannot fail: $RESTART_NOTE"
elif grep -qF "refusing to open the brain" "$OUT/killed-control-second.log"; then row "8 CONTROL: the same kill with no creating stamp does not serve" PASS "$(secs "$t" "$(now)")" "refused as it must: $(grep -F 'refusing to open the brain' "$OUT/killed-control-second.log" | head -n 1 | cut -c1-100)"
else row "8 CONTROL: the same kill with no creating stamp does not serve" FAIL "$(secs "$t" "$(now)")" "the restart failed, but not with 'refusing to open the brain', so the stamp is not what stopped it: $RESTART_NOTE"; fi

# ---- 9. MEASURED, not failing: the install without the documented recipe, and with GitHub unreachable --------------------------------------------
plain_install_report() {   # <label> <dir> <port>
  local label="$1" dir="$2" port="$3" t; t=$(now)
  install_into "$dir" ""; local rc=$?
  local loads; loads=$(cd "$dir" && node -e "try{require('onnxruntime-node');console.log('loads')}catch(e){console.log('does not load: '+String(e.message).split('\n')[0].slice(0,70))}" 2>&1)
  rm -rf /tmp/day-one-plain-brain; : > "$OUT/plain.log"; APP_SAVE="$APP"; APP="$dir"
  boot /tmp/day-one-plain-brain "$port" "$OUT/plain.log"
  local emb="no /health"
  if wait_health "$port" 60; then local h; h=$(http GET "http://127.0.0.1:$port/health" | body_of); emb="embedder.ok=$(printf '%s' "$h" | jget embedder.ok) $(printf '%s' "$h" | jget embedder.error | cut -c1-70)"; fi
  stop_daemon; APP="$APP_SAVE"
  row "9 $label" INFO "$(secs "$t" "$(now)")" "npm exit $rc; onnxruntime-node $loads; $emb"
}
plain_install_report "install WITHOUT ONNXRUNTIME_NODE_INSTALL_CUDA=skip" /tmp/day-one-plain "$((PORT + 2))"
if [ "$(id -u)" = 0 ] && [ -w /etc/hosts ]; then
  cp /etc/hosts /tmp/day-one-hosts.bak; echo "127.0.0.1 github.com objects.githubusercontent.com release-assets.githubusercontent.com" >> /etc/hosts
  plain_install_report "install WITHOUT the variable, github.com unreachable" /tmp/day-one-nogithub "$((PORT + 3))"
  cp /tmp/day-one-hosts.bak /etc/hosts
else row "9 install with github.com unreachable" SKIP 0 "not run: needs root to edit /etc/hosts (uid $(id -u)); CI runs it as root"; fi

# ---- the verdict ---------------------------------------------------------------------------------------------------------------------------------------------
if awk -v s="$CORE_SECONDS" 'BEGIN { exit !(s > 120) }'; then row "steps 1 to 4 together" FAIL "$CORE_SECONDS" "over the 120 s budget"; else row "steps 1 to 4 together" PASS "$CORE_SECONDS" "within the 120 s budget"; fi
echo "day-one: $FAILS failed" | tee -a "$OUT/table.txt"
[ "$FAILS" = 0 ]
