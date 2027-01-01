import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { describeTitles, fullOnlyFiles, tagsOf, untagged } from './tier-tags.ts';

const E2E = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('[testing] e2e tier tags', () => {
  test('tagsOf reads exactly the tag tokens', () => {
    assert.deepEqual(tagsOf('[ops-ui] grid @core'), ['@core']);
    assert.deepEqual(tagsOf('[workflows] possession @full'), ['@full']);
    assert.deepEqual(tagsOf('[x] both @core @full'), ['@core', '@full']);
    assert.deepEqual(tagsOf('[x] neither'), []);
    assert.deepEqual(tagsOf('[x] mail@core.example.com'), []);
    assert.deepEqual(tagsOf('[x] @corebox'), []);
  });

  test('describeTitles finds top-level bracketed describes, plain and template', () => {
    const src = "test.describe('[a] one @core', () => {\n});\ntest.describe.serial(`[b] two ${x}`, () => {\n  test.describe('nested', () => {});\n});";
    assert.deepEqual(describeTitles(src).map((d) => d.title), ['[a] one @core', '[b] two ${x}']);
  });

  test('fullOnlyFiles lists the specs a T1 run must not load, and none that hold an @core describe', () => {
    const files = fullOnlyFiles(E2E);
    assert.ok(files.length > 0);
    assert.ok(files.every((f) => f.endsWith('.e2e.ts') && !f.startsWith('/')));
    assert.ok(!files.includes('testing/test-kit.e2e.ts'));
  });

  test('an @demo tag is no tier tag any more', () => {
    assert.deepEqual(tagsOf('[x] old @demo'), []);
  });

  test('every describe carries exactly one of @core and @full', () => {
    const bad = untagged(E2E);
    assert.deepEqual(bad.slice(0, 10), [], `${bad.length} describe(s) without exactly one tier tag`);
  });
});
