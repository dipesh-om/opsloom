import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { HELPERS_DTS } from '@wb/functions';
import type { RuleDefinition } from '@wb/types';
import { ruleDeclarations } from './declarations.ts';
import { CODE_TODAY, TRAVEL_V1 } from './fixtures.ts';

describe('[rules] code rule declarations', () => {
  test('Input has as_of; main is declared; helpers follow', () => {
    const d = ruleDeclarations(CODE_TODAY.definition);
    assert.match(d, /interface Input \{[^}]*x: number;[^}]*as_of: string;/s);
    assert.match(d, /declare function main\(input: Input, params: Params, h: Helpers\): Output;/);
    assert.ok(d.endsWith(HELPERS_DTS));
  });
  test('params, output and the whole type mapping', () => {
    const def: RuleDefinition = {
      kind: 'code',
      inputs: {
        a: { type: 'currency', required: true },
        b: { type: 'text', required: false },
        c: { type: { list: 'date' }, required: false, default: [] },
        d: { type: { record: { n: 'number', 'odd key': 'boolean', when: 'datetime' } }, required: true },
      },
      params: { rate: { type: 'number', value: 1 } },
      output: { type: { list: { record: { id: 'text' } } } },
      tests: [],
      body: { language: 'js', source: '() => []' },
    };
    const d = ruleDeclarations(def);
    assert.match(d, /a: number;/);
    assert.match(d, /b: string \| null;/);
    assert.match(d, /c: string\[\];/);
    assert.match(d, /d: \{ n: number; "odd key": boolean; when: string; \};/);
    assert.match(d, /interface Params \{\s*rate: number;/);
    assert.match(d, /type Output = \{ id: string; \}\[\];/);
  });
  test('an empty rule still declares empty interfaces', () => {
    const d = ruleDeclarations(TRAVEL_V1.definition);
    assert.match(d, /interface Input \{[^}]*visit_km: number;/s);
  });
});
