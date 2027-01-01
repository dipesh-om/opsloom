import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

// `npm run test:e2e:sample-ops` could not even start for weeks (nothing ran it): Playwright loaded the config as CommonJS and died on import.meta.
// Listing needs no stack, no browser and no environment, so the unit job (npm test -> test:scripts) can keep it from rotting again.
const root = path.resolve(import.meta.dirname, '../..');

// the kit's own reporters print no test names, so ask for the list reporter. Node 24 (CI's) is the current node there; on a box with a second
// Node in ~/.local/node24 the same listing runs on both.
const nodes = [{ name: `node ${process.version}`, prefix: '' }];
const node24 = path.join(os.homedir(), '.local/node24/bin');
if (fs.existsSync(path.join(node24, 'node')) && !process.execPath.startsWith(node24)) nodes.push({ name: 'node 24 (~/.local/node24)', prefix: `${node24}${path.delimiter}` });

describe('[testing] sample-ops journeys start', () => {
  for (const n of nodes) {
    test(`\`npm run test:e2e:sample-ops -- --list\` exits 0 and lists both journeys (${n.name})`, () => {
      const env = { ...process.env, PATH: `${n.prefix}${process.env.PATH}` };
      const r = spawnSync('npm', ['run', '--silent', 'test:e2e:sample-ops', '--', '--list', '--reporter=list'], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /work-order\.e2e\.ts/);
      assert.match(r.stdout, /inspection-photos\.e2e\.ts/);
      assert.match(r.stdout, /Total: 3 tests in 2 files/);
      assert.doesNotMatch(r.stdout + r.stderr, /import\.meta|SyntaxError|Failed to load the ES module/);
    });
  }
});
