#!/usr/bin/env node
// node scripts/coverage-map.mjs [--check] [--diff <base-ref>]
// Writes docs/testing/coverage.md; --check exits 1 when it is stale; --diff builds the map at <base-ref> and exits 1
// when a feature lost its last e2e test.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanRepo } from './lib/catalog/scan.mjs';
import { buildMap, diffMaps, features, renderCoverageMd } from './lib/coverage-map.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = 'docs/testing/coverage.md';

export async function mapAt(root) {
  return buildMap(await scanRepo(root), features(root));
}

/** @returns {Promise<{stale: boolean}>} */
export async function check(root) {
  const want = renderCoverageMd(await mapAt(root));
  const file = path.join(root, OUT);
  return { stale: !fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== want };
}

async function main(argv) {
  if (argv[0] === '--check') {
    if ((await check(ROOT)).stale) {
      console.error(`${OUT} is stale: run node scripts/coverage-map.mjs`);
      return 1;
    }
    return 0;
  }
  if (argv[0] === '--diff') {
    const ref = argv[1];
    if (!ref) { console.error('usage: coverage-map.mjs --diff <base-ref>'); return 2; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cov-base-'));
    const wt = path.join(dir, 'wt');
    execFileSync('git', ['-C', ROOT, 'worktree', 'add', '--detach', wt, ref], { stdio: 'ignore' });
    try {
      // the base may predate the features file; fall back to the current one
      if (!fs.existsSync(path.join(wt, 'scripts/coverage-map.features.json'))) fs.copyFileSync(path.join(ROOT, 'scripts/coverage-map.features.json'), path.join(wt, 'scripts/coverage-map.features.json'));
      const d = diffMaps(await mapAt(wt), await mapAt(ROOT));
      console.log(`lost tests: ${d.lost.join(', ') || '-'}\ngained tests: ${d.gained.join(', ') || '-'}\nlost last e2e: ${d.lostLastE2e.join(', ') || '-'}`);
      return d.lostLastE2e.length ? 1 : 0;
    } finally {
      execFileSync('git', ['-C', ROOT, 'worktree', 'remove', '--force', wt], { stdio: 'ignore' });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  fs.mkdirSync(path.join(ROOT, 'docs/testing'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, OUT), renderCoverageMd(await mapAt(ROOT)));
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(await main(process.argv.slice(2)));
