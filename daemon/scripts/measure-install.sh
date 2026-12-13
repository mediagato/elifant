#!/usr/bin/env bash
# What does a plain `npm install` of this package fetch from GitHub, and does it fail when GitHub is unreachable?
#
# Why: onnxruntime-node 1.21.0 (our one native dependency, under optionalDependencies) has its own postinstall
# (`node ./script/install`), which on Linux x64 can download GPU binaries from GitHub and throws when that fails. Nothing in
# THIS package downloads at install; this measures the dependency, in a fresh container, three ways:
#
#   A. as is                                         (GitHub reachable)
#   B. GitHub pointed at a listener that drops every connection (unreachable, and every attempt logged)
#   C. B plus ONNXRUNTIME_NODE_INSTALL_CUDA=skip     (the documented switch)
#
# For each: the install's exit code and time, whether the GPU library is on disk afterwards, how many connections the
# GitHub stand-in saw, and whether `require('onnxruntime-node')` loads after the install (so "installs" can be told from
# "installs and the embedder can still start").
#
# Run on a host with Docker (a spare machine, not a laptop): the container pulls ~220 MB of npm packages per run.
#
#   bash daemon/scripts/measure-install.sh [path-to-daemon-dir]      default: the folder above this script
#
# Prints a block to paste into the merge request. Exit 0 whatever the measurements say; exit 2 if Docker or the listener fails.
set -u
DAEMON_DIR="$(cd "${1:-$(dirname "$0")/..}" && pwd)"
IMAGE="${IMAGE:-node:22-slim}"
WORK="$(mktemp -d)"
trap 'kill "${LISTENER_PID:-0}" 2>/dev/null; rm -rf "$WORK"' EXIT

command -v docker >/dev/null || { echo "measure-install: docker is not installed here" >&2; exit 2; }

# Only what npm needs: package.json and the lockfile, never node_modules or the model.
mkdir -p "$WORK/pkg" "$WORK/out"
cp "$DAEMON_DIR/package.json" "$DAEMON_DIR/package-lock.json" "$WORK/pkg/"

# The GitHub stand-in listens on the docker bridge address (443 and 80), so a name pointed at it reaches it from a container.
BRIDGE="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')"
node "$DAEMON_DIR/scripts/measure-listener.js" "$WORK/out/github-attempts.log" "$BRIDGE" >"$WORK/out/listener.out" 2>&1 &
LISTENER_PID=$!
sleep 1
grep -q listening "$WORK/out/listener.out" || { echo "measure-install: the listener did not start: $(cat "$WORK/out/listener.out")" >&2; exit 2; }

# The hosts the install script may use for its download.
HOSTS=(github.com objects.githubusercontent.com release-assets.githubusercontent.com raw.githubusercontent.com codeload.github.com)

run_case() {  # run_case <label> <blackhole:yes|no> <env assignments...>
  local label="$1" blackhole="$2"; shift 2
  : >"$WORK/out/github-attempts.log"
  local add=() h
  if [ "$blackhole" = yes ]; then for h in "${HOSTS[@]}"; do add+=(--add-host "$h:$BRIDGE"); done; fi
  local envs=() e
  for e in "$@"; do envs+=(-e "$e"); done
  local t0 t1 rc
  t0=$(date +%s)
  docker run --rm "${add[@]}" "${envs[@]}" -v "$WORK/pkg:/src:ro" "$IMAGE" sh -c '
    set -u
    mkdir /w && cp /src/package.json /src/package-lock.json /w/ && cd /w
    npm install --no-audit --no-fund >/tmp/npm.log 2>&1; echo "npm_exit=$?"
    if ls node_modules/onnxruntime-node/bin/napi-v3/linux/x64/*cuda* >/dev/null 2>&1; then echo "gpu_library=present"; else echo "gpu_library=absent"; fi
    if node -e "require(\"onnxruntime-node\")" >/dev/null 2>&1; then echo "require_ok=yes"; else echo "require_ok=no"; fi
    echo "--- last lines of the install log ---"; tail -n 8 /tmp/npm.log
  ' >"$WORK/out/$label.txt" 2>&1
  rc=$?
  t1=$(date +%s)
  echo "== $label =="
  echo "docker_exit=$rc seconds=$((t1 - t0)) github_connections_seen=$(wc -l <"$WORK/out/github-attempts.log" | tr -d ' ')"
  cat "$WORK/out/$label.txt"
  echo
}

echo "measure-install: image $IMAGE, daemon dir $DAEMON_DIR, $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "package.json optionalDependencies: $(node -e 'console.log(JSON.stringify(require(process.argv[1]).optionalDependencies))' "$DAEMON_DIR/package.json")"
echo
run_case "A_github_reachable" no
run_case "B_github_unreachable" yes
run_case "C_unreachable_with_cuda_skip" yes ONNXRUNTIME_NODE_INSTALL_CUDA=skip
