#!/usr/bin/env bash
# Prints the host port for a CI sidecar container (redis, postgres) on this runner: sidecar-port.sh <slot>   (slot 0 = redis, 1 = postgres)
#   port = 62000 + 10*N + 7 + slot, where N = the runner's number (wb-box = 1, wb-box-N = N; a GitHub-hosted runner, its own machine, = 0).
# 61000-65535 is outside the kernel's free-port range (32768-60999), so a test listener is never handed one of these ports. The +7/+8 keeps clear of every
# stack port (a stack base's ports end in 01 02 03 04 22 25 26 79 inside <base>00-<base>99, which reaches 65099 for base 650).
# An unmapped runner name fails loudly (runner-base.sh).
set -u
slot="${1:?usage: sidecar-port.sh <slot 0|1>}"
case "$slot" in 0|1) ;; *) echo "::error::sidecar slot must be 0 or 1" >&2; exit 1 ;; esac
base=$("$(dirname "$0")/runner-base.sh") || exit 1
if [ "$base" -eq 571 ]; then n=0; else n=$((base - 579)); fi
echo $((62000 + 10 * n + 7 + slot))
