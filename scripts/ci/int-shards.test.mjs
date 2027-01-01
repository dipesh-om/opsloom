import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { filesForShard, shardOf } from '../../apps/server/test/shard/shard-plan.mjs';
import { buildMap, durations, listSpecs, mapPath, parseLog, PRELOAD, SHARDS } from './int-shard-map.mjs';

const server = path.join(import.meta.dirname, '../../apps/server');
const { shards, files: map } = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
const specs = listSpecs();
const ALL = Array.from({ length: SHARDS }, (_, i) => i + 1);

describe('[testing] int shard map: every spec runs in exactly one shard', () => {
  test('the map and the workflow agree on the shard count', () => {
    assert.equal(shards, SHARDS);
    assert.match(fs.readFileSync(path.join(import.meta.dirname, '../../.github/workflows/platform-tests.yml'), 'utf8'), /--shard=\$\{\{ matrix\.shard \}\}\/8/);
  });

  // A spec the map does not list still runs, in the shard its path hash picks (shard-plan.mjs, proven exactly-once below), and the sequencer
  // ignores a key for a file that is gone: so neither case may block the PR that adds, renames or deletes a spec. They warn instead; the
  // map is refreshed from CI logs (a lane cannot do it before its first run): node scripts/ci/int-shard-map.mjs --runs <platform-tests run id>
  test('specs missing from the map and stale entries are only a warning (the fallback runs them)', () => {
    const missing = specs.filter((f) => !(f in map));
    const stale = Object.keys(map).filter((f) => !specs.includes(f));
    if (missing.length) console.warn(`int shard map: ${missing.length} spec(s) not in the map, run by hash fallback (unbalanced): ${missing.join(', ')}\n  refresh: node scripts/ci/int-shard-map.mjs --runs <platform-tests run id>`);
    if (stale.length) console.warn(`int shard map: ${stale.length} entry(ies) for a spec that no longer exists (ignored): ${stale.join(', ')}\n  refresh: node scripts/ci/int-shard-map.mjs --runs <platform-tests run id>`);
    for (const f of missing) assert.ok(shardOf(f, map, SHARDS) >= 1 && shardOf(f, map, SHARDS) <= SHARDS);
  });

  test('every entry is [shard 1..8, seconds] and the keys are sorted', () => {
    for (const [f, e] of Object.entries(map)) {
      assert.ok(Array.isArray(e) && e.length === 2 && Number.isInteger(e[0]) && e[0] >= 1 && e[0] <= SHARDS && Number.isInteger(e[1]) && e[1] >= 0, f);
    }
    const keys = Object.keys(map);
    assert.deepEqual(keys, [...keys].sort());
  });

  test('the 8 shards together cover every spec exactly once, none empty', () => {
    const per = ALL.map((k) => filesForShard(specs, map, { shardIndex: k, shardCount: SHARDS }));
    const all = per.flat();
    assert.equal(all.length, specs.length, 'a file is in two shards');
    assert.deepEqual([...all].sort(), specs, 'a file is in no shard');
    for (const [i, p] of per.entries()) assert.ok(p.length > 0, `shard ${i + 1} is empty`);
  });

  test('a file the map does not list, or lists for a shard above the count, still lands in exactly one shard', () => {
    const extra = ['test/integration/not_in_the_map.int-spec.ts', 'test/integration/listed_for_nine.int-spec.ts'];
    const m = { ...map, [extra[1]]: [9, 5] };
    const all = [...specs, ...extra];
    for (const count of [SHARDS, 5]) {
      const per = Array.from({ length: count }, (_, i) => filesForShard(all, m, { shardIndex: i + 1, shardCount: count }));
      assert.deepEqual(per.flat().sort(), [...all].sort());
    }
    for (const f of extra) assert.ok(shardOf(f, m, SHARDS) >= 1 && shardOf(f, m, SHARDS) <= SHARDS);
  });

  test('the listed shard wins, deterministically', () => {
    assert.equal(shardOf('x.int-spec.ts', { 'x.int-spec.ts': [3, 10] }, 8), 3);
    assert.equal(shardOf('y.int-spec.ts', {}, 8), shardOf('y.int-spec.ts', {}, 8));
  });

  test('jest itself, with the real sequencer, lists each spec in exactly one of the 8 shards', () => {
    const seen = [];
    for (const k of ALL) {
      const r = spawnSync(process.execPath, ['--experimental-vm-modules', '../../node_modules/jest/bin/jest.js', '-c', 'test/jest-int.config.ts', '--listTests', `--shard=${k}/${SHARDS}`], {
        cwd: server,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      assert.equal(r.status, 0, r.stderr);
      const listed = r.stdout.split('\n').filter(Boolean).map((p) => path.relative(server, p).split(path.sep).join('/'));
      assert.deepEqual(listed.sort(), filesForShard(specs, map, { shardIndex: k, shardCount: SHARDS }), `shard ${k}`);
      seen.push(...listed);
    }
    assert.deepEqual(seen.sort(), specs);
  });
});

describe('[testing] int shard map generator', () => {
  const log = (rows, wall) => [...rows.map(([f, s]) => `2026-11-23T00:30:17.7Z PASS ${f}${s == null ? '' : ` (${s} s)`}`), `Time:        ${wall} s`].join('\n');

  test('reads jest PASS/FAIL lines and the wall time; a file without a time shares the unexplained wall', () => {
    const t = log([['test/integration/a.int-spec.ts', 100], ['test/integration/b.int-spec.ts', null], ['test/integration/c.int-spec.ts', null]], 130);
    assert.deepEqual(parseLog(t), { rows: [['test/integration/a.int-spec.ts', 100], ['test/integration/b.int-spec.ts', null], ['test/integration/c.int-spec.ts', null]], wall: 130 });
    assert.deepEqual([...durations([t])], [['test/integration/a.int-spec.ts', 100], ['test/integration/b.int-spec.ts', 15], ['test/integration/c.int-spec.ts', 15]]);
  });

  test('durations are the mean over the logs', () => {
    const a = log([['test/integration/a.int-spec.ts', 10]], 10);
    const b = log([['test/integration/a.int-spec.ts', 30]], 30);
    assert.equal(durations([a, b]).get('test/integration/a.int-spec.ts'), 20);
  });

  test('logs with no timed spec rows exit 1 instead of writing a flat map', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'int-shard-logs-'));
    fs.writeFileSync(path.join(dir, 'empty.log'), 'nothing here\n');
    const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'int-shard-map.mjs'), '--logs', dir], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no timed spec rows/);
  });

  test('longest first onto the lightest shard, an unknown file gets the median, same input same bytes', () => {
    const files = ['a', 'b', 'c', 'd', 'e'].map((n) => `test/integration/${n}.int-spec.ts`);
    const secs = new Map([[files[0], 90], [files[1], 50], [files[2], 50], [files[3], 10]]);
    const m = buildMap(files, secs, 2, new Map());
    assert.deepEqual(m, buildMap(files, secs, 2, new Map()));
    assert.deepEqual(m[files[0]], [1, 90]);
    assert.deepEqual([m[files[1]][0], m[files[2]][0]], [2, 2]);
    assert.equal(m[files[4]][1], 50);
    assert.deepEqual(Object.keys(m), [...Object.keys(m)].sort());
  });

  test('the checked-in map is balanced on its own recorded seconds (shard 1 counts its migrate-kit preload; within 5% of the mean)', () => {
    const load = Array.from({ length: SHARDS }, (_, i) => PRELOAD.get(i + 1) ?? 0);
    for (const [k, s] of Object.values(map)) load[k - 1] += s;
    const mean = load.reduce((a, b) => a + b, 0) / SHARDS;
    for (const l of load) assert.ok(Math.abs(l - mean) / mean < 0.05, `shard loads ${load.join(' ')}`);
  });
});
