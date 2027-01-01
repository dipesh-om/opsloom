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

describe('[testing] test-kit api surface', () => {
  test('the exported names and arities equal api-surface.json', async () => {
    const now = await surface();
    if (process.env.UPDATE_API_SURFACE === '1') writeFileSync(SNAPSHOT, `${JSON.stringify(now, null, 2)}\n`);
    const frozen = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as Surface;
    // A removed or changed name fails here. The fix is a semver-major bump of package.json "version" and a new snapshot (UPDATE_API_SURFACE=1), in the same PR.
    assert.deepEqual(now, frozen);
  });

  test('the names the examples and the docs rely on are in the surface', async () => {
    const s = await surface();
    const root = Object.keys(s['.'] ?? {});
    for (const n of ['createRow', 'linkTo', 'loadFixtures', 'kitApi', 'apiAs', 'freshWorkspace', 'testUsers', 'teardown', 'sweepStale', 'runWb', 'KitAssertionError']) assert.ok(root.includes(n), n);
    assert.ok(Object.keys(s['./config'] ?? {}).includes('defineKitConfig') && Object.keys(s['./config'] ?? {}).includes('devices'));
    const fx = Object.keys(s['./fixtures'] ?? {});
    assert.ok(fx.includes('test') && fx.includes('expect'));
    const names = (await import('./fixtures.ts')).KIT_FIXTURE_NAMES;
    assert.deepEqual([...names].sort(), ['asRole', 'expectDenied', 'expectField', 'expectMasked', 'expectState', 'fillForm', 'fireTransition', 'openRecord', 'openTable', 'screenshotIf', 'workspace']);
  });
});
