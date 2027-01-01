import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT = join(pkgDir, 'api-surface.json');

type Surface = Record<string, Record<string, string>>;

/** Every export path of package.json: each export name with its kind and, for a function, its parameter count. */
async function surface(): Promise<Surface> {
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { exports: Record<string, string> };
  const out: Surface = {};
  for (const [path, file] of Object.entries(pkg.exports).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const mod = (await import(pathToFileURL(join(pkgDir, file)).href)) as Record<string, unknown>;
    const names: Record<string, string> = {};
    for (const name of Object.keys(mod).sort()) {
      const v = mod[name];
      if (typeof v === 'function') names[name] = /^class\s/.test(Function.prototype.toString.call(v)) ? `class/${v.length}` : `function/${v.length}`;
      else names[name] = Array.isArray(v) ? `array/${v.length}` : 'value';
    }
    out[path] = names;
  }
  return out;
}

describe('[platform] migrate-kit api surface', () => {
  test('the exported names and arities equal api-surface.json', async () => {
    const now = await surface();
    if (process.env.UPDATE_API_SURFACE === '1') writeFileSync(SNAPSHOT, `${JSON.stringify(now, null, 2)}\n`);
    assert.deepEqual(now, JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as Surface);
  });
  test('the names the later tasks build on are exported', async () => {
    const root = Object.keys((await surface())['.'] ?? {});
    for (const n of ['defineStep', 'runGraph', 'validateGraph', 'main', 'parseArgs']) assert.ok(root.includes(n), n);
  });
});
