import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import * as realFs from 'node:fs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SKIP = new Set(['node_modules', '.next', 'dist', '.turbo', '.docusaurus', 'build']); // build + .docusaurus: the docs site output (apps/docs)
const EXT = /\.(?:[cm]?[jt]sx?)$/;
const IMPORT = /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"]recharts(?:\/[^'"]*)?['"]/;

// node --test runs the scripts tests concurrently, and some of them create and remove files under apps/ (render-api.test.mjs:
// apps/docs/generated/api-test-tmp). A file that vanishes between readdir and stat/read is not a hit; any other error is real.
const vanished = (e) => e?.code === 'ENOENT';
const tolerant = (fn) => {
  try {
    return fn();
  } catch (e) {
    if (vanished(e)) return undefined;
    throw e;
  }
};

function* walk(dir, fs = realFs) {
  // a directory that vanished between its stat and this readdir (the other test removes the whole api-test-tmp folder) has no entries
  for (const name of tolerant(() => fs.readdirSync(dir)) ?? []) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    const st = tolerant(() => fs.statSync(p));
    if (!st) continue;
    if (st.isDirectory()) yield* walk(p, fs);
    else if (EXT.test(name)) yield p;
  }
}

/** The files under `root` that import recharts. */
function offenders(root, fs = realFs) {
  const out = [];
  for (const f of walk(root, fs)) {
    const text = tolerant(() => fs.readFileSync(f, 'utf8'));
    if (text !== undefined && IMPORT.test(text)) out.push(f);
  }
  return out;
}

const enoent = (p) => Object.assign(new Error(`ENOENT: no such file or directory, stat '${p}'`), { code: 'ENOENT' });

describe('[testing] recharts stays inside @wb/ui', () => {
  test('no file under apps/ imports recharts', () => {
    assert.deepEqual(offenders(new URL('../apps', import.meta.url).pathname), [], 'apps must use the @wb/ui chart blocks, not recharts');
  });

  test('the matcher catches the import forms', () => {
    assert.ok(IMPORT.test(`import { Line } from "recharts";`));
    assert.ok(IMPORT.test(`import 'recharts/es6'`));
    assert.ok(IMPORT.test(`const r = await import('recharts')`));
    assert.ok(!IMPORT.test(`import x from "@wb/ui/blocks/charts"`));
  });

  test('a file that vanishes between readdir and stat, or between stat and read, is not a hit and not an error', () => {
    const fs = {
      readdirSync: () => ['gone-at-stat.ts', 'gone-at-read.ts', 'ok.ts'],
      statSync: (p) => {
        if (p.endsWith('gone-at-stat.ts')) throw enoent(p);
        return { isDirectory: () => false };
      },
      readFileSync: (p) => {
        if (p.endsWith('gone-at-read.ts')) throw enoent(p);
        return "import 'recharts'";
      },
    };
    assert.deepEqual(offenders('/apps', fs), ['/apps/ok.ts']);
  });

  test('a directory that vanishes between its stat and its readdir is not an error', () => {
    const fs = {
      readdirSync: (d) => {
        if (d === '/apps') return ['tmp', 'ok.ts'];
        throw enoent(d);
      },
      statSync: (p) => ({ isDirectory: () => p.endsWith('tmp') }),
      readFileSync: () => "import 'recharts'",
    };
    assert.deepEqual(offenders('/apps', fs), ['/apps/ok.ts']);
  });

  test('an error other than ENOENT is not swallowed', () => {
    const eacces = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    const fs = { readdirSync: () => ['a.ts'], statSync: () => { throw eacces; }, readFileSync: () => '' };
    assert.throws(() => offenders('/apps', fs), /EACCES/);
  });

  test('a real recharts import under the walked tree is still reported, and a sibling removed mid-walk does not matter', () => {
    const root = mkdtempSync(join(tmpdir(), 'recharts-walk-'));
    try {
      mkdirSync(join(root, 'web/src'), { recursive: true });
      writeFileSync(join(root, 'web/src/chart.tsx'), `import { Line } from 'recharts';\n`);
      writeFileSync(join(root, 'web/src/fine.ts'), `export const x = 1;\n`);
      writeFileSync(join(root, 'web/src/doomed.ts'), `export const y = 2;\n`);
      // once the walker is looking at chart.tsx (listed before doomed.ts in the same readdir), doomed.ts is removed
      const fs = { ...realFs, statSync: (p) => (p.endsWith('chart.tsx') && rmSync(join(root, 'web/src/doomed.ts')), realFs.statSync(p)) };
      assert.deepEqual(offenders(root, fs), [join(root, 'web/src/chart.tsx')]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
