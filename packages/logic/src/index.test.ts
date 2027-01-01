import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as logic from './index.ts';

// The frozen names of 02-interfaces.md Revision R-1 (§5 `@wb/logic`) and the plan's Produces list.
const PRODUCES = [
  'Dec', 'evaluate', 'LOGIC_OPERATORS_V2', 'inferType', 'isAssignableType', 'printExpr', 'parseExpr', 'validateRule',
  'evaluateRule', 'runRule', 'ruleDeclarations', 'runParityCase',
];

describe('[rules] @wb/logic public surface', () => {
  test('exports every name of revision R-1', () => {
    const mod = logic as Record<string, unknown>;
    for (const name of PRODUCES) assert.ok(mod[name] !== undefined, name);
  });
  test('the type checker is usable from the package root', () => {
    const { type, problems } = logic.inferType({ '+': [1, 2] }, { inputs: {}, params: {} } as never);
    assert.equal(problems.length, 0);
    assert.equal(type, 'number');
    assert.equal(logic.isAssignableType('number', 'currency'), false);
  });
});
