// Rule fixtures shared by the rules tests (Tasks 10 to 16): the spec's examples (§5, §14) as rule versions.
import type { RuleDefinition } from '@wb/types';
import type { RuleSource, RuleVersionLike } from './evaluate-rule.ts';

const common = { inputs: {}, params: {}, output: { type: 'number' as const }, tests: [] };
export const version = (key: string, definition: RuleDefinition, versionNo = 1): RuleVersionLike => ({ key, versionNo, definition });

/** A rule source over a list of versions; `inForce` says whether a version applies on a date (default: always). */
export function sourceOf(rules: RuleVersionLike[], inForce: (r: RuleVersionLike, asOf: string) => boolean = () => true): RuleSource {
  return {
    resolve(key, opts) {
      const mine = rules.filter((r) => r.key === key);
      if (opts.version !== undefined) return mine.find((r) => r.versionNo === opts.version) ?? null;
      return [...mine].reverse().find((r) => inForce(r, opts.asOf)) ?? null;
    },
    exists: (key) => rules.some((r) => r.key === key),
  };
}

// ---- expressions (§5.1, §14.1) -----------------------------------------------------------------------------------

export const TRAVEL_V1: RuleVersionLike = version('travel_allowance', {
  kind: 'expression',
  inputs: { visit_km: { type: 'number', required: true } },
  params: { base_km_per_day: { type: 'number', value: 15 }, rate_per_km: { type: 'currency', value: 5 } },
  body: { '*': [{ '+': [{ var: 'visit_km' }, { param: 'base_km_per_day' }] }, { param: 'rate_per_km' }] },
  output: { type: 'currency' },
  tests: [{ name: '185 km', input: { visit_km: 185 }, expect: 1000 }],
});

export const BILLABLE_KM: RuleVersionLike = version('billable_km', {
  kind: 'expression',
  inputs: { visit_km: { type: 'number', required: true } },
  params: { base_km_per_day: { type: 'number', value: 15 } },
  body: { '+': [{ var: 'visit_km' }, { param: 'base_km_per_day' }] },
  output: { type: 'number' },
  tests: [],
});

export const TRAVEL_VIA_CALL: RuleVersionLike = version('travel_via_call', {
  kind: 'expression',
  inputs: { visit_km: { type: 'number', required: true } },
  params: { rate_per_km: { type: 'currency', value: 5 } },
  body: { '*': [{ rule: ['billable_km', { visit_km: { var: 'visit_km' } }] }, { param: 'rate_per_km' }] },
  output: { type: 'currency' },
  tests: [],
});

const callsRule = (key: string, callee: string): RuleVersionLike => version(key, { kind: 'expression', ...common, body: { rule: [callee, {}] } });
export const LOOP_A = callsRule('loop_a', 'loop_b');
export const LOOP_B = callsRule('loop_b', 'loop_a');
export const CODE_RULE: RuleVersionLike = version('code_thing', { kind: 'code', ...common, body: { language: 'js', source: 'return 1' } });
export const CALLS_CODE = callsRule('calls_code', 'code_thing');

// ---- decision tables (§5.3, §14.1) -------------------------------------------------------------------------------

export const BALANCE_PARAMS = { red: { type: 'currency' as const, value: 10000 }, orange: { type: 'currency' as const, value: 5000 }, yellow: { type: 'currency' as const, value: 2000 } };
export const BALANCE_BAND: RuleVersionLike = version('balance_band', {
  kind: 'decision_table',
  inputs: { balance: { type: 'currency', required: true } },
  params: BALANCE_PARAMS,
  body: {
    hitPolicy: 'first',
    inputs: [{ name: 'balance', expr: { var: 'balance' } }],
    outputs: [{ name: 'band', type: 'text' }],
    rows: [
      { tests: [{ '>=': [{ param: 'red' }] }], outputs: ['red'] },
      { tests: [{ '>=': [{ param: 'orange' }] }], outputs: ['orange'] },
      { tests: [{ '>=': [{ param: 'yellow' }] }], outputs: ['yellow'] },
    ],
    default: ['green'],
  },
  output: { type: 'text' },
  tests: [],
});

export const COLLECT_TABLE: RuleVersionLike = version('collect_table', {
  kind: 'decision_table',
  inputs: { x: { type: 'number', required: true } },
  params: {},
  body: {
    hitPolicy: 'collect',
    inputs: [{ name: 'x', expr: { var: 'x' } }],
    outputs: [{ name: 'a', type: 'number' }, { name: 'b', type: 'text' }],
    rows: [
      { tests: [{ '>=': [1] }], outputs: [1, 'p'] },
      { tests: [{ between: [2, 10] }], outputs: [2, 'q'] },
      { tests: [{ '<': [0] }], outputs: [3, 'r'] },
    ],
  },
  output: { type: { list: { record: { a: 'number', b: 'text' } } } },
  tests: [],
});

export const UNREACHABLE: RuleDefinition = {
  kind: 'decision_table',
  inputs: { xv: { type: 'number', required: true } },
  params: {},
  body: {
    hitPolicy: 'first',
    inputs: [{ name: 'x', expr: { var: 'xv' } }],
    outputs: [{ name: 'v', type: 'text' }],
    rows: [
      { tests: [{ '>=': [0] }], outputs: ['a'] },
      { tests: [{ '>=': [5] }], outputs: ['b'] },
    ],
    default: ['z'],
  },
  output: { type: 'text' },
  tests: [],
};

export const GAP_WITH_TEST: RuleDefinition = {
  kind: 'decision_table',
  inputs: { xv: { type: 'number', required: true } },
  params: {},
  body: {
    hitPolicy: 'first',
    inputs: [{ name: 'xv', expr: { var: 'xv' } }],
    outputs: [{ name: 'v', type: 'text' }],
    rows: [
      { tests: [{ '>=': [10] }], outputs: ['a'] },
      { tests: [{ '<=': [1] }], outputs: ['b'] },
    ],
  },
  output: { type: 'text' },
  tests: [{ name: 'in the gap', input: { xv: 3 }, expect: 'a' }],
};

// ---- term lists (§5.4, §14.1) ------------------------------------------------------------------------------------

const money = { type: 'currency' as const, required: false, default: 0 };
const INVOICE_TERMS: [string, 1 | -1][] = [
  ['paid_cash', -1], ['tip', -1], ['paid_online', -1], ['expenses', -1], ['labour', 1], ['parts', 1], ['received', -1],
  ['call_out_fee', 1], ['extra_mileage', 1], ['late_fee', 1], ['storage_fee', 1], ['old_balance', 1], ['discount', -1],
];
const LINES_OUT = { record: { total: 'currency' as const, lines: { list: { record: { index: 'number' as const, amount: 'currency' as const, skipped: 'boolean' as const } } } } };

export const INVOICE_DUE: RuleVersionLike = version('invoice_due', {
  kind: 'term_list',
  inputs: Object.fromEntries(INVOICE_TERMS.map(([k]) => [k, money])),
  params: {},
  body: { lines: INVOICE_TERMS.map(([k, sign]) => ({ sign, source: { var: k }, label: k })), round: 2 },
  output: { type: LINES_OUT },
  tests: [],
});
/** The total of these lines is 4550. */
export const INVOICE_FIXTURE = {
  paid_cash: 500, tip: 50, paid_online: 300, expenses: 400, labour: 6000, parts: 1000, received: 2500,
  call_out_fee: 500, extra_mileage: 150, late_fee: 300, storage_fee: 250, old_balance: 200, discount: 100,
};

export const ROUNDING_LIST: RuleVersionLike = version('rounding_list', {
  kind: 'term_list',
  inputs: { a: { type: 'currency', required: true }, b: { type: 'currency', required: true } },
  params: {},
  body: { lines: [{ sign: 1, source: { var: 'a' } }, { sign: 1, source: { var: 'b' } }], round: 2 },
  output: { type: LINES_OUT },
  tests: [],
});

export const BRACKETED: RuleVersionLike = version('bracketed', {
  kind: 'term_list',
  inputs: { q: { type: 'currency', required: true }, l: { type: 'currency', required: true }, penalties_waived: { type: 'boolean', required: true } },
  params: {},
  body: {
    lines: [
      { sign: 1, source: { var: 'q' } },
      { sign: 1, source: { var: 'l' }, when: { '>': [{ var: 'l' }, 100] } },
    ],
    brackets: [{ lines: [0, 1], when: { '!': { var: 'penalties_waived' } } }],
    round: 2,
  },
  output: { type: LINES_OUT },
  tests: [],
});

/** A term list of `n` lines (the limit is 200). */
export const longList = (n: number): RuleDefinition => ({
  kind: 'term_list',
  inputs: {},
  params: {},
  body: { lines: Array.from({ length: n }, () => ({ sign: 1 as const, source: { '+': [1] } })), round: null },
  output: { type: 'number' },
  tests: [],
});

// ---- code rules (§5.5) -------------------------------------------------------------------------------------------

const codeRule = (key: string, source: string, extra: Partial<Extract<RuleDefinition, { kind: 'code' }>> = {}): RuleVersionLike =>
  version(key, { kind: 'code', ...common, ...extra, body: { language: 'js', source } } as RuleDefinition);

export const CODE_TODAY = codeRule('code_today', '(input, params, h) => ({ today: h.date.today(), sum: input.x + params.half })', {
  inputs: { x: { type: 'number', required: true } },
  params: { half: { type: 'number', value: 0.5 } },
  output: { type: { record: { today: 'date', sum: 'number' } } },
});
export const CODE_FLOAT = codeRule('code_float', '() => 0.1 + 0.2', { output: { type: 'number' } });
export const CODE_LOOP = codeRule('code_loop', '() => { while (true) {} }', { output: { type: 'number' } });
export const CODE_MEMORY = codeRule('code_memory', '() => { const a = []; while (true) a.push(new Array(100000).fill(1)); }', { output: { type: 'number' } });
export const CODE_HUGE = codeRule('code_huge', '() => "x".repeat(2000000)', { output: { type: 'text' } });
export const CODE_POLLUTE = codeRule('code_pollute', '() => { Object.prototype.polluted = 1; return JSON.parse(\'{"a":1,"__proto__":{"b":2}}\'); }', {
  output: { type: { record: { a: 'number' } } },
});
