// Mutant-killing tests for declarations.ts: exact declaration text for every type shape, name form and input kind.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { HELPERS_DTS } from '@wb/functions';
import type { RuleDefinition, RuleType } from '@wb/types';
import { ruleDeclarations, tsType } from './declarations.ts';

const def = (over: Record<string, unknown> = {}): RuleDefinition =>
  ({ kind: 'code', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { language: 'js', source: '() => 1' }, ...over }) as unknown as RuleDefinition;
const MAIN = 'declare function main(input: Input, params: Params, h: Helpers): Output;';

describe('[rules] [declarations] tsType', () => {
  test('scalars', () => {
    assert.equal(tsType('number'), 'number');
    assert.equal(tsType('currency'), 'number');
    assert.equal(tsType('text'), 'string');
    assert.equal(tsType('date'), 'string');
    assert.equal(tsType('datetime'), 'string');
    assert.equal(tsType('boolean'), 'boolean');
  });
  test('a list of a plain word is T[]', () => {
    assert.equal(tsType({ list: 'number' }), 'number[]');
    assert.equal(tsType({ list: 'text' }), 'string[]');
    assert.equal(tsType({ list: 'boolean' }), 'boolean[]');
  });
  test('a list of a list is parenthesised, so the brackets nest', () => {
    assert.equal(tsType({ list: { list: 'text' } }), '(string[])[]');
    assert.equal(tsType({ list: { list: { list: 'number' } } }), '((number[])[])[]');
  });
  test('a list of a record is not parenthesised', () => {
    assert.equal(tsType({ list: { record: { id: 'text' } } }), '{ id: string; }[]');
    assert.equal(tsType({ list: { record: {} } }), '{}[]');
  });
  test('records: fields in order, each ended by a semicolon, names quoted unless identifiers', () => {
    assert.equal(tsType({ record: { a: 'number', b: 'text' } }), '{ a: number; b: string; }');
    assert.equal(tsType({ record: {} }), '{}');
    assert.equal(tsType({ record: { x: { record: { y: { list: 'boolean' } } } } }), '{ x: { y: boolean[]; }; }');
  });
  test('which names are identifiers', () => {
    const names = ['a', 'Zed', '_ok', '$ok', 'a9', 'a_b', 'a$', 'z', 'A', 'a b', '1st', 'a-b', '', 'é', 'a.b'];
    const t: RuleType = { record: Object.fromEntries(names.map((n) => [n, 'number' as const])) };
    assert.equal(
      tsType(t),
      '{ a: number; Zed: number; _ok: number; $ok: number; a9: number; a_b: number; a$: number; z: number; A: number; "a b": number; "1st": number; "a-b": number; "": number; "é": number; "a.b": number; }',
    );
  });
});

describe('[rules] [declarations] ruleDeclarations', () => {
  test('the whole text of a rule with every kind of input, in order', () => {
    const d = ruleDeclarations(
      def({
        inputs: {
          req: { type: 'currency', required: true },
          opt: { type: 'text', required: false },
          dflt: { type: 'number', required: false, default: 3 },
          zero: { type: 'number', required: false, default: 0 },
          nul: { type: 'boolean', required: false, default: null },
          both: { type: 'date', required: true, default: '2026-01-01' },
          'odd key': { type: { list: 'date' }, required: true },
        },
        params: { rate: { type: 'number', value: 1 }, 'p-2': { type: 'text', value: 'a' } },
        output: { type: { record: { total: 'number' } } },
      }),
    );
    assert.equal(
      d,
      [
        'interface Input {',
        '  req: number;',
        '  opt: string | null;',
        '  dflt: number;',
        '  zero: number;',
        '  nul: boolean | null;',
        '  both: string;',
        '  "odd key": string[];',
        '  as_of: string;',
        '}',
        'interface Params {',
        '  rate: number;',
        '  "p-2": string;',
        '}',
        'type Output = { total: number; };',
        MAIN,
        HELPERS_DTS,
      ].join('\n'),
    );
  });
  test('with no inputs and no params the interfaces hold only as_of, or nothing', () => {
    assert.equal(ruleDeclarations(def()), ['interface Input {\n  as_of: string;\n}', 'interface Params {\n}', 'type Output = number;', MAIN, HELPERS_DTS].join('\n'));
  });
  test('a definition without an inputs or params table is read as empty', () => {
    const bare = { kind: 'code', output: { type: 'text' }, tests: [], body: { language: 'js', source: '() => 1' } } as unknown as RuleDefinition;
    assert.equal(ruleDeclarations(bare), ['interface Input {\n  as_of: string;\n}', 'interface Params {\n}', 'type Output = string;', MAIN, HELPERS_DTS].join('\n'));
  });
  test('the output may be a list', () => {
    assert.match(ruleDeclarations(def({ output: { type: { list: { list: 'number' } } } })), /\ntype Output = \(number\[\]\)\[\];\n/);
  });
});
