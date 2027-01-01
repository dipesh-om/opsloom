import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { z } from 'zod';
import {
  CHECK_INPUT_SOURCES, CalcSpecSchema, CompareNoteRequestSchema, CompareReportDTOSchema, CompareRequestSchema, ENGINE_INPUT_SOURCES, LOGIC_LIMITS,
  RULE_KEY_RE, RowCheckSchema, RuleAsOfSchema, RuleCreateRequestSchema, RuleDTOSchema, RuleDefinitionSchema,
  RuleDetailDTOSchema, RuleDiffDTOSchema, RuleDraftSaveDTOSchema, RuleDraftSaveRequestSchema, RuleExplainDTOSchema,
  RuleExplainRequestSchema, RuleImpactDTOSchema, RuleImpactRequestSchema, RuleInputMappingSchema, RuleIssueSchema,
  RowCheckInputMappingSchema, RulePublishRequestSchema, RuleRefSchema, RuleTestsRunDTOSchema, RuleTryDTOSchema, RuleTryRequestSchema,
  RuleUsageDTOSchema, RuleVersionDTOSchema, TABLE_INPUT_SOURCES, TableRulesDTOSchema,
} from './rules.ts';
import { SyncMappingSchema } from './inflow.ts';
import { TransformSchema } from './transform.ts';
import { RowDTOSchema, RowOriginEnum } from './cells.ts';
import { ColumnDTOSchema } from './columns.ts';
import { TableDTOSchema } from './tables.ts';
import { ERROR_CODES } from './errors.ts';
import { PERMISSION_KEYS } from './permissions.ts';
import { WorkspaceSettingsSchema } from './workspace.ts';
import type { RuleDefinition } from './rules.ts';

// The hand-written type and the schema agree (compile time, both ways).
type Parsed = z.infer<typeof RuleDefinitionSchema>;
export const _toType = (x: Parsed): RuleDefinition => x;
export const _toParsed = (x: RuleDefinition): Parsed => x;

const FUEL = {
  kind: 'expression',
  inputs: { visit_km: { type: 'number', required: true } },
  params: { base_km_per_day: { type: 'number', value: 15 }, rate_per_km: { type: 'currency', value: 5 } },
  body: { '*': [{ '+': [{ var: 'visit_km' }, { param: 'base_km_per_day' }] }, { param: 'rate_per_km' }] },
  output: { type: 'currency' },
  tests: [{ name: '185 km', input: { visit_km: 185 }, expect: 1000 }],
};

describe('[rules] definition schemas', () => {
  test('a travel_allowance expression rule parses', () => assert.equal(RuleDefinitionSchema.safeParse(FUEL).success, true));
  test('as_of is reserved and names may not clash', () => {
    assert.equal(RuleDefinitionSchema.safeParse({ ...FUEL, inputs: { as_of: { type: 'date', required: true } } }).success, false);
    assert.equal(RuleDefinitionSchema.safeParse({ ...FUEL, inputs: { rate_per_km: { type: 'number', required: true } } }).success, false);
  });
  test('the body follows the kind', () =>
    assert.equal(RuleDefinitionSchema.safeParse({ ...FUEL, kind: 'term_list' }).success, false));
  test('key rule', () => {
    assert.match('travel_allowance', RULE_KEY_RE);
    assert.doesNotMatch('Fuel', RULE_KEY_RE);
    assert.doesNotMatch('a', RULE_KEY_RE);
  });
  test('the other kinds parse with their bodies', () => {
    const base = { inputs: { balance: { type: 'number', required: true } }, params: {}, output: { type: 'text' }, tests: [] };
    const table = { hitPolicy: 'first', inputs: [{ name: 'balance', expr: { var: 'balance' } }], outputs: [{ name: 'band', type: 'text' }],
      rows: [{ tests: [{ '>=': [10] }, null], outputs: ['red'] }], default: ['green'] };
    assert.equal(RuleDefinitionSchema.safeParse({ ...base, kind: 'decision_table', body: table }).success, true);
    assert.equal(RuleDefinitionSchema.safeParse({ ...base, kind: 'decision_table', body: { ...table, hitPolicy: 'all' } }).success, false);
    const terms = { lines: [{ sign: -1, source: { var: 'tip' } }], brackets: [{ lines: [0], when: true }], round: 2 };
    assert.equal(RuleDefinitionSchema.safeParse({ ...base, kind: 'term_list', body: terms }).success, true);
    assert.equal(RuleDefinitionSchema.safeParse({ ...base, kind: 'term_list', body: { ...terms, lines: [{ sign: 2, source: true }] } }).success, false);
    assert.equal(RuleDefinitionSchema.safeParse({ ...base, kind: 'code', body: { language: 'js', source: '(i) => 1' } }).success, true);
  });
  test('a decision-table output may not be named __proto__, constructor or prototype', () => {
    const base = { inputs: { balance: { type: 'number', required: true } }, params: {}, output: { type: 'text' }, tests: [] };
    const table = (name: string) => ({ hitPolicy: 'first', inputs: [{ name: 'balance', expr: { var: 'balance' } }], outputs: [{ name, type: 'text' }], rows: [], default: ['green'] });
    const parse = (name: string) => RuleDefinitionSchema.safeParse({ ...base, kind: 'decision_table', body: table(name) });
    assert.equal(parse('band').success, true);
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      const r = parse(name);
      assert.equal(r.success, false);
      if (!r.success) {
        assert.match(r.error.issues[0].message, new RegExp(`"${name}" is reserved`));
        assert.deepEqual(r.error.issues[0].path, ['body', 'outputs', 0, 'name']);
      }
    }
  });
  test('an input, or a field of a record type, may not be named constructor or prototype (a var path never reads it)', () => {
    // Both names pass RULE_KEY_RE, but `var` refuses them as path segments, so the value would read as empty and a
    // `{var: [name, 0]}` would silently give 0. Params are read by name (not by path) and stay allowed.
    const base = { kind: 'expression', params: {}, output: { type: 'number' }, tests: [], body: { '+': [1, 1] } };
    for (const name of ['constructor', 'prototype']) {
      const asInput = RuleDefinitionSchema.safeParse({ ...base, inputs: { [name]: { type: 'number', required: true } } });
      assert.equal(asInput.success, false, name);
      if (!asInput.success) {
        assert.deepEqual(asInput.error.issues[0].path, ['inputs', name]);
        assert.match(asInput.error.issues[0].message, new RegExp(`"${name}" is reserved`));
      }
      const field = { type: { record: { a: 'number', [name]: 'number' } }, required: true };
      const inRecord = RuleDefinitionSchema.safeParse({ ...base, inputs: { rec: field } });
      assert.equal(inRecord.success, false, name);
      if (!inRecord.success) {
        assert.deepEqual(inRecord.error.issues[0].path, ['inputs', 'rec', 'type', 'record', name]);
        assert.match(inRecord.error.issues[0].message, new RegExp(`"${name}" is reserved`));
      }
      const nested = RuleDefinitionSchema.safeParse({ ...base, inputs: {}, output: { type: { list: { record: { [name]: 'number' } } } } });
      assert.equal(nested.success, false, name);
      if (!nested.success) assert.deepEqual(nested.error.issues[0].path, ['output', 'type', 'list', 'record', name]);
      assert.equal(RuleDefinitionSchema.safeParse({ ...base, inputs: {}, params: { [name]: { type: 'number', value: 1 } } }).success, true, name);
    }
    for (const name of ['constructor_id', 'proto', 'prototypes']) {
      assert.equal(RuleDefinitionSchema.safeParse({ ...base, inputs: { [name]: { type: { record: { [name]: 'number' } }, required: true } } }).success, true, name);
    }
  });
  test('limits are the spec values', () =>
    assert.deepEqual(LOGIC_LIMITS, {
      nodes: 5000, depth: 64, tableRows: 1000, termLines: 200, ops: 100000, listItems: 10000,
      textBytes: 102400, outputBytes: 1048576, callDepth: 10,
    }));
  test('a misspelt body or declaration field is refused, not silently dropped', () => {
    const base = { inputs: { tip: { type: 'currency', required: true } }, params: {}, output: { type: 'currency' }, tests: [] };
    const line = { sign: 1, source: { var: 'tip' } };
    const ok = (body: unknown, kind = 'term_list') => RuleDefinitionSchema.safeParse({ ...base, kind, body }).success;
    assert.equal(ok({ lines: [line], round: 2 }), true);
    assert.equal(ok({ lines: [{ ...line, multipler: 0.5 }], round: 2 }), false);
    assert.equal(ok({ lines: [line], round: 2, bracket: [] }), false);
    assert.equal(ok({ lines: [line], brackets: [{ lines: [0], when: true, whn: false }], round: 2 }), false);
    assert.equal(ok({ language: 'js', source: '() => 1', sorce: '' }, 'code'), false);
    assert.equal(ok({ hitPolicy: 'first', inputs: [], outputs: [], rows: [], defualt: [] }, 'decision_table'), false);
    assert.equal(ok({ hitPolicy: 'first', inputs: [], outputs: [], rows: [{ tests: [], outputs: [], output: [] }] }, 'decision_table'), false);
    const typo = { ...base, inputs: { tip: { type: 'currency', required: false, defualt: 0 } }, kind: 'term_list', body: { lines: [line], round: 2 } };
    assert.equal(RuleDefinitionSchema.safeParse(typo).success, false);
    assert.equal(RuleDefinitionSchema.safeParse({ ...typo, inputs: { Tip: { type: 'currency', required: true } } }).success, false);
  });
});

// ---- API DTOs (Task 20) ----------------------------------------------------------------------------------------

const ok = (schema: { safeParse: (x: unknown) => { success: boolean } }, x: unknown) => schema.safeParse(x).success;
const VERSION = {
  id: 'v1', ruleId: 'r1', versionNo: 2, status: 'published', effectiveFrom: '2026-10-02', inputs: {}, params: {},
  body: { var: 'x' }, output: { type: 'number' }, tests: [], contentHash: 'abc', editedBy: null,
  editedAt: '2026-10-01T00:00:00Z', publishedBy: 'u1', publishedAt: '2026-10-01T00:00:00Z',
};
const RULE = {
  id: 'r1', workspaceId: 'w1', key: 'travel_allowance', name: 'Fuel', kind: 'expression', description: null, createdBy: null,
  createdAt: '2026-10-01T00:00:00Z', archivedAt: null, inForce: { versionNo: 2, effectiveFrom: '2026-10-02' },
  latest: { versionNo: 2, effectiveFrom: '2026-10-02' }, draft: null, testsCount: 1, usageCount: 0,
};
const TRACE = { rule: { key: 'k', versionNo: 1, kind: 'expression' }, asOf: '2026-10-02', input: {}, value: 1, errors: [], nodes: [], calls: [] };

describe('[rules] API DTOs', () => {
  test('rule, version and detail', () => {
    assert.equal(ok(RuleDTOSchema, RULE), true);
    assert.equal(ok(RuleDTOSchema, { ...RULE, kind: 'sheet' }), false);
    assert.equal(ok(RuleDTOSchema, { ...RULE, usageCount: undefined }), false);
    assert.equal(ok(RuleVersionDTOSchema, VERSION), true);
    assert.equal(ok(RuleVersionDTOSchema, { ...VERSION, status: 'live' }), false);
    assert.equal(ok(RuleDetailDTOSchema, { rule: RULE, versions: [VERSION], draft: null }), true);
    assert.equal(ok(RuleDetailDTOSchema, { rule: RULE, versions: [{ ...VERSION, status: 'nope' }], draft: null }), false);
    const callee = { ruleId: 'r2', key: 'base_fare', name: 'Base fare', archived: false };
    assert.equal(ok(RuleDetailDTOSchema, { rule: RULE, versions: [VERSION], draft: null, callees: [callee] }), true);
    assert.equal(ok(RuleDetailDTOSchema, { rule: RULE, versions: [VERSION], draft: null, callees: [] }), true);
    assert.equal(ok(RuleDetailDTOSchema, { rule: RULE, versions: [VERSION], draft: null, callees: [{ ...callee, key: 'Bad Key' }] }), false);
    assert.equal(ok(RuleDetailDTOSchema, { rule: RULE, versions: [VERSION], draft: null, callees: [{ ...callee, extra: 1 }] }), false);
    assert.equal(ok(RuleDetailDTOSchema, { rule: RULE, versions: [VERSION], draft: null, callees: Array(101).fill(callee) }), false);
    assert.equal(ok(RuleRefSchema, { key: 'a_b', version: 3 }), true);
    assert.equal(ok(RuleRefSchema, { key: 'A' }), false);
  });
  test('input sources, calc spec (rule xor expression) and row checks', () => {
    assert.equal(ok(RuleInputMappingSchema, { km: { column: 'km' }, c: { const: 5 }, l: { link: 'driver', column: 'rate' }, e: { expr: { var: 'x' } } }), true);
    assert.equal(ok(RuleInputMappingSchema, { km: { nonsense: 1 } }), false);
    assert.deepEqual([...TABLE_INPUT_SOURCES], ['column', 'const']);
    assert.equal(ENGINE_INPUT_SOURCES.length, 9);
    assert.equal(ok(RuleAsOfSchema, { column: 'd' }), true);
    assert.equal(ok(RuleAsOfSchema, { other: 'd' }), false);
    const calc = { rule: 'travel_allowance', pin: null, inputs: { visit_km: { column: 'km' } }, asOf: null };
    assert.equal(ok(CalcSpecSchema, calc), true);
    assert.equal(ok(CalcSpecSchema, { ...calc, rule: undefined, expression: { var: 'x' } }), true);
    assert.equal(ok(CalcSpecSchema, { ...calc, expression: { var: 'x' } }), false, 'both rule and expression');
    assert.equal(ok(CalcSpecSchema, { pin: null, inputs: {}, asOf: null }), false, 'neither');
    const check = { key: 'km_ok', label: 'KM', rule: 'km_check', severity: 'block', message: 'Too many', columns: ['km'] };
    assert.equal(ok(RowCheckSchema, check), true);
    assert.equal(ok(RowCheckSchema, { ...check, expression: true }), false);
    assert.equal(ok(RowCheckSchema, { ...check, key: 'Bad' }), false);
    assert.equal(ok(RowCheckSchema, { ...check, severity: 'info' }), false);
    assert.equal(ok(RuleIssueSchema, { kind: 'check', key: 'km_ok', code: 'check_failed', message: 'x', severity: 'warn', at: 't' }), true);
    assert.equal(ok(RuleIssueSchema, { kind: 'calc', key: 'k', code: 'weird', message: 'x', at: 't' }), false);
  });
  test('previous is an input source of a row check only', () => {
    assert.deepEqual([...CHECK_INPUT_SOURCES], ['column', 'const', 'previous']);
    assert.equal(ok(RowCheckInputMappingSchema, { was: { previous: 'amount' }, amount: { column: 'amount' } }), true);
    assert.equal(ok(RowCheckInputMappingSchema, { was: { previous: 1 } }), false);
    const check = { key: 'amount_remark', label: 'A', expression: true, inputs: { was: { previous: 'amount' } }, severity: 'block', message: 'Say why', columns: ['remark'] };
    assert.equal(ok(RowCheckSchema, check), true);
    // nothing else takes it: a calculated column, a workflow rule transform, an Inflow sync input
    assert.equal(ok(CalcSpecSchema, { rule: 'r', pin: null, inputs: { was: { previous: 'amount' } }, asOf: null }), false, 'calculated column');
    assert.equal(ok(RuleInputMappingSchema, { was: { previous: 'amount' } }), false, 'the shared mapping');
    assert.equal(ok(TransformSchema, { key: 't', rule: 'r', inputs: { was: { previous: 'amount' } }, map: {} }), false, 'workflow rule transform');
    assert.equal(ok(SyncMappingSchema, { source: '$.a', columnId: 'c', transform: { rule: 'r', inputs: { was: { previous: 'amount' } } } }), false, 'Inflow sync');
  });
  test('try, tests run, impact', () => {
    assert.equal(ok(RuleTryRequestSchema, { input: { a: 1 }, asOf: '2026-10-02' }), true);
    assert.equal(ok(RuleTryRequestSchema, { input: { a: 1 }, asOf: 'yesterday' }), false);
    assert.equal(ok(RuleTryDTOSchema, { value: 1000, errors: [], trace: TRACE }), true);
    assert.equal(ok(RuleTryDTOSchema, { value: 1, errors: [] }), false);
    assert.equal(ok(RuleTestsRunDTOSchema, { passed: 1, failed: 0, results: [{ name: 'a', ok: true, value: 1, errors: [] }] }), true);
    assert.equal(ok(RuleTestsRunDTOSchema, { passed: 1, failed: 0, results: [{ name: 'a' }] }), false);
    assert.equal(ok(RuleImpactRequestSchema, { tableId: 't1', columnKey: 'c' }), true);
    assert.equal(ok(RuleImpactRequestSchema, { inputs: [{ a: 1 }], asOf: '2026-10-02' }), true);
    assert.equal(ok(RuleImpactRequestSchema, {}), false);
    const impact = { sampled: false, rowsEvaluated: 2, rowsChanged: 1, outputType: 'number', totalChange: 5, largest: [{ rowId: null, index: 0, before: 1, after: 6, delta: 5 }], errors: [], moves: null };
    assert.equal(ok(RuleImpactDTOSchema, impact), true);
    assert.equal(ok(RuleImpactDTOSchema, { ...impact, rowsChanged: 'one' }), false);
  });
  test('publish, usage, diff, explain', () => {
    assert.equal(ok(RulePublishRequestSchema, { effectiveFrom: '2026-10-02' }), true);
    assert.equal(ok(RulePublishRequestSchema, { effectiveFrom: '02/10/2026' }), false);
    const usage = { consumerKind: 'column', consumerId: 'c1', consumerPath: 'calc', follows: true, pinnedVersionNo: null, label: 'Fuel' };
    assert.equal(ok(RuleUsageDTOSchema, usage), true);
    assert.equal(ok(RuleUsageDTOSchema, { ...usage, consumerKind: 'dashboard' }), false);
    assert.equal(ok(RuleUsageDTOSchema, { ...usage, owner: { tableId: 't1', columnKey: 'fuel' } }), true);
    assert.equal(ok(RuleUsageDTOSchema, { ...usage, owner: {} }), true);
    assert.equal(ok(RuleUsageDTOSchema, { ...usage, owner: { tableId: 't1', secret: 1 } }), false);
    assert.equal(ok(RuleUsageDTOSchema, { ...usage, owner: { tableId: 5 } }), false);
    // hardening 3: a consumer the viewer cannot see has a null label and `hidden: true` (additive; `hidden` is only ever true)
    assert.equal(ok(RuleUsageDTOSchema, { ...usage, label: null, hidden: true }), true);
    assert.equal(ok(RuleUsageDTOSchema, { ...usage, hidden: false }), false);
    assert.equal(ok(RuleUsageDTOSchema, { ...usage, label: 5 }), false);
    const diff = { a: 1, b: 2, params: [{ name: 'free', before: 15, after: 20 }], inputs: [], output: null, body: { kind: 'text', before: 'a', after: 'a' } };
    assert.equal(ok(RuleDiffDTOSchema, diff), true);
    assert.equal(ok(RuleDiffDTOSchema, { ...diff, body: { kind: 'pdf' } }), false);
    assert.equal(ok(RuleExplainRequestSchema, { tableId: 't', rowId: 'r', columnKey: 'c' }), true);
    assert.equal(ok(RuleExplainRequestSchema, { tableId: 't', rowId: 'r' }), false);
    const explain = { trace: TRACE, inputs: [{ name: 'km', value: 5, origin: { column: 'km', historyId: null, at: null, actorId: null, origin: 'ui' } }, { name: 'c', value: 1, origin: { const: true } }], stored: 5, matchesStored: true };
    assert.equal(ok(RuleExplainDTOSchema, explain), true);
    assert.equal(ok(RuleExplainDTOSchema, { ...explain, matchesStored: 'yes' }), false);
  });
  test('compare, create, draft save, table rules', () => {
    const report = { id: 'c1', workspaceId: 'w', tableId: 't', columnKey: 'c', ruleId: 'r', versionNo: 1, status: 'ready', counts: { rows: 1, equal: 0, different: 1, errors: 0 }, differences: [{ rowId: 'r', stored: 1, computed: 2, difference: 1, suggestedCause: null, note: null }], signedOffBy: null, signedOffAt: null, createdAt: 't' };
    assert.equal(ok(CompareReportDTOSchema, report), true);
    assert.equal(ok(CompareReportDTOSchema, { ...report, status: 'done' }), false);
    assert.equal(ok(CompareRequestSchema, { tableId: 't', columnKey: 'c' }), true);
    assert.equal(ok(CompareNoteRequestSchema, { rowId: 'r', note: 'rounding' }), true);
    assert.equal(ok(CompareNoteRequestSchema, { rowId: 'r' }), false);
    assert.equal(ok(RuleCreateRequestSchema, { key: 'travel_allowance', name: 'Fuel', kind: 'expression' }), true);
    assert.equal(ok(RuleCreateRequestSchema, { key: '', name: 'Fuel', kind: 'expression' }), false, 'the key format is the service\'s invalid_key');
    assert.equal(ok(RuleCreateRequestSchema, { key: 'Fuel', name: 'Fuel', kind: 'expression' }), true);
    assert.equal(ok(RuleCreateRequestSchema, { key: 'fuel', name: '', kind: 'expression' }), false);
    const save = { inputs: {}, params: {}, body: { eval: [] }, output: { type: 'number' }, tests: [] };
    assert.equal(ok(RuleDraftSaveRequestSchema, save), true, 'body is unknown: problems come back from validateRule');
    assert.equal(ok(RuleDraftSaveRequestSchema, { ...save, output: 'number' }), false);
    assert.equal(ok(RuleDraftSaveDTOSchema, { draft: { ...VERSION, status: 'draft', versionNo: null, effectiveFrom: null, publishedBy: null, publishedAt: null }, problems: [{ level: 'error', code: 'x', message: 'y' }] }), true);
    const def = { kind: 'expression', inputs: {}, params: {}, body: { var: 'x' }, output: { type: 'number' }, tests: [] };
    assert.equal(ok(TableRulesDTOSchema, { rules: [{ key: 'a_b', versionNo: 1, effectiveFrom: '2026-10-02', definition: def }] }), true);
    assert.equal(ok(TableRulesDTOSchema, { rules: [{ key: 'a_b', versionNo: 1, effectiveFrom: '2026-10-02', definition: { ...def, kind: 'x' } }] }), false);
  });
  test('error codes, permissions and the setting', () => {
    for (const code of ['rule_error', 'rule_callers_break', 'invalid_effective_date', 'invalid_calc', 'column_calculated'] as const) {
      assert.deepEqual(ERROR_CODES[code], { family: 'PT422', status: 422 }, code);
    }
    assert.deepEqual(PERMISSION_KEYS.slice(17, 19), ['manage_rules', 'publish_rules']);
    assert.equal(WorkspaceSettingsSchema.safeParse({ rules: { publisherMustDiffer: true } }).success, true);
    assert.equal(WorkspaceSettingsSchema.safeParse({ rules: { publisherMustDiffer: 'yes' } }).success, false);
  });
});

describe('[rules] calc DTO fields (0013)', () => {
  test('RowOrigin accepts recompute', () => assert.equal(RowOriginEnum.safeParse('recompute').success, true));
  test('ColumnDTO carries calc, calcStatus and calcHiddenOverride', () => {
    const base = ColumnDTOSchema.shape;
    assert.ok('calc' in base && 'calcStatus' in base && 'calcHiddenOverride' in base);
    assert.equal(base.calcStatus.safeParse('computing').success, true);
    assert.equal(base.calcStatus.safeParse(null).success, true);
    assert.equal(base.calcStatus.safeParse('bogus').success, false);
    assert.equal(base.calcHiddenOverride.safeParse(null).success, false);
  });
  test('TableDTO carries checks and RowDTO carries ruleIssues', () => {
    assert.equal(TableDTOSchema.shape.checks.safeParse([]).success, true);
    assert.equal(TableDTOSchema.shape.checks.safeParse([{ key: 'k' }]).success, false);
    const issue = { kind: 'calc', key: 'travel_amount', code: 'check_failed', message: 'm', at: '2026-10-01T00:00:00Z' };
    assert.equal(RowDTOSchema.shape.ruleIssues.safeParse([issue]).success, true);
    assert.equal(RowDTOSchema.shape.ruleIssues.safeParse([{ kind: 'x' }]).success, false);
  });
});
