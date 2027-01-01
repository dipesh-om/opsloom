import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { RuleInputDecl } from '@wb/types';
import { evaluate } from './evaluate.ts';

describe('[rules] strict mode', () => {
  const S = (e: unknown, d: unknown, inputs: Record<string, RuleInputDecl> = {}) => evaluate(e, d, { mode: 'strict', inputs });
  test('missing required input is an error, not 0', () => {
    const r = S({ '+': [{ var: 'km' }, 1] }, {}, { km: { type: 'number', required: true } });
    assert.equal(r.value, null);
    assert.deepEqual(r.errors.map((e) => [e.code, e.path]), [['missing_input', '/+/0']]);
  });
  test('declared defaults apply', () =>
    assert.equal(S({ '+': [{ var: 'tip' }, 1] }, {}, { tip: { type: 'currency', required: false, default: 0 } }).value, 1));
  test('division by zero is an error', () => assert.equal(S({ '/': [1, 0] }, {}).errors[0].code, 'division_by_zero'));
  test('modulo by zero is an error', () => assert.equal(S({ '%': [1, 0] }, {}).errors[0].code, 'division_by_zero'));
  test('text in arithmetic is a type error', () => assert.equal(S({ '*': ['a', 2] }, {}).errors[0].code, 'type_mismatch'));
  test('a numeric string is still text in strict mode', () => assert.equal(S({ '+': ['1', 2] }, {}).errors[0].code, 'type_mismatch'));
  test('number compared with text is a type error; same kinds compare', () => {
    assert.equal(S({ '>': [1, 'a'] }, {}).errors[0].code, 'type_mismatch');
    assert.equal(S({ '>': ['b', 'a'] }, {}).value, true);
    assert.equal(S({ '>': [2, 1.5] }, {}).value, true);
  });
  test('an optional input without a default is empty, an undeclared path behaves as in legacy mode', () => {
    assert.equal(S({ var: 'x' }, {}, { x: { type: 'text', required: false } }).errors.length, 0);
    assert.equal(S({ var: 'other' }, {}, { x: { type: 'text', required: true } }).value, null);
    assert.equal(S({ var: 'other' }, {}, { x: { type: 'text', required: true } }).errors.length, 0);
  });
  test('an explicit var default beats the error', () =>
    assert.equal(S({ var: ['km', 4] }, {}, { km: { type: 'number', required: true } }).value, 4));
  test('inputs apply to the root data only, not inside list operators', () => {
    const inputs: Record<string, RuleInputDecl> = { km: { type: 'number', required: true } };
    const r = S({ map: [{ var: 'xs' }, { var: 'km' }] }, { xs: [{}, { km: 2 }] }, { ...inputs, xs: { type: { list: 'number' }, required: true } });
    assert.deepEqual(r.value, [null, 2]);
    assert.equal(r.errors.length, 0);
  });
  test('the first error nulls the result; independent errors are collected, dependent ones are not repeated', () => {
    const r = S({ '+': [{ '/': [1, 0] }, { '*': ['a', 2] }] }, {});
    assert.equal(r.value, null);
    assert.deepEqual(r.errors.map((e) => [e.code, e.path]), [['division_by_zero', '/+/0'], ['type_mismatch', '/+/1']]);
    const dep = S({ '+': [{ '+': [{ var: 'a' }, 1] }, 1] }, {}, { a: { type: 'number', required: true } });
    assert.equal(dep.errors.length, 1);
  });
  test('at most 20 errors are kept', () => {
    const r = S(Array.from({ length: 50 }, () => ({ '/': [1, 0] })), {});
    assert.equal(r.errors.length, 20);
    assert.equal(r.value, null);
  });
  test('errors inside a condition stop the branch', () => {
    const r = S({ if: [{ '/': [1, 0] }, 1, 2] }, {});
    assert.equal(r.value, null);
    assert.equal(r.errors.length, 1);
  });
  test('legacy mode is unchanged', () => {
    assert.equal(evaluate({ '/': [1, 0] }, {}, { mode: 'legacy' }).errors.length, 0);
    assert.equal(evaluate({ '+': [{ var: 'km' }, 1] }, {}, { mode: 'legacy', inputs: { km: { type: 'number', required: true } } }).errors.length, 0);
  });
});
