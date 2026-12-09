#!/bin/bash
# scripts/nightly.sh — the unattended run: every suite in turn, each report published as it lands.
#
# Written for launchd on the shared mac mini (docs/launchd/, installed by scripts/nightly-install.sh)
# but runnable by hand. It assumes nothing about the caller's environment: launchd sources no shell
# profile, so PATH, node (nvm) and the GitHub Packages token are all resolved here.
#
# Knobs (all optional):
#   NIGHTLY_SUITES        suites to run, in order          (default: fast idexx antech-v3 zoetis antech-v6 wisdom-panel)
#   NIGHTLY_PULL          1 to force every clone in the nightly tree to origin/<branch> first (cloning
#                         any the tree lacks), 0 to test whatever is checked out where this script
#                         lives (default 1)
#   NIGHTLY_BRANCH        the branch every clone is reset to (default main). Ignored when
#                         NIGHTLY_PULL=0 (that is the "test what is here" mode).
#   NIGHTLY_GIT_URL       prefix a missing clone is fetched from, `<prefix><repo>.git`
#                         (default git@github.com:nominal-systems/ — ssh, because launchd has no
#                         credential source for https)
#   NIGHTLY_TOKEN_FILE    file holding the GitHub Packages token (default ~/.config/dmi-e2e/token),
#                         so the job can run on a token scoped to read:packages alone
#   NIGHTLY_SUITE_TIMEOUT seconds before a suite is killed  (default 2400)
#   NIGHTLY_LOG_DIR       where the dated logs go            (default ~/Library/Logs/dmi-e2e)
#   NIGHTLY_LOG_KEEP_DAYS logs older than this are pruned    (default 14)
#   HARNESS_PUBLISH_REPORT  forced to 1 unless set — publishing is the point of this script
#   GHP_TOKEN             when unset: NIGHTLY_TOKEN_FILE if present, else `gh auth token`
#
# The whole body is one brace group so bash parses it completely before running a line of it —
# the sync below may rewrite this very file mid-run.
{
set -u

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
LOG_DIR=${NIGHTLY_LOG_DIR:-$HOME/Library/Logs/dmi-e2e}
SUITES=${NIGHTLY_SUITES:-fast idexx antech-v3 zoetis antech-v6 wisdom-panel}
PULL=${NIGHTLY_PULL:-1}
BRANCH=${NIGHTLY_BRANCH:-main}
GIT_URL=${NIGHTLY_GIT_URL:-git@github.com:nominal-systems/}
TOKEN_FILE=${NIGHTLY_TOKEN_FILE:-$HOME/.config/dmi-e2e/token}
SUITE_TIMEOUT=${NIGHTLY_SUITE_TIMEOUT:-2400}
KEEP_DAYS=${NIGHTLY_LOG_KEEP_DAYS:-14}
LOCK=$LOG_DIR/nightly.lock

mkdir -p "$LOG_DIR"
LOG=$LOG_DIR/nightly-$(date +%Y%m%d-%H%M%S).log
exec >>"$LOG" 2>&1

log() { printf '[nightly %s] %s\n' "$(date '+%H:%M:%S')" "$*"; }

# --- one run at a time -------------------------------------------------------------------------
# The suites share one database and one event stream; a second run (last night's, still hung, or a
# developer's manual run) must not race this one. mkdir is atomic; a lock left by a dead process
# is stale and reclaimed.
if ! mkdir "$LOCK" 2>/dev/null; then
  other=$(cat "$LOCK/pid" 2>/dev/null || echo '?')
  if [ "$other" != '?' ] && kill -0 "$other" 2>/dev/null; then
    log "another nightly run (pid $other) is still going — skipping this one"
    exit 0
  fi
  log "reclaiming stale lock left by pid $other"
  rm -rf "$LOCK"
  mkdir "$LOCK" || exit 1
fi
echo $$ > "$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT

# --- environment launchd does not give us -------------------------------------------------------
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/Applications/Docker.app/Contents/Resources/bin"
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
  nvm use default >/dev/null 2>&1 || true
fi
export HARNESS_PUBLISH_REPORT=${HARNESS_PUBLISH_REPORT:-1}
# The token only has to read GitHub Packages (dmi-api's and the integrations' @nominal-systems
# dependencies); the checkouts are pulled over ssh. Prefer a dedicated read:packages token in
# TOKEN_FILE over the developer's full `gh` login.
token_source=env
if [ -z "${GHP_TOKEN:-}" ]; then
  if [ -s "$TOKEN_FILE" ]; then
    GHP_TOKEN=$(tr -d '[:space:]' < "$TOKEN_FILE"); token_source=$TOKEN_FILE
  else
    GHP_TOKEN=$(gh auth token 2>/dev/null || true); token_source="gh auth token"
  fi
  export GHP_TOKEN
fi

# --- Docker without its credential store ---------------------------------------------------------
# Docker Desktop's credential helper (`credsStore: "desktop"` in ~/.docker/config.json) blocks forever
# in open() when it runs under launchd with a non-Apple binary as an ancestor — node and python3
# trigger it, bash and perl do not, and an interactive terminal never does. The docker CLI consults
# it for every registry lookup, so under launchd every image build then dies resolving its base
# image with "DeadlineExceeded" (reproduced 2026-09-09, Docker Desktop 4.88.1, macOS 26). Nothing
# here needs registry credentials, so the CLI runs from a config that mirrors ~/.docker — the CLI
# plugins (compose, buildx) and contexts are looked up relative to it — minus the credential store.
docker_config_without_credstore() {
  local src=$HOME/.docker dir=$LOG_DIR/docker-config
  mkdir -p "$dir"
  for d in cli-plugins contexts; do [ -e "$src/$d" ] && ln -sfn "$src/$d" "$dir/$d"; done
  node -e '
    const fs = require("fs"); let c = {}
    try { c = JSON.parse(fs.readFileSync(process.argv[1], "utf8")) } catch {}
    delete c.credsStore; delete c.credHelpers; c.auths = {}
    fs.writeFileSync(process.argv[2], JSON.stringify(c, null, 2) + "\n")
  ' "$src/config.json" "$dir/config.json" || return 1
  export DOCKER_CONFIG=$dir
}
docker_config_without_credstore || log "could not prepare DOCKER_CONFIG — using ~/.docker as is"

log "start — root=$ROOT suites=[$SUITES] pull=$PULL branch=$BRANCH publish=$HARNESS_PUBLISH_REPORT log=$LOG"
log "node $(node -v 2>&1) at $(command -v node || echo MISSING); docker $(command -v docker || echo MISSING) config=${DOCKER_CONFIG:-~/.docker}; token $([ -n "${GHP_TOKEN:-}" ] && echo "from $token_source" || echo MISSING)"

cd "$ROOT" || exit 1

# --- Docker Desktop must be up ------------------------------------------------------------------
if ! docker info >/dev/null 2>&1; then
  log "docker daemon not responding — launching Docker Desktop"
  open -a Docker 2>/dev/null || true
  for _ in $(seq 1 36); do
    sleep 5
    docker info >/dev/null 2>&1 && break
  done
  if ! docker info >/dev/null 2>&1; then
    log "docker never came up — giving up"
    exit 1
  fi
fi

# --- the nightly tree: dedicated clones, each forced to origin/<branch> --------------------------
# An unattended run executes whatever it checks out, as this user, on this machine — so it must
# never test a developer's working tree. It runs from its own tree of clones, created by
# scripts/nightly-install.sh: this checkout's parent directory, one clone per repo under the repo's
# own name (that is what docker-compose.yml's `../<repo>` defaults and the harness's DMI_API_DIR
# default resolve to), marked by a `.dmi-e2e-nightly` file. Every night each clone is forced to
# `origin/$BRANCH` — fetch, discard local changes, reset the branch — so nothing a person does in
# the usual sibling checkouts can reach the run, and nothing left behind in the tree survives it.
# (Seven nights of red in 2026-09 came from the shared dmi-api checkout sitting, clean and in sync
# with its remote, on a topic branch that predated the fix the suite asserted.) A clone the tree
# lacks — a loop's new checkout, after a registry change — is cloned on the spot.
#
# The marker is the safety. A hard reset in somebody's working checkout would destroy their work,
# so a tree without the marker refuses to run, and so does a checkout override (DMI_*_DIR): the
# harness must resolve every checkout inside the tree this run synced. NIGHTLY_PULL=0 skips all of
# this and tests whatever is checked out, wherever this script lives.
TREE=$(dirname "$ROOT")
MARKER=$TREE/.dmi-e2e-nightly

describe() { git -C "$1" describe --always --dirty 2>/dev/null; }

# sync <repo>: the clone at $TREE/<repo>, forced to origin/$BRANCH. Fatal only when a clone is
# missing and cannot be made; past that, a fetch or checkout that fails leaves the clone as it was,
# logged, and the report's "under test" column records what actually ran.
sync() {
  local repo=$1 dir=$TREE/$1 before after
  if [ ! -d "$dir/.git" ]; then
    log "sync: cloning $GIT_URL$repo.git into $dir"
    if ! git clone --quiet "$GIT_URL$repo.git" "$dir" 2>&1; then
      log "sync: clone of $repo failed — not running"
      return 1
    fi
  fi
  before=$(git -C "$dir" rev-parse HEAD)
  if ! git -C "$dir" fetch --quiet origin "$BRANCH" 2>&1; then
    log "sync: $repo could not fetch origin/$BRANCH — testing what is checked out ($(describe "$dir") on $(git -C "$dir" rev-parse --abbrev-ref HEAD))"
    return 0
  fi
  # Discard anything local, then point the branch at what was fetched and check it out. Ignored
  # files (node_modules, dist) survive, so an unchanged lockfile costs no reinstall.
  git -C "$dir" reset --quiet --hard 2>&1 || true
  if ! git -C "$dir" checkout --quiet -B "$BRANCH" "origin/$BRANCH" 2>&1; then
    log "sync: $repo could not check out origin/$BRANCH — testing what is checked out ($(describe "$dir"))"
    return 0
  fi
  after=$(git -C "$dir" rev-parse HEAD)
  if [ "$before" = "$after" ]; then
    log "sync: $repo already at $(describe "$dir") on $BRANCH"
  else
    log "sync: $repo ${before:0:8} -> ${after:0:8} on $BRANCH"
  fi
}

# prepare <repo>: a machine-local patch applied to a clone after every sync — the place for a
# toolchain workaround this machine needs and the repo does not carry. `$TREE/patches/<repo>.sh`,
# run inside the clone, lives in the tree and never in git; the clone reads `-dirty` in the
# report's "under test" column afterwards, which is the truth. (The mac mini carried one for
# dmi-api until nominal-systems/dmi-api#368: its pinned argon2 had no darwin-arm64 binary and did
# not build against Node 24's headers on Apple clang.) A hook that changes package.json must also
# refresh the lockfile (`npm install --package-lock-only`), because the install below is `npm ci`.
prepare() {
  local repo=$1 hook=$TREE/patches/$1.sh
  [ -f "$hook" ] || return 0
  log "prepare: $repo — applying $hook"
  (cd "$TREE/$repo" && bash "$hook" > "$LOG_DIR/prepare-$repo.log" 2>&1) \
    || log "prepare: $hook failed — see $LOG_DIR/prepare-$repo.log (continuing)"
}

# install_if_needed <repo> <lockfile shasum before the sync>: `npm ci` in a clone the harness runs
# from source (this repo, dmi-api) when it has no node_modules yet or its lockfile moved. The loops'
# integration checkouts are built into images by compose and need nothing here.
install_if_needed() {
  local repo=$1 dir=$TREE/$1 lock_before=$2
  if [ ! -d "$dir/node_modules" ] || [ "$(shasum "$dir/package-lock.json" 2>/dev/null)" != "$lock_before" ]; then
    log "install: npm ci in $repo"
    # Output kept beside the run logs: a native module that stops building (argon2 has, on Apple
    # clang) would otherwise surface only as the harness's "no node_modules" one step later.
    (cd "$dir" && npm ci --no-audit --no-fund > "$LOG_DIR/npm-ci-$repo.log" 2>&1) \
      || log "install: npm ci failed in $repo — see $LOG_DIR/npm-ci-$repo.log (continuing)"
  fi
}

if [ "$PULL" = 1 ]; then
  if [ ! -f "$MARKER" ] || [ "$ROOT" != "$TREE/dmi-e2e" ]; then
    log "$ROOT is not the dmi-e2e clone of a nightly tree (expected $TREE/.dmi-e2e-nightly beside it) — refusing to reset checkouts that may be somebody's. Run scripts/nightly-install.sh to create the tree, or NIGHTLY_PULL=0 to test what is here."
    exit 1
  fi
  overrides=$(env | grep -E '^DMI_[A-Z0-9_]*_DIR=' || true)
  if [ -n "$overrides" ]; then
    log "checkout overrides are set ($(echo "$overrides" | cut -d= -f1 | tr '\n' ' ')) — a nightly tests only the clones it synced; unset them, or NIGHTLY_PULL=0"
    exit 1
  fi

  lock_before=$(shasum "$ROOT/package-lock.json" 2>/dev/null)
  sync dmi-e2e || exit 1
  prepare dmi-e2e
  install_if_needed dmi-e2e "$lock_before"

  lock_before=$(shasum "$TREE/dmi-api/package-lock.json" 2>/dev/null)
  sync dmi-api || exit 1
  prepare dmi-api
  install_if_needed dmi-api "$lock_before"

  synced=''
  for s in $SUITES; do
    [ "$s" = fast ] && continue
    # The registry (src/stacks.js, freshly synced above) owns each loop's checkouts: one line per
    # checkout, its repo name and the variable that overrides the location. A loop hosted by a
    # shared engine container lists several, and two loops may list the same one — it is synced
    # once. A suite the registry does not know stops the run here, named, rather than guessing.
    if ! checkouts=$(node "$ROOT/src/stacks.js" checkouts "$s"); then
      log "suite '$s' is not in src/stacks.js — not running"
      exit 1
    fi
    while read -r repo _; do
      case " $synced " in *" $repo "*) continue ;; esac
      synced="$synced $repo"
      sync "$repo" || exit 1
      prepare "$repo"
    done <<< "$checkouts"
  done
fi

# --- run each suite, bounded, never stopping on red ----------------------------------------------
# A suite runs in its own process group (set -m) so the watchdog can take the whole tree down —
# npm → jest → the dmi-api child — if it overruns; the compose down afterwards clears its containers.
run_suite() {
  local suite=$1 rc
  docker compose down -v --remove-orphans --timeout 0 >/dev/null 2>&1 || true
  log "== $suite: start"
  set -m
  if [ "$suite" = fast ]; then
    HARNESS_FULL_STACK=0 npm run test:harness &
  else
    HARNESS_FULL_STACK=1 HARNESS_STACK=$suite npm run test:harness &
  fi
  local pid=$!
  ( sleep "$SUITE_TIMEOUT" && kill -TERM -- -"$pid" 2>/dev/null && echo "[nightly] $suite overran ${SUITE_TIMEOUT}s — killed" ) &
  local watchdog=$!
  wait "$pid"; rc=$?
  kill "$watchdog" 2>/dev/null; wait "$watchdog" 2>/dev/null
  set +m
  log "== $suite: exit $rc"
  return $rc
}

overall=0
for s in $SUITES; do
  run_suite "$s" || overall=1
done
docker compose down -v --remove-orphans --timeout 0 >/dev/null 2>&1 || true

# --- summary -------------------------------------------------------------------------------------
log "summary:"
for s in $SUITES; do
  node -e '
    const s = process.argv[1]; let j;
    try { j = require(process.argv[2] + "/reports/" + s + "/summary.json") } catch { console.log(`  ${s}: no summary (did not complete)`); process.exit() }
    console.log(`  ${s}: ${j.success ? "PASS" : "FAIL"} ${j.passed}/${j.total} passed${j.failed ? ", " + j.failed + " failed" : ""} (${Math.round(j.durationMs / 1000)}s)`)
  ' "$s" "$ROOT"
done
log "published to ${HARNESS_REPORT_PUBLISH_DIR:-/opt/homebrew/var/www/dmi-e2e}"

find "$LOG_DIR" -name 'nightly-*.log' -mtime +"$KEEP_DAYS" -delete 2>/dev/null
log "done — overall $([ $overall = 0 ] && echo green || echo RED)"
exit $overall
}
