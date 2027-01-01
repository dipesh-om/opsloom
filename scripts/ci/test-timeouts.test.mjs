import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

// A loaded CI runner (load 40-80 on 32 cores) timed out int and unit specs on plain slowness (30 s int limit, jest's 5 s unit default, a 20 s CLI kill).
// These are floors: a revert to the old limits is red. A longer limit does not fix a real race; those have their own tests.
const root = path.join(import.meta.dirname, '../..');
const code = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
const ms = (src, re) => {
  const m = re.exec(src);
  assert.ok(m, `${re} not found`);
  return Number(m[1].replace(/_/g, ''));
};

describe('[platform] CI test timeouts hold up on a loaded runner', () => {
  test('int suite: test and hook (jest has no hookTimeout: hooks take testTimeout) 120 s at least', () => {
    const c = code('apps/server/test/jest-int.config.ts');
    assert.ok(ms(c, /^\s*testTimeout: ([\d_]+)/m) >= 120_000);
    assert.doesNotMatch(c, /hookTimeout/);
  });

  test('unit suite: 20 s at least (jest default is 5 s)', () => {
    const c = code('apps/server/jest.config.ts');
    assert.ok(ms(c, /^\s*testTimeout: ([\d_]+)/m) >= 20_000);
    assert.doesNotMatch(c, /hookTimeout/);
  });

  test('first-admin CLI spec: kill at 60 s, build 180 s, no-hang bound under the kill', () => {
    const c = code('apps/server/test/integration/identity_create_user_cli.int-spec.ts');
    const kill = ms(c, /child\.kill\('SIGKILL'\), ([\d_]+)\)/);
    assert.ok(kill >= 60_000);
    assert.ok(ms(c, /nest', 'build'\][^\n]*timeout: ([\d_]+)/) >= 180_000);
    for (const m of c.matchAll(/ms\)\.toBeLessThan\(([\d_]+)\)/g)) assert.ok(Number(m[1].replace(/_/g, '')) < kill, 'a hung stdin must still fail before the kill');
  });
});
