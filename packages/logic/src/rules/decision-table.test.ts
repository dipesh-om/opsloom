import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { RuleDefinition } from '@wb/types';
import { evaluateRule } from './evaluate-rule.ts';
import { checkTable, validateRule } from './validate.ts';
import { COLLECT_TABLE, BALANCE_BAND, BALANCE_PARAMS, GAP_WITH_TEST, UNREACHABLE, version } from './fixtures.ts';

const ASOF = '2026-09-01';
const body = (v: { definition: RuleDefinition }) => v.definition.body as any;

const bigTable = (n: number): RuleDefinition =>
  ({
    kind: 'decision_table',
    inputs: { xv: { type: 'number', required: true } },
    params: {},
    body: {
      hitPolicy: 'first',
      inputs: [{ name: 'xv', expr: { var: 'xv' } }],
      outputs: [{ name: 'v', type: 'number' }],
      rows: Array.from({ length: n }, (_, i) => ({ tests: [{ '==': [i] }], outputs: [i] })),
      default: [-1],
    },
    output: { type: 'number' },
    tests: [],
  }) as RuleDefinition;

describe('[rules] decision tables: an empty default list is no default', () => {
  test('a collect table with default [] runs its rows and gives no_match when nothing matches', () => {
    const def = { ...COLLECT_TABLE.definition, body: { ...(COLLECT_TABLE.definition.body as object), default: [] } } as RuleDefinition;
    const r = evaluateRule({ ...COLLECT_TABLE, definition: def }, { x: 5 }, { asOf: ASOF });
    assert.deepEqual(r.errors, []);
    assert.equal(evaluateRule({ ...COLLECT_TABLE, definition: def }, { x: 0.5 }, { asOf: ASOF }).errors[0]?.code, 'no_match');
  });
});

describe('[rules] decision tables', () => {
  test('balance_band, first hit, Pune thresholds', () => {
    for (const [v, band] of [[2400, 'yellow'], [6800, 'orange'], [12500, 'red'], [1999.99, 'green'], [-500, 'green']] as const)
      assert.equal(evaluateRule(BALANCE_BAND, { balance: v }, { asOf: ASOF }).value, band);
  });
  test('collect returns every match; several outputs give a record', () => {
    assert.deepEqual(evaluateRule(COLLECT_TABLE, { x: 5 }, { asOf: ASOF }).value, [{ a: 1, b: 'p' }, { a: 2, b: 'q' }]);
  });
  test('the trace names the matched rows and whether the default was used', () => {
    const t = evaluateRule(BALANCE_BAND, { balance: 6800 }, { asOf: ASOF, trace: true });
    assert.deepEqual(t.table?.matched, [1]);
    assert.equal(t.table?.usedDefault, false);
    const d = evaluateRule(BALANCE_BAND, { balance: 5 }, { asOf: ASOF, trace: true });
    assert.equal(d.table?.usedDefault, true);
  });
  test('no match and no default is no_match', () => {
    const r = evaluateRule(version('t', { ...GAP_WITH_TEST, tests: [] } as RuleDefinition), { xv: 3 }, { asOf: ASOF });
    assert.equal(r.value, null);
    assert.equal(r.errors[0].code, 'no_match');
  });
  test('an unreachable row refuses publish', () =>
    assert.equal(checkTable(body({ definition: UNREACHABLE }), {}).find((p) => p.level === 'error')?.code, 'unreachable_row'));
  test('a gap without a default is a warning with an example', () => {
    const p = checkTable({ ...body(BALANCE_BAND), default: null }, BALANCE_PARAMS);
    assert.equal(p[0].code, 'table_gap');
    assert.equal(p[0].level, 'warning');
    assert.match(p[0].message, /below 2000|1999\.99/);
  });
  test('a saved test inside a gap blocks publish', () =>
    assert.equal(validateRule(GAP_WITH_TEST, {}).find((p) => p.code === 'table_gap_tested')?.level, 'error'));
  test('1000 rows are fine; 1001 are refused at validation and at run time', () => {
    assert.deepEqual(validateRule(bigTable(1000), {}).filter((p) => p.level === 'error'), []);
    const p = validateRule(bigTable(1001), {});
    assert.equal(p[0].code, 'limit');
    const r = evaluateRule(version('big', bigTable(1001)), { xv: 5 }, { asOf: ASOF });
    assert.equal(r.value, null);
    assert.equal(r.errors[0].code, 'limit');
    assert.equal(evaluateRule(version('big', bigTable(1000)), { xv: 999 }, { asOf: ASOF }).value, 999);
  });
  test('a row with the wrong number of tests is refused', () => {
    const d = bigTable(2);
    (d.body as { rows: { tests: unknown[] }[] }).rows[0].tests = [];
    assert.equal(validateRule(d, {})[0].code, 'invalid_definition');
    assert.equal(evaluateRule(version('bad', d), { xv: 1 }, { asOf: ASOF }).errors[0].code, 'invalid_argument');
  });
  test('table evaluation spends the ops budget', () => {
    const r = evaluateRule(version('big', bigTable(1000)), { xv: 999 }, { asOf: ASOF, limits: { ops: 50 } });
    assert.equal(r.value, null);
    assert.equal(r.errors[0].code, 'limit');
  });
});

// ---- review: the checks agree with the evaluator --------------------------------------------------------------------

/** A one-output table over the given columns; `rows` are the cell tests. */
const grid = (rows: unknown[][], cols = 1, extra: Record<string, unknown> = {}) =>
  ({
    hitPolicy: 'first',
    inputs: Array.from({ length: cols }, (_, c) => ({ name: `c${c}`, expr: { var: `c${c}` } })),
    outputs: [{ name: 'v', type: 'number' }],
    rows: rows.map((tests, r) => ({ tests, outputs: [r] })),
    ...extra,
  }) as any;
/** The rows that match `values` first at run time (the table's inputs replaced by literals), or 'error'. */
const firstMatch = (body: any, values: unknown[]): number | 'error' | 'none' => {
  const b = { ...body, inputs: body.inputs.map((inp: any, c: number) => ({ ...inp, expr: values[c] })), default: null };
  const def = { kind: 'decision_table', inputs: {}, params: {}, body: b, output: { type: 'number' }, tests: [] } as unknown as RuleDefinition;
  const t = evaluateRule(version('t', def), {}, { asOf: ASOF, trace: true });
  if (t.errors.some((e) => e.code === 'no_match')) return 'none';
  if (t.errors.length > 0) return 'error';
  return t.table!.matched[0];
};

describe('[rules] decision table checks (review)', () => {
  test('numeric-looking text thresholds are compared as numbers at run time, so the check does not order them as text', () => {
    const b = grid([[{ '<': ['9'] }], [{ between: ['10', '10'] }]], 1, { default: [-1] });
    assert.equal(firstMatch(b, ['10']), 1); // "10" < "9" is false: 10 > 9
    assert.deepEqual(checkTable(b, {}).filter((p) => p.code === 'unreachable_row'), []);
  });
  test('true equals "true" at run time (scalars compare as text), so != "true" does not cover == true', () => {
    const b = grid([[{ '!=': ['true'] }], [{ '==': [true] }]], 1, { default: [-1] });
    assert.equal(firstMatch(b, [true]), 1);
    assert.deepEqual(checkTable(b, {}).filter((p) => p.code === 'unreachable_row'), []);
  });
  test('"in" compares loosely: in ["5"] covers == 5', () => {
    const b = grid([[{ in: [['5']] }], [{ '==': [5] }]], 1, { default: [-1] });
    assert.equal(firstMatch(b, [5]), 0);
    assert.equal(checkTable(b, {}).find((p) => p.code === 'unreachable_row')?.path, '/rows/1');
  });
  test('a complete numeric table has no gap: a number column is not tried with true, false or empty', () => {
    const def = { ...bigTable(0), body: grid([[{ '<': [5] }], [{ '>=': [5] }]]) } as RuleDefinition;
    (def as any).inputs = { c0: { type: 'number', required: true } };
    assert.deepEqual(validateRule(def, {}).filter((p) => p.code.startsWith('table_gap')), []);
    assert.deepEqual(checkTable(grid([[{ '<': [5] }], [{ '>=': [5] }]]), {}), []);
  });
  test('an optional input can be empty: that is a gap', () => {
    const def = { ...bigTable(0), inputs: { c0: { type: 'number', required: false } }, body: grid([[{ '<': [5] }], [{ '>=': [5] }]]) } as RuleDefinition;
    assert.match(validateRule(def, {}).find((p) => p.code === 'table_gap')?.message ?? '', /c0 = empty/);
  });
  test('a gap between two text thresholds is found; dates step by a day', () => {
    assert.equal(checkTable(grid([[{ '<=': ['a'] }], [{ '>=': ['c'] }]]), {})[0]?.code, 'table_gap');
    assert.deepEqual(checkTable(grid([[{ '<=': ['2026-01-01'] }], [{ '>=': ['2026-01-02'] }]]), {}, [{ kind: 'date' }]), []);
    assert.match(checkTable(grid([[{ '<=': ['2026-01-01'] }], [{ '>=': ['2026-01-03'] }]]), {}, [{ kind: 'date' }])[0]?.message ?? '', /2026-01-02/);
  });
  test('when the gap search cannot try every combination it says so', () => {
    const rows: unknown[][] = [];
    for (let i = 0; i < 10; i++) rows.push([{ '==': [i] }, { '==': [i] }, { '==': [i] }, { '==': [i] }]);
    rows.push([null, null, null, null]);
    const p = checkTable(grid(rows, 4), {});
    assert.equal(p.find((x) => x.code === 'table_gap_unchecked')?.level, 'warning');
    const dynamic = checkTable(grid([[{ '>': [{ var: 'c0' }] }]]), {});
    assert.equal(dynamic[0]?.code, 'table_gap_unchecked');
  });
  test('a hit policy other than first or collect is refused at run time', () => {
    const d = bigTable(2);
    (d.body as any).hitPolicy = 'all';
    assert.equal(evaluateRule(version('bad', d), { xv: 1 }, { asOf: ASOF }).errors[0].code, 'invalid_argument');
  });
  test('collect: the list of outputs is weighed as it grows', () => {
    const def = {
      kind: 'decision_table',
      inputs: { s: { type: 'text', required: true } },
      params: {},
      body: { hitPolicy: 'collect', inputs: [{ name: 's', expr: { var: 's' } }], outputs: [{ name: 'v', type: 'text' }], rows: Array.from({ length: 1000 }, () => ({ tests: [null], outputs: [{ var: 's' }] })) },
      output: { type: { list: 'text' } },
      tests: [],
    } as unknown as RuleDefinition;
    const r = evaluateRule(version('c', def), { s: 'x'.repeat(5000) }, { asOf: ASOF, limits: { ops: 10_000_000 } });
    assert.equal(r.errors[0].limit, 'outputBytes');
    assert.match(r.errors[0].path ?? '', /^\/rows\/\d+$/); // stopped while building, not when the result left
  });
  test('cell tests: all nine forms, with params and expressions as operands', () => {
    const t = (cell: unknown, x: unknown) => firstMatch(grid([[cell]]), [x]);
    assert.equal(t(null, 'anything'), 0);
    assert.equal(t({ '==': [5] }, 5), 0);
    assert.equal(t({ '==': [5] }, 6), 'none');
    assert.equal(t({ '!=': [5] }, 6), 0);
    assert.equal(t({ '<': [5] }, 5), 'none');
    assert.equal(t({ '<=': [5] }, 5), 0);
    assert.equal(t({ '>': [5] }, 5), 'none');
    assert.equal(t({ '>=': [5] }, 5), 0);
    assert.equal(t({ between: [1, 5] }, 1), 0);
    assert.equal(t({ between: [1, 5] }, 5), 0);
    assert.equal(t({ between: [1, 5] }, 5.01), 'none');
    assert.equal(t({ in: [['a', 'b']] }, 'b'), 0);
    assert.equal(t({ in: [['a', 'b']] }, 'c'), 'none');
    assert.equal(t({ empty: [] }, null), 0);
    assert.equal(t({ empty: [] }, ''), 0);
    assert.equal(t({ empty: [] }, 0), 'none');
    assert.equal(t({ '>=': [{ '+': [2, 3] }] }, 5), 0);
    assert.equal(t({ '==': [5] }, '5'), 'error'); // strict: a number is not compared with a text
    const p = evaluateRule(BALANCE_BAND, { balance: 2000 }, { asOf: ASOF });
    assert.equal(p.value, 'yellow'); // >= is inclusive at the threshold param
  });
  test('mixed currency and number: a number literal in a currency output is fine, a number expression is not', () => {
    const def = (cell: unknown) =>
      ({ ...BALANCE_BAND.definition, body: { ...body(BALANCE_BAND), outputs: [{ name: 'band', type: 'currency' }], rows: [{ tests: [null], outputs: [cell] }], default: null }, output: { type: 'currency' } }) as RuleDefinition;
    assert.deepEqual(validateRule(def(5), {}).filter((p) => p.level === 'error'), []);
    assert.deepEqual(validateRule(def({ param: 'red' }), {}).filter((p) => p.level === 'error'), []);
    assert.equal(validateRule(def({ '+': [{ count: [[1]] }, 0] }), {}).find((p) => p.level === 'error')?.code, 'type_mismatch');
  });
});

describe('[rules] decision table checks agree with the evaluator (properties)', () => {
  const MIXED = [-1, 0, 1, 2.5, 5, '5', '10', '9', 'a', 'b', '', true, false, null];
  const cellOf = (pool: unknown[]) =>
    fc.oneof(
      fc.constant(null),
      fc.constant({ empty: [] }),
      fc.tuple(fc.constantFrom('==', '!=', '<', '<=', '>', '>='), fc.constantFrom(...pool)).map(([op, x]) => ({ [op]: [x] })),
      fc.tuple(fc.constantFrom(...pool), fc.constantFrom(...pool)).map(([a, b]) => ({ between: [a, b] })),
      fc.array(fc.constantFrom(...pool), { minLength: 1, maxLength: 3 }).map((xs) => ({ in: [xs] })),
    );
  const tuples = (pool: unknown[], cols: number): unknown[][] => (cols === 1 ? pool.map((x) => [x]) : pool.flatMap((x) => pool.map((y) => [x, y])));
  test('a row reported unreachable is never the first match, whatever the input', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2 }).chain((cols) => fc.tuple(fc.constant(cols), fc.array(fc.array(cellOf(MIXED.filter((x) => x !== null)), { minLength: cols, maxLength: cols }), { minLength: 2, maxLength: 5 }))), ([cols, rows]) => {
        const b = grid(rows, cols, { default: [-1] });
        const dead = checkTable(b, {}).filter((p) => p.code === 'unreachable_row').map((p) => Number(p.path!.split('/')[2]));
        if (dead.length === 0) return;
        for (const vals of tuples(MIXED, cols)) {
          const m = firstMatch(b, vals);
          assert.ok(!dead.includes(m as number), `row ${m} matched ${JSON.stringify(vals)} but was reported unreachable`);
        }
      }),
      { numRuns: 150 },
    );
  });
  test('a numeric table reported without a gap matches every number (and empty, when the column can be empty)', () => {
    const NUMS = [-1, 0, 0.5, 1, 2, 2.5, 5, 10];
    const inputs = [-3, -1, -0.99, -0.5, 0, 0.25, 0.5, 0.75, 1, 1.5, 2, 2.25, 2.5, 3, 5, 5.01, 7, 10, 10.5, null];
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2 }).chain((cols) => fc.tuple(fc.constant(cols), fc.array(fc.array(cellOf(NUMS), { minLength: cols, maxLength: cols }), { minLength: 1, maxLength: 5 }))), ([cols, rows]) => {
        const b = grid(rows, cols);
        const info = Array.from({ length: cols }, () => ({ kind: 'number' as const, nullable: true }));
        const p = checkTable(b, {}, info);
        if (p.some((x) => x.code === 'table_gap' || x.code === 'table_gap_unchecked')) return;
        for (const vals of tuples(inputs, cols)) assert.notEqual(firstMatch(b, vals), 'none', `no row matches ${JSON.stringify(vals)} but no gap was reported`);
      }),
      { numRuns: 150 },
    );
  });
});

describe('[rules] decision tables: reserved output names are refused, not silently dropped', () => {
  const withOutputName = (name: string, def: RuleDefinition = COLLECT_TABLE.definition): RuleDefinition => {
    const b = def.body as any;
    return { ...def, inputs: { xv: { type: 'number', required: true } }, body: { ...b, inputs: [{ name: 'xv', expr: { var: 'xv' } }], outputs: [b.outputs[0], { ...b.outputs[1], name }] }, output: { type: { list: { record: { a: 'number', [name]: 'text' } } } } } as RuleDefinition;
  };
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    test(`validateRule refuses an output named ${name}, with the place`, () => {
      const problems = validateRule(withOutputName(name));
      const hit = problems.find((p) => p.code === 'invalid_definition' && p.path === '/body/outputs/1/name');
      assert.ok(hit, JSON.stringify(problems));
      assert.match(hit.message, new RegExp(`"${name}"`));
      assert.match(hit.message, /reserved/);
    });
    test(`evaluateRule on an unvalidated definition refuses an output named ${name} instead of dropping it`, () => {
      const def = withOutputName(name);
      const r = evaluateRule({ ...COLLECT_TABLE, definition: def }, { xv: 1 }, { asOf: ASOF });
      assert.equal(r.value, null);
      assert.equal(r.errors[0].code, 'invalid_argument');
      assert.equal(r.errors[0].path, '/outputs/1/name');
      assert.match(r.errors[0].message, /reserved/);
    });
  }
  test('an ordinary name, and one that merely contains a reserved word, is fine', () => {
    for (const name of ['proto', 'constructor_id', 'prototype2']) assert.deepEqual(validateRule(withOutputName(name)).filter((p) => p.level !== 'warning'), []);
  });
});
