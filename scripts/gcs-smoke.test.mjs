import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { hasAbortMultipartAfter, hasDeleteAfter, isRejected } from './gcs-smoke.mjs';

const rules = [
  { action: { type: 'Delete' }, condition: { age: 7 } },
  { action: { type: 'AbortIncompleteMultipartUpload' }, condition: { age: 1 } },
];
describe('[testing] gcs-smoke helpers', () => {
  test('lifecycle matchers', () => {
    assert.ok(hasDeleteAfter(rules, 7));
    assert.ok(!hasDeleteAfter(rules, 1));
    assert.ok(hasAbortMultipartAfter(rules, 1));
    assert.ok(!hasAbortMultipartAfter([], 1));
    assert.ok(!hasDeleteAfter(undefined, 7));
  });
  test('isRejected', () => {
    assert.ok(isRejected(412) && isRejected(403));
    assert.ok(!isRejected(204) && !isRejected(0) && !isRejected(500));
  });
});
