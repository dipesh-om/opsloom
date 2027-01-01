#!/usr/bin/env bash
# link-next-cache.sh <target dir> <link path>: makes <link path> (an app's .next/cache) a symlink to <target dir>.
# `ln -sfn` into a path that is already a REAL directory (a build that ran without the cache dir leaves one) puts the link INSIDE it
# (.next/cache/<name> -> target): the build then never uses the kept cache and the nested link stays. A real directory or file is removed first;
# a symlink (this script's own, from an earlier run) is just replaced.
set -eu
target="${1:?usage: link-next-cache.sh <target dir> <link path>}"; link="${2:?usage: link-next-cache.sh <target dir> <link path>}"
mkdir -p "$target" "$(dirname "$link")"
if [ ! -L "$link" ] && [ -e "$link" ]; then rm -rf -- "$link"; fi
ln -sfn "$target" "$link"
