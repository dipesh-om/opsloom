import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Memory alerts on the VM name a process by its title: every app sets its own, so none of them reads as the generic 'next-server'.
const ENTRY = {
  admin: 'apps/admin/next.config.ts',
  builder: 'apps/builder/next.config.ts',
  ops: 'apps/ops/next.config.ts',
  server: 'apps/server/src/main.ts',
};
const TITLE = /^\s*process\.title\s*=\s*(["'])(wb-[a-z0-9-]+)\1;/m;

const titleOf = (file) => TITLE.exec(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'))?.[2];

describe('[testing] every app sets a distinct process title', () => {
  const titles = Object.entries(ENTRY).map(([app, file]) => [app, titleOf(file)]);

  test('each app sets process.title to a wb- name', () => {
    for (const [app, title] of titles) assert.ok(title, `${ENTRY[app]} must set process.title = "wb-..."`);
  });

  test('the titles are unique and name their app', () => {
    const values = titles.map(([, t]) => t);
    assert.equal(new Set(values).size, values.length, `duplicate process titles: ${values.join(', ')}`);
    for (const [app, title] of titles) assert.ok(title?.endsWith(`-${app}`), `${app}: ${title} should end in -${app}`);
  });

  test('the matcher reads a title and ignores a comment', () => {
    assert.equal(TITLE.exec('process.title = "wb-next-x";')?.[2], 'wb-next-x');
    assert.equal(TITLE.exec('// process.title = "wb-next-x";'), null);
  });
});
