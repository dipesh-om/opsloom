#!/usr/bin/env bash
# Page audit on a clean machine (the hosted CI job; also runnable locally): builds the T1 snapshot, restores it into a fresh stack, starts the
# server and the builder/ops/admin apps on the stack's own ports, runs `npm run audit:ui`, and tears everything down by PID.
# Needs docker, node >= 24 and `npm ci` done. T1 is fictional seed data, so nothing real is read or written.
#   scripts/ui-audit/ci.sh [<3-digit port base, default 571>] [--tier t1]   (the PR job and the nightly job both audit the T1 core stack)
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$PWD"
name="${STACK_DIR_NAME:-$(basename "$root")}" # CI gives each runner its own project (stack.mjs and snapshot.mjs read the same variable)
base=571; tier=t1
while [ $# -gt 0 ]; do
  case "$1" in
    --tier) tier="${2:-}"; shift 2 ;;
    --tier=*) tier="${1#--tier=}"; shift ;;
    [0-9][0-9][0-9]) base="$1"; shift ;;
    *) echo "usage: $0 [<3-digit port base>] [--tier t1]" >&2; exit 2 ;;
  esac
done
case "$tier" in t1) ;; *) echo "--tier must be t1, got '$tier'" >&2; exit 2 ;; esac
run="$root/.test-results/ui-audit"
mkdir -p "$run"
pids=()
ports=()
cleanup() {
  rc=$?
  # a failed run: the job log should say which request a Next app answered with a 5xx (the app logs are not uploaded), at most 40 lines per log
  if [ "$rc" -ne 0 ]; then
    for l in builder ops admin server; do
      grep -E ' (GET|POST|PUT|PATCH|DELETE|HEAD) [^ ]+ 5[0-9][0-9] in ' "$run/$l.log" 2>/dev/null | tail -40 | sed "s/^/[$l 5xx] /" || true
    done
  fi
  for p in ${pids[@]+"${pids[@]}"}; do
    # only processes this script started: check the cwd is inside this checkout before stopping the group
    case "$(readlink "/proc/$p/cwd" 2>/dev/null || true)" in "$root"*) kill -- "-$p" 2>/dev/null || kill "$p" 2>/dev/null || true ;; esac
  done
  # next dev puts its server in a group of its own: stop whatever still listens on this stack's ports, again only if its cwd is in this checkout
  for port in ${ports[@]+"${ports[@]}"}; do
    for p in $(ss -ltnp "sport = :$port" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2); do
      case "$(readlink "/proc/$p/cwd" 2>/dev/null || true)" in "$root"*) kill "$p" 2>/dev/null || true ;; esac
    done
  done
  node scripts/stack.mjs down "$name" "$base" >/dev/null 2>&1 || true
  store_prune
  # the failure-log step of the job keeps these files: say where they are
  [ "$rc" -eq 0 ] || echo "page audit: failed (exit $rc); service logs (server, apps, mocks) are in $run" >&2
}
trap cleanup EXIT

# The shared snapshot store (SNAPSHOT_STORE=shared, T1 only; see scripts/ci/snapshot-store.mjs): jobs of every runner reuse one snapshot per key.
# This script holds a SHARED flock on the store while it runs; the prune takes the EXCLUSIVE lock without waiting, so it only runs when nobody reads.
store_lock=""; store_key=""
store_prune() {
  [ -n "$store_lock" ] || return 0
  exec 9>&- || true
  # only a job that writes the store (main) prunes it; a PR's run directory is swept by age instead
  [ "${SEED_CACHE_DIR:-}" = "$(dirname "$store_lock")" ] || return 0
  node scripts/ci/snapshot-store.mjs seal "$tier" "$store_key" || true # main's snapshot files become read-only
  ( flock -x -n 8 && node scripts/ci/snapshot-store.mjs prune "$tier" "$store_key" ) 8>>"$store_lock" || true
}

# the stack's ports must be free: a leftover server from an earlier run would answer instead of the one started here
for port in $((base * 100 + 1)) $((base * 100 + 2)) $((base * 100 + 3)) $((base * 100 + 5)); do
  if (echo >"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then echo "port $port is already in use: stop whatever listens there (not this script's job to guess)" >&2; exit 1; fi
done

# 1. the T1 snapshot for this commit (resets its own stack, seeds core, dumps; ~30 s), then a fresh stack restored from it
if [ "${SNAPSHOT_STORE:-}" = shared ] && [ "$tier" = t1 ]; then
  store_key="$(node scripts/snapshot.mjs key t1)"
  eval "$(node scripts/ci/snapshot-store.mjs env t1 "$store_key" | sed 's/^/export /')"
  if [ -n "${SNAPSHOT_STORE_LOCK:-}" ]; then store_lock="$SNAPSHOT_STORE_LOCK"; exec 9>>"$store_lock"; flock -s 9; fi
fi
node scripts/snapshot.mjs build "$tier" --base "$base"
node scripts/stack.mjs reset "$name" "$base" --tier "$tier" --with mail,mocks
set -a; . ./.env.stack; set +a

builder="http://127.0.0.1:$BUILDER_PORT"; ops="http://127.0.0.1:$OPS_PORT"; platform="http://127.0.0.1:$PORT"
admin_port=$((base * 100 + 5)); admin="http://127.0.0.1:$admin_port"
export BUILDER_URL="$builder" OPS_URL="$ops" ADMIN_URL="$admin" PLATFORM_URL="$platform" SERVER_URL="$platform"
export NEXT_PUBLIC_PLATFORM_URL="$platform" NEXT_PUBLIC_BUILDER_URL="$builder" NEXT_PUBLIC_OPS_URL="$ops" NEXT_PUBLIC_ADMIN_URL="$admin"

# Next/Turbopack dev servers open far more files than the usual 1024 soft limit when several stacks build at once: the builder died with "Too many open files (os error 24)"
# (wb#841 run 45689518557, e2e-core 1/3). Raise the soft limit to the hard one (a shell builtin, no sudo) and print both, so the effective numbers are in the log.
nofile_hard="$(ulimit -Hn)"
ulimit -Sn "$nofile_hard" 2>/dev/null || ulimit -Sn 1048576 2>/dev/null || true
echo "open-file limit: soft $(ulimit -Sn), hard $nofile_hard"
if [ "$nofile_hard" != unlimited ] && [ "$nofile_hard" -lt 65536 ]; then echo "::warning::hard open-file limit is $nofile_hard (< 65536): raise LimitNOFILE of the runner service"; fi

# 2. the server and the three apps (each in its own process group, logs under .test-results/ui-audit)
# APP_MODE=prod (the e2e-core job): `next build` with THIS stack's URLs (NEXT_PUBLIC_* are inlined at build time), then `next start`: no per-route compile on the first request.
# Default dev: `next dev` (the page audit, local runs, and the specs that need a development build: the "script tag" ones).
app_mode="${APP_MODE:-dev}"
case "$app_mode" in dev|prod) ;; *) echo "APP_MODE must be dev or prod, got '$app_mode'" >&2; exit 2 ;; esac
export E2E_APP_MODE="$app_mode"
if [ "$app_mode" = prod ]; then
  # NEXT_CACHE_DIR (default: ~/ci-cache/next/<runner name>): a per-runner directory (one job at a time, so one writer) that keeps each app's .next/cache between runs, under a key of the lockfile and node version
  NEXT_CACHE_DIR="${NEXT_CACHE_DIR:-$HOME/ci-cache/next/${RUNNER_NAME:-local}}"
  cache_key=""
  if [ -n "$NEXT_CACHE_DIR" ]; then
    cache_key="$(cat package-lock.json | sha256sum | cut -c1-16)-$(node -p process.versions.node)"
    mkdir -p "$NEXT_CACHE_DIR/$cache_key"
    # only the two newest keys stay
    ls -1t "$NEXT_CACHE_DIR" | tail -n +3 | while read -r old; do rm -rf "${NEXT_CACHE_DIR:?}/$old"; done
    # size cap: a key grows with every run (about 510 MB after 4 runs); past 2 GB start it again (a cold build is about 2 minutes)
    if [ "$(du -sm "$NEXT_CACHE_DIR/$cache_key" | cut -f1)" -gt 2048 ]; then rm -rf "${NEXT_CACHE_DIR:?}/$cache_key"; mkdir -p "$NEXT_CACHE_DIR/$cache_key"; fi
  fi
  t_build=$SECONDS; bpids=()
  for app in builder ops admin; do
    if [ -n "$cache_key" ]; then scripts/ci/link-next-cache.sh "$NEXT_CACHE_DIR/$cache_key/$app" "apps/$app/.next/cache"; fi
    (cd "apps/$app" && exec npx next build >"$run/$app-build.log" 2>&1) & bpids+=($!)
  done
  for i in 0 1 2; do
    wait "${bpids[$i]}" || { app=$(echo builder ops admin | cut -d' ' -f$((i + 1))); echo "next build of apps/$app failed; the end of its log:" >&2; tail -n 40 "$run/$app-build.log" >&2; exit 1; }
  done
  echo "app_build_seconds=$((SECONDS - t_build))"
fi
(cd apps/server && NODE_ENV=development PORT="$PORT" setsid npx nest start >"$run/server.log" 2>&1 & echo $! >"$run/server.pid")
for spec in "builder:$BUILDER_PORT" "ops:$OPS_PORT" "admin:$admin_port"; do
  app="${spec%%:*}"; port="${spec##*:}"
  if [ "$app_mode" = prod ]; then cmd=start; else cmd=dev; fi
  (cd "apps/$app" && setsid npx next "$cmd" -H 127.0.0.1 -p "$port" >"$run/$app.log" 2>&1 & echo $! >"$run/$app.pid")
done
# the mock upstream (scripts/mocks): the e2e suites need it (AUDIT_SCRIPT=test:e2e:core), the audit ignores it
(ENABLE_MOCK_APIS=true MOCKS_PORT="$MOCKS_PORT" setsid node scripts/mocks/server.mjs >"$run/mocks.log" 2>&1 & echo $! >"$run/mocks.pid")
for f in "$run"/*.pid; do pids+=("$(cat "$f")"); done
ports=("$PORT" "$BUILDER_PORT" "$OPS_PORT" "$admin_port" "$MOCKS_PORT")
names=(server builder ops admin mocks)
# Readiness, not a fixed wait: a service is up when its port accepts a connection, and it is given up on only when its process has exited (fail at
# once) or one shared ceiling runs out. On a loaded runner (load 50-90) a cold next dev took longer than the old fixed 180 s; the ceiling is far
# above any healthy start (START_BUDGET_S, default 900) and only bounds a start that is truly stuck. The error names the service and prints its log tail.
start_deadline=$((SECONDS + ${START_BUDGET_S:-900}))
for i in "${!ports[@]}"; do
  port="${ports[$i]}"; svc="${names[$i]}"; pid="$(cat "$run/$svc.pid" 2>/dev/null || true)"
  until (echo >"/dev/tcp/127.0.0.1/$port") 2>/dev/null; do
    why=""
    if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null && ! ss -ltn "sport = :$port" 2>/dev/null | grep -q LISTEN; then why="its process (pid $pid) exited"; fi
    if [ -n "$why" ] && grep -qiE 'EMFILE|Too many open files' "$run/$svc.log" 2>/dev/null; then why="$why with EMFILE (Too many open files): the open-file limit is too low (now soft $(ulimit -Sn), hard $(ulimit -Hn))"; fi
    [ -z "$why" ] && [ "$SECONDS" -ge "$start_deadline" ] && why="still not listening after ${START_BUDGET_S:-900} s"
    if [ -n "$why" ]; then
      echo "nothing is listening on $port ($svc): $why" >&2
      echo "--- $svc.log (last 30 lines) ---" >&2; { tail -n 30 "$run/$svc.log" 2>/dev/null || true; } | sed -E -e 's#(://[^:/@ ]*:)[^@ /]*@#\1***@#' -e 's/(Bearer +)[^ ]+/\1***/I' -e 's/((secret|token|password|passwd|api[_-]?key|authorization|cookie)[A-Za-z0-9_.-]*["'"'"']?[=:] *).*/\1***/I' >&2
      exit 1
    fi
    sleep 2
  done
done

# 2a. an open port is not an answering API: Nest accepts connections before its routes are mounted, and `docs:openapi` below is a single `curl -sf` (wb#841's page-audit
# failed on it 8 s after the stack came up). Wait for the OpenAPI document itself to answer 200, under the same shared ceiling; say what was last seen when it does not.
until code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$platform/v1/openapi.json" 2>/dev/null || true)"; [ "$code" = "200" ]; do
  if [ "$SECONDS" -ge "$start_deadline" ]; then
    echo "$platform/v1/openapi.json still does not answer 200 after ${START_BUDGET_S:-900} s (last status: ${code:-none})" >&2
    echo "--- server.log (last 30 lines) ---" >&2; { tail -n 30 "$run/server.log" 2>/dev/null || true; } | sed -E -e 's#(://[^:/@ ]*:)[^@ /]*@#\1***@#' -e 's/(Bearer +)[^ ]+/\1***/I' -e 's/((secret|token|password|passwd|api[_-]?key|authorization|cookie)[A-Za-z0-9_.-]*["'"'"']?[=:] *).*/\1***/I' >&2
    exit 1
  fi
  sleep 2
done

# 2b. the REST reference and the feature docs' /v1 coverage against this server's OpenAPI (once scripts/docs/reference.mjs has merged); a mismatch fails the job
# DOCS_STEPS=0 skips it (the e2e-core slices after the first: the check is the same in every slice, and no spec reads its output: the specs fetch /v1/openapi.json from the server)
if [ "${DOCS_STEPS:-1}" = 1 ] && [ -f scripts/docs/reference.mjs ]; then
  npm run docs:openapi
  node scripts/docs/reference.mjs --check --only api --openapi .test-results/openapi.json
  npm run docs:check:api
fi

# next dev compiles a page on its first request: warm the apps the e2e readiness check (3 s per request) probes, and the admin the audit signs in to (a production start answers at once)
for u in "$builder/login" "$ops/login" "$admin/login"; do curl -s -o /dev/null --max-time 170 "$u" || true; done

# 3. the audit (exit 1: new problems or a missing page; exit 2: the crawl itself failed)
# AUDIT_ARGS is appended to that script (e.g. --shard=1/3 for the e2e); AUDIT_SCRIPT=audit:ui:update rewrites baseline.json from this machine's run (review the diff); AUDIT_SCRIPT=test:e2e:core runs the @core e2e on this same stack (platform-tests.yml)
E2E_WARM=1 E2E_CLEAR_RATE_LIMITS=1 E2E_TIER="$tier" npm run "${AUDIT_SCRIPT:-audit:ui}" ${AUDIT_ARGS:+-- $AUDIT_ARGS}
