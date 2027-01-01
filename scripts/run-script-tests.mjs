#!/usr/bin/env node
// Runs the script tests of this repository (the same files `npm run test:scripts` runs) except the ones that test the maintainers' private CI and
// server setup: they read files that are not part of this repository (the self-hosted runner workflows under .github/, the host configuration under ops/).
//   node scripts/run-script-tests.mjs [extra node --test arguments]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

/** Test files that need a file this repository does not ship. */
export const NEEDS_PRIVATE_FILES = [
  'scripts/ci/catalog-generated.test.mjs',
  'scripts/ci/changes.test.mjs',
  'scripts/ci/check-commit-authors.test.mjs',
  'scripts/ci/int-shards.test.mjs',
  'scripts/ci/test-concurrency.test.mjs',
  'scripts/ci/ui-audit-start-wait.test.mjs',
  'scripts/cloudsql-flags.test.mjs',
  'scripts/hide-versions.test.mjs',
  'scripts/payments-smoke.test.mjs',
];

function walk(dir) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.name === 'node_modules') return [];
    if (e.isDirectory()) return walk(rel);
    return /\.test\.(mjs|ts)$/.test(e.name) ? [rel] : [];
  });
}

export const testFiles = () => [...walk('scripts'), ...walk('apps/docs/scripts')].filter((f) => !NEEDS_PRIVATE_FILES.includes(f)).sort();

if (process.argv[1] === import.meta.filename) {
  const files = testFiles();
  const r = spawnSync('node', ['--test', ...process.argv.slice(2), ...files], { cwd: ROOT, stdio: 'inherit' });
  process.exitCode = r.status ?? 1;
}
