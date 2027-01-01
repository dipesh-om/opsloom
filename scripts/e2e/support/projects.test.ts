import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';

// The Playwright config is TypeScript that imports @playwright/test; read it as text so this test needs no browser stack.
const src = fs.readFileSync(new URL('../playwright.config.ts', import.meta.url), 'utf8');
const pkg = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));

describe('[testing] e2e project split', () => {
  test('the config has one project per app and no tier projects or tag filters', () => {
    for (const app of ['builder', 'ops', 'admin']) assert.match(src, new RegExp(`name: '${app}'`));
    assert.doesNotMatch(src, /-core|-demo|\$\{tier\}|grepInvert|TAGGED/);
    assert.equal((src.match(/name: '/g) ?? []).length, 3);
  });

  test('test:e2e:core greps @core on t1; no :full on t2 and no :demo script', () => {
    const core = pkg.scripts['test:e2e:core'];
    assert.match(core, /E2E_TIER=t1/);
    assert.match(core, /--grep @core/);
    assert.equal(pkg.scripts['test:e2e:full'], undefined);
    assert.equal(pkg.scripts['test:e2e:demo'], undefined);
  });

  test('test:e2e:full:core runs every test on a T1 core stack: t1, no --grep, and the config keeps the @full-only files', () => {
    const all = pkg.scripts['test:e2e:full:core'];
    assert.match(all, /E2E_TIER=t1/);
    assert.match(all, /E2E_ALL_ON_T1=1/);
    assert.doesNotMatch(all, /--grep|--project/);
    assert.match(src, /E2E_ALL_ON_T1 !== '1'/);
  });
});
