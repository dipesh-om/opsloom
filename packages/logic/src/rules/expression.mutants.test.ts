// Mutant-killing tests for expression.ts: where each expression of a definition is found (exact pointers), and the
// path of an error in an expression body.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { RuleDefinition } from '@wb/types';
import { evaluateRule } from './evaluate-rule.ts';
import { expressionsOf } from './expression.ts';
import { version } from './fixtures.ts';

const at = (expr: unknown, path: string) => ({ expr, path });

describe('[rules] [expression] expressionsOf: expression rules', () => {
  test('the body is the one expression, at the root, whatever it is', () => {
    assert.deepEqual(expressionsOf({ kind: 'expression', body: { '+': [1] } }), [at({ '+': [1] }, '')]);
    assert.deepEqual(expressionsOf({ kind: 'expression', body: null }), [at(null, '')]);
    assert.deepEqual(expressionsOf({ kind: 'expression', body: true }), [at(true, '')]);
  });
});

describe('[rules] [expression] expressionsOf: bodies that are not objects', () => {
  test('a table or term list with a null or non-object body has none', () => {
    for (const kind of ['decision_table', 'term_list']) {
      assert.deepEqual(expressionsOf({ kind, body: null }), [], kind);
      assert.deepEqual(expressionsOf({ kind, body: 'x' }), [], kind);
      assert.deepEqual(expressionsOf({ kind, body: 5 }), [], kind);
    }
  });
  test('a code rule, or an unknown kind, has none', () => {
    assert.deepEqual(expressionsOf({ kind: 'code', body: { language: 'js', source: '() => 1', inputs: [{ expr: 1 }], lines: [{ source: 1 }] } }), []);
    assert.deepEqual(expressionsOf({ kind: 'other', body: { inputs: [{ expr: 1 }] } }), []);
  });
});

describe('[rules] [expression] expressionsOf: decision tables', () => {
  const table = (body: Record<string, unknown>) => expressionsOf({ kind: 'decision_table', body });

  test('inputs, then each row (tests, then outputs), then the default, each at its pointer', () => {
    const got = table({
      inputs: [{ name: 'a', expr: { var: 'a' } }, { name: 'b', expr: { var: 'b' } }],
      rows: [
        { tests: [{ '>=': [1] }, { between: [2, 3] }], outputs: ['x', { var: 'o' }] },
        { tests: [null, { in: [[4, 5]] }], outputs: ['y'] },
      ],
      default: ['d0', 'd1'],
    });
    assert.deepEqual(got, [
      at({ var: 'a' }, '/inputs/0/expr'),
      at({ var: 'b' }, '/inputs/1/expr'),
      at(1, '/rows/0/tests/0/>=/0'),
      at(2, '/rows/0/tests/1/between/0'),
      at(3, '/rows/0/tests/1/between/1'),
      at('x', '/rows/0/outputs/0'),
      at({ var: 'o' }, '/rows/0/outputs/1'),
      at([4, 5], '/rows/1/tests/1/in/0'),
      at('y', '/rows/1/outputs/0'),
      at('d0', '/default/0'),
      at('d1', '/default/1'),
    ]);
  });
  test('an empty cell has no operands', () => {
    assert.deepEqual(table({ rows: [{ tests: [{ empty: [] }], outputs: [] }] }), []);
  });
  test('a missing, null or non-object cell is skipped; a cell with no key or a non-list operand list has no operands', () => {
    assert.deepEqual(table({ rows: [{ tests: [null, 'x', 5, {}, { '>=': 5 }, { '>=': null }], outputs: [] }] }), []);
  });
  test('malformed pieces are skipped without throwing', () => {
    assert.deepEqual(table({ inputs: 'x', rows: 'y', default: 'z' }), []);
    assert.deepEqual(table({ inputs: null, rows: null, default: null }), []);
    assert.deepEqual(table({ rows: [null, 5, { tests: 'x', outputs: 'y' }, {}] }), []);
    assert.deepEqual(table({ rows: [null, { tests: [{ '<': [7] }], outputs: [8] }] }), [at(7, '/rows/1/tests/0/</0'), at(8, '/rows/1/outputs/0')]);
  });
  test('an input that is null or not a record has an undefined expression at its place', () => {
    assert.deepEqual(table({ inputs: [null, { name: 'x' }, { expr: 3 }] }), [
      at(undefined, '/inputs/0/expr'),
      at(undefined, '/inputs/1/expr'),
      at(3, '/inputs/2/expr'),
    ]);
  });
  test('a non-list default is ignored; only a list is walked', () => {
    assert.deepEqual(table({ default: { 0: 'x' } }), []);
    assert.deepEqual(table({ default: [] }), []);
    assert.deepEqual(table({ default: [null] }), [at(null, '/default/0')]);
  });
  test('term-list fields of a table body are not read', () => {
    assert.deepEqual(table({ lines: [{ source: 1 }], brackets: [{ when: true }] }), []);
  });
});

describe('[rules] [expression] expressionsOf: term lists', () => {
  const list = (body: Record<string, unknown>) => expressionsOf({ kind: 'term_list', body });

  test('each line source, multiplier and when, then each bracket when, at their pointers', () => {
    const got = list({
      lines: [
        { sign: 1, source: { var: 'a' } },
        { sign: -1, source: 2, multiplier: 3, when: { var: 'w' } },
        { sign: 1, source: 4, when: false },
      ],
      brackets: [{ lines: [0], when: { var: 'b0' } }, { lines: [1], when: true }],
    });
    assert.deepEqual(got, [
      at({ var: 'a' }, '/lines/0/source'),
      at(2, '/lines/1/source'),
      at(3, '/lines/1/multiplier'),
      at({ var: 'w' }, '/lines/1/when'),
      at(4, '/lines/2/source'),
      at(false, '/lines/2/when'),
      at({ var: 'b0' }, '/brackets/0/when'),
      at(true, '/brackets/1/when'),
    ]);
  });
  test('a null multiplier or when is still an expression (only undefined is absent)', () => {
    assert.deepEqual(list({ lines: [{ source: 1, multiplier: null, when: null }] }), [at(1, '/lines/0/source'), at(null, '/lines/0/multiplier'), at(null, '/lines/0/when')]);
  });
  test('a missing, null or non-object line has an undefined source', () => {
    assert.deepEqual(list({ lines: [null, {}, 5] }), [at(undefined, '/lines/0/source'), at(undefined, '/lines/1/source'), at(undefined, '/lines/2/source')]);
  });
  test('a missing, null or non-object bracket has an undefined when', () => {
    assert.deepEqual(list({ brackets: [null, {}, { when: 1 }] }), [at(undefined, '/brackets/0/when'), at(undefined, '/brackets/1/when'), at(1, '/brackets/2/when')]);
  });
  test('malformed lists are skipped without throwing', () => {
    assert.deepEqual(list({ lines: 'x', brackets: 'y' }), []);
    assert.deepEqual(list({ lines: null, brackets: null }), []);
    assert.deepEqual(list({}), []);
  });
  test('table fields of a term-list body are not read', () => {
    assert.deepEqual(list({ inputs: [{ expr: 1 }], rows: [{ tests: [{ '>=': [1] }], outputs: [2] }], default: [3] }), []);
  });
});

describe('[rules] [expression] evalExpression: errors are placed in the body', () => {
  const rule = (body: unknown) => version('e', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body } as RuleDefinition);
  test('an error at the root has the empty path, a nested one its pointer', () => {
    const root = evaluateRule(rule({ '/': [1, 0] }), {}, { asOf: '2026-03-01' });
    assert.equal(root.value, null);
    assert.deepEqual(root.errors.map((e) => [e.code, e.path]), [['division_by_zero', '']]);
    const nested = evaluateRule(rule({ '+': [1, { '/': [1, 0] }] }), {}, { asOf: '2026-03-01' });
    assert.deepEqual(nested.errors.map((e) => [e.code, e.path]), [['division_by_zero', '/+/1']]);
  });
  test('the value is the body evaluated', () => {
    assert.equal(evaluateRule(rule({ '+': [1, 2] }), {}, { asOf: '2026-03-01' }).value, 3);
  });
});
