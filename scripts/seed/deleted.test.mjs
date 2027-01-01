// CLEAN2 Task 24 (slice 1): deleted seed modules stay deleted and nothing imports them. The demo seed (demo, bulk, parts, files, live-base, stress) was deleted in PUB-T3 PR B.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DELETED = ['scripts/seed/gen'];
const INTERNAL = ['docs', 'internal'].join('/');

describe('[testing] deleted seed modules', () => {
  test('the deleted seed folders are gone', () => {
    assert.deepEqual(DELETED.filter((d) => fs.existsSync(path.join(ROOT, d))), []);
  });

  // historic plans under the internal docs folder name the folder in prose; only live references count
  test('nothing imports a deleted seed module', () => {
    const re = DELETED.map((d) => d.replace('scripts/seed/', 'seed/')).join('|');
    let out = '';
    try {
      out = execFileSync('git', ['grep', '-nE', `(${re})/|from '\\./(gen)/|from '\\.\\./(gen)/`, '--', 'scripts', 'apps', 'packages', '.github', INTERNAL, ':!scripts/seed/deleted.test.mjs', `:!${INTERNAL}/superpowers`], { cwd: ROOT, encoding: 'utf8' });
    } catch (e) {
      if (e.status !== 1) throw e;
    }
    assert.equal(out, '');
  });
});
