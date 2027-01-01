import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FEATURE_DOCS, FEATURE_TAGS } from './tags.mjs';

describe('[testing] feature tags', () => {
  test('every FEATURE_TAG has its FEATURE_DOCS file', () => {
    assert.ok(Object.isFrozen(FEATURE_DOCS));
    assert.deepEqual(Object.keys(FEATURE_DOCS), [...FEATURE_TAGS]);
    for (const tag of FEATURE_TAGS) {
      assert.equal(FEATURE_DOCS[tag], `docs/reference/features/${tag}.md`);
      assert.ok(existsSync(fileURLToPath(new URL(`../../../${FEATURE_DOCS[tag]}`, import.meta.url))), `no feature doc for ${tag}`);
    }
    assert.equal(FEATURE_TAGS.length, 22);
    assert.ok(FEATURE_TAGS.includes('rules'));
    assert.ok(FEATURE_TAGS.includes('reports'));
  });

  test('FEATURE_TAGS is frozen', () => {
    assert.ok(Object.isFrozen(FEATURE_TAGS));
    assert.throws(() => FEATURE_TAGS.push('extra'), TypeError);
  });
});
