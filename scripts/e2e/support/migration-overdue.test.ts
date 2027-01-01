import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { DEFAULT_MANAGER, DEFAULT_PLAIN } from './migration-overdue.ts';

const TESTS = join(import.meta.dirname, '..', 'tests');
const specs = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? specs(join(dir, f)) : f.endsWith('.ts') ? [join(dir, f)] : []));

describe('[ops-ui] overdue fixture members', () => {
  // the fixture puts its members in a second workspace, which makes the sign-in picker show for them (shell.e2e.ts: "one workspace skips the picker")
  test('no other spec signs in through the browser as a user the fixture adds to a new workspace', () => {
    for (const user of [DEFAULT_MANAGER, DEFAULT_PLAIN]) {
      const users = specs(TESTS).filter((f) => !f.endsWith('migration-overdue.e2e.ts') && new RegExp(`signIn\\([^)]*'${user}'`).test(readFileSync(f, 'utf8')));
      assert.deepEqual(users, [], `${user} is a fixture member and also signs in in these specs`);
    }
  });
  test('the single-workspace sign-in specs name a user the fixture never adds', () => {
    const shell = readFileSync(join(TESTS, 'platform', 'shell.e2e.ts'), 'utf8');
    for (const user of [DEFAULT_MANAGER, DEFAULT_PLAIN]) assert.ok(!shell.includes(`'${user}'`));
  });
});
