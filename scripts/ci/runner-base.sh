#!/usr/bin/env bash
# Prints this runner's reserved port base (docs/guides/run-the-stack-locally.md) from its NAME, so a new runner needs no workflow edit:
#   wb-box -> 580, wb-box-N (N 2..70) -> 579+N (wb-box-17 = 596, wb-box-26 = 605); GitHub-hosted runners -> 571 (their own machine).
# Any other name, or a base above 650, is a loud error (exit 1): a base is 3 digits and base*100+79 must stay below 65536 (stack.mjs checkBase caps at 650).
# A fixed list in each workflow broke a run created before a list change: its merge ref kept the old list.
set -u
name="${RUNNER_NAME:-}"
if [ "$name" = wb-box ]; then echo 580; exit 0; fi
if [[ "$name" =~ ^wb-box-([0-9]+)$ ]]; then
  n=$((10#${BASH_REMATCH[1]}))
  if [ "$n" -ge 2 ] && [ $((579 + n)) -le 650 ]; then echo $((579 + n)); exit 0; fi
elif [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ]; then
  echo 571; exit 0
fi
echo "::error::no reserved port base for runner $name (wb-box, or wb-box-N with N 2..71; see scripts/ci/runner-base.sh)" >&2
exit 1
