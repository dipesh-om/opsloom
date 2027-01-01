#!/usr/bin/env node
// Builds apps/server/test/shard/shard-map.json: which of the 8 int shards runs each spec file, balanced by recorded duration.
//
//   node scripts/ci/int-shard-map.mjs --runs <run id>[,<run id>...]   read the `int (k/8)` job logs of those platform-tests runs (gh api)
//   node scripts/ci/int-shard-map.mjs --logs <dir>                    read already downloaded job logs (every *.log in the dir)
//
// Method: the mean seconds per spec over the logs (jest prints `PASS <file> (12.3 s)`; a file without a time shares what is left of the
// shard's wall time), then longest-first onto the lightest shard (ties: lower shard, then path), so re-running on the same logs gives
// the same bytes. A spec with no recorded time gets the median. The output is sorted by path, so a re-run diffs only where a time moved.
// Running it is never required for correctness: a file the map does not list still runs (see shard-plan.mjs).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SHARDS = 8;
const server = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../apps/server');
export const mapPath = path.join(server, 'test/shard/shard-map.json');
// shard 1 also runs the migrate-kit suites after jest (platform-tests.yml): about 45 s more than the others (job 1395 s vs jest 1294 s on run 45096848491, the others +55 s)
export const PRELOAD = new Map([[1, 45]]);
const SPEC = /^test\/(?:integration\/.+\.int-spec\.ts|contract\/.+\.contract-spec\.ts)$/;

/** Every int/contract spec on disk, relative to apps/server with `/` separators, sorted. */
export function listSpecs(root = server) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (SPEC.test(rel)) out.push(rel);
    }
  };
  for (const d of ['test/integration', 'test/contract']) if (fs.existsSync(path.join(root, d))) walk(d);
  return out.sort();
}

/** `[file, seconds|null]` rows plus the shard's wall seconds from one job log. */
export function parseLog(text) {
  const rows = [...text.matchAll(/(?:PASS|FAIL)\s+(test\/\S+\.(?:int|contract)-spec\.ts)(?:\s+\(([\d.]+) s\))?/g)].map((m) => [m[1], m[2] ? Number(m[2]) : null]);
  const wall = /^.*Time:\s+([\d.]+) s/m.exec(text)?.[1];
  return { rows, wall: wall ? Number(wall) : 0 };
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : 1;
};

/** Mean seconds per file over the logs; an untimed file takes an equal share of the shard's unexplained wall time. */
export function durations(logs) {
  const seen = new Map();
  for (const text of logs) {
    const { rows, wall } = parseLog(text);
    const timed = rows.reduce((a, [, s]) => a + (s ?? 0), 0);
    const untimed = rows.filter(([, s]) => s === null).length;
    const share = untimed ? Math.max(wall - timed, 0) / untimed : 0;
    for (const [f, s] of rows) seen.set(f, [...(seen.get(f) ?? []), s ?? share]);
  }
  return new Map([...seen].map(([f, xs]) => [f, mean(xs)]));
}

/** Longest-processing-time-first: the map `{file: [shard, seconds]}` for `files`, sorted by path. */
export function buildMap(files, secs, shards = SHARDS, preload = PRELOAD) {
  const fallback = median([...secs.values()]);
  const rows = files.map((f) => [f, secs.get(f) ?? fallback]);
  const load = Array.from({ length: shards }, (_, i) => preload.get(i + 1) ?? 0);
  const assigned = new Map();
  for (const [f, s] of [...rows].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    const k = load.indexOf(Math.min(...load));
    load[k] += s;
    assigned.set(f, [k + 1, Math.round(s)]);
  }
  return Object.fromEntries([...assigned].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
}

function gh(args) {
  return execFileSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function logsOfRuns(runs) {
  const out = [];
  for (const run of runs) {
    // one id per line: `--paginate --jq` prints once per page, so an array per page would not parse as one JSON document
    const jobs = gh([`repos/{owner}/{repo}/actions/runs/${run}/jobs`, '--paginate', '--jq', '.jobs[] | select(.name | startswith("int (")) | .id']).split('\n').filter(Boolean);
    for (const id of jobs) out.push(gh([`repos/{owner}/{repo}/actions/jobs/${id}/logs`]));
  }
  return out;
}

function main(argv) {
  const arg = (name) => argv[argv.indexOf(name) + 1];
  let logs;
  if (argv.includes('--logs')) {
    const dir = arg('--logs');
    logs = fs.readdirSync(dir).filter((f) => f.endsWith('.log')).sort().map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
  } else if (argv.includes('--runs')) logs = logsOfRuns(arg('--runs').split(','));
  else {
    console.error('usage: int-shard-map.mjs --runs <id>[,<id>] | --logs <dir>');
    process.exit(2);
  }
  const files = listSpecs();
  const secs = durations(logs);
  if (![...secs.values()].some((s) => s > 0)) {
    console.error('no timed spec rows in the logs: refusing to write a flat map');
    process.exit(1);
  }
  const map = buildMap(files, secs);
  fs.writeFileSync(mapPath, JSON.stringify({ shards: SHARDS, files: map }, null, 1).replace(/\[\n\s+(\d+),\n\s+(\d+)\n\s+\]/g, '[$1, $2]') + '\n');
  const load = Array.from({ length: SHARDS }, (_, i) => PRELOAD.get(i + 1) ?? 0);
  for (const [k, s] of Object.values(map)) load[k - 1] += s;
  console.log(`${files.length} specs; shard seconds: ${load.join(' ')}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
