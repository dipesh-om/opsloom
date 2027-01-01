#!/usr/bin/env bash
# Runs the visual suite inside the pinned Playwright image so fonts/rasterisation match the committed baselines.
# Usage: visual/docker.sh test|update   (run from anywhere; build storybook first: npm run build-storybook -w @wb/ui)
# `update` prunes __screenshots__, rewrites stories.manifest.json from the built index, then regenerates every baseline.
set -euo pipefail
mode="${1:-test}"
[ "$mode" = test ] || [ "$mode" = update ] || { echo "usage: $0 test|update" >&2; exit 2; }
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
[ -d "$repo/node_modules/@playwright/test" ] || { echo "node_modules/@playwright/test missing in $repo: install dependencies first" >&2; exit 1; }
version="$(cd "$repo" && node -p "require('./node_modules/@playwright/test/package.json').version")"
image="mcr.microsoft.com/playwright:v${version}-noble"
# IMAGE pins the digest (see README); a pin recorded for another Playwright version is an error, never a silent fallback to the floating tag.
if [ -s "$here/IMAGE" ]; then
  pinned="$(tr -d '[:space:]' < "$here/IMAGE")"
  case "$pinned" in "mcr.microsoft.com/playwright:v${version}-noble@sha256:"*) image="$pinned" ;; *) echo "visual/IMAGE does not match Playwright $version: re-pin it (see README) instead of running an unpinned image" >&2; exit 1 ;; esac
fi
extra=()
if [ "$mode" = update ]; then
  extra=(--update-snapshots)
  rm -rf "$here/__screenshots__"
  node "$here/write-manifest.mjs"
fi
docker_bin=(docker); docker ps >/dev/null 2>&1 || docker_bin=(sudo -n docker)
# Rootless Docker maps `--user <host uid>` to a sub-uid that cannot write the bind-mounted checkout; root inside a rootless container is the host user.
user="$(id -u):$(id -g)"
case "$("${docker_bin[@]}" info --format '{{.SecurityOptions}}' 2>/dev/null || true)" in *rootless*) user="0:0" ;; esac
# The container is named, labelled and removed on every way out of this script. `exec docker run` left it alive when the runner killed the job (the client dies, the
# container does not): its Playwright workers then ran for days at 90% CPU each (wb-box-3, wb-box-11). Now: `--init` reaps the workers, a hard time limit stops a
# stuck run, a trap removes the container on exit, INT, TERM and HUP, and a DETACHED watchdog (its own session, so it outlives this script) removes it after the limit
# plus a grace even when this script is SIGKILLed (GitHub cancels with SIGINT, then the runner SIGKILLs after ~7.5 s: no trap catches that).
# The runner label lets the next job on the same runner remove whatever an earlier job left, whatever its checkout.
runner="${RUNNER_NAME:-$repo}"
name="wb-visual-$$-$(date +%s)"
stale="$("${docker_bin[@]}" ps -aq --filter "label=wb-visual-runner=$runner" 2>/dev/null || true)"
# shellcheck disable=SC2086
[ -z "$stale" ] || "${docker_bin[@]}" rm -f $stale >/dev/null 2>&1 || true
limit="${VISUAL_TIMEOUT_S:-900}" # the suite takes 1.5-3 minutes; far under the jobs' 30 minute timeout, so this script (and its trap) ends first
grace="${VISUAL_WATCHDOG_GRACE_S:-60}"
setsid sh -c 'sleep "$1"; shift; exec "$@"' "wb-visual-watchdog:$name" "$((limit + grace))" "${docker_bin[@]}" rm -f "$name" >/dev/null 2>&1 &
watchdog=$!
cleanup() {
  kill -- "-$watchdog" 2>/dev/null || kill "$watchdog" 2>/dev/null || true # its pid is its process group (setsid): the sleep goes with it
  "${docker_bin[@]}" rm -f "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'kill "${child:-}" 2>/dev/null || true; cleanup; exit 143' INT TERM HUP
# CI is blanked on purpose: with CI set, playwright.config.ts stops reusing a server and uses 2 workers; the image run is self-contained either way.
# Backgrounded + `wait`, so a signal reaches the trap at once instead of after the foreground command.
timeout -k 10 "$limit" "${docker_bin[@]}" run --rm --init --name "$name" --label "wb-visual-runner=$runner" --platform linux/amd64 --ipc=host --user "$user" -e HOME=/tmp -e CI= \
  -v "$repo:$repo" -w "$repo/packages/ui" "$image" \
  npx playwright test -c visual/playwright.config.ts ${extra[@]+"${extra[@]}"} &
child=$!
rc=0; wait "$child" || rc=$?
[ "$rc" -ne 124 ] || echo "visual suite stopped after ${limit} s (VISUAL_TIMEOUT_S); its container is removed" >&2
exit "$rc"
