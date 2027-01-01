import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { cleanupWarning, errorCode } from './cleanup-errors.ts';

const coded = (code: string) => Object.assign(new Error('x'), { code });

describe('[testing] e2e cleanup warnings', () => {
  test('errorCode reads the platform code and tolerates anything else', () => {
    assert.equal(errorCode(coded('module_not_empty')), 'module_not_empty');
    assert.equal(errorCode(new Error('x')), '');
    assert.equal(errorCode(null), '');
  });

  test('a purge blocked by runs is explained once, then silent', () => {
    const said = new Set<string>();
    assert.match(cleanupWarning('purge', coded('reference_missing'), said)!, /likely it has workflow runs/);
    assert.equal(cleanupWarning('purge', coded('reference_missing'), said), null);
  });

  test('module_not_empty on delete is silent; other failures always warn', () => {
    const said = new Set<string>();
    assert.equal(cleanupWarning('delete-module', coded('module_not_empty'), said), null);
    assert.match(cleanupWarning('delete-module', new Error('boom'), said)!, /delete-module failed: boom/);
    assert.match(cleanupWarning('purge', coded('forbidden'), said)!, /purge failed/);
  });
});
