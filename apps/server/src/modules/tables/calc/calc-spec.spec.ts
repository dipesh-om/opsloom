import type { CalcSpec, ColumnDTO, RuleDefinition, TableMeta } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { PlatformError } from '../../../common/errors';
import { calcUsageRefs, checkUsageRefs, type CalcResolver, findCalcLoop, readersOf, throwIfProblems, validateCalc, validateChecks } from './calc-spec';

const tx = {} as Transaction<DB>;
const col = (key: string, type: string, over: Partial<ColumnDTO> = {}): ColumnDTO & { physicalName: string } =>
  ({ id: `id-${key}`, tableId: 't', key, label: key, type, position: 0, required: false, unique: false, defaultValue: null, options: {}, rules: {}, width: null, hidden: false, isSystem: false, linkTableId: null, linkOnDelete: null, statusWorkflowId: null, deletedAt: null, indexStatus: 'ready', calc: null, calcStatus: null, calcHiddenOverride: false, physicalName: `c_${key}`, ...over }) as never;

const table = (cols: ReturnType<typeof col>[]): TableMeta =>
  ({ table: { workspaceId: 'w', checks: [] }, columnsByKey: new Map(cols.map((c) => [c.key, c])) }) as unknown as TableMeta;

const rule = (inputs: RuleDefinition['inputs'], output: string): RuleDefinition =>
  ({ kind: 'expression', inputs, params: {}, body: { var: Object.keys(inputs)[0] }, output: { type: output }, tests: [] }) as unknown as RuleDefinition;

const resolver = (rules: Record<string, RuleDefinition>): CalcResolver => ({
  resolve: async (_t, _w, ref) => (rules[ref.key] ? { ruleId: ref.key, key: ref.key, versionNo: 1, effectiveFrom: '2020-01-01', definition: rules[ref.key] } : null),
  sourceFor: async () => ({ resolve: () => null, exists: () => false }),
});

const spec = (over: Partial<CalcSpec>): CalcSpec => ({ rule: 'r', pin: null, inputs: {}, asOf: null, ...over });
const codes = (ps: { code: string }[]) => ps.map((p) => p.code);

describe('[rules] validateCalc', () => {
  it.each(['member', 'file', 'created_by', 'updated_by', 'updated_at'])('refuses a calculated %s column', async (type) => {
    const anyRule = resolver({ r: rule({ x: { type: 'number', required: true } }, 'text') });
    const t = table([col('x', 'number'), col('y', type)]);
    expect(codes(await validateCalc(tx, t, 'y', spec({}), anyRule))).toContain('column_type');
  });

  const r = resolver({ r: rule({ x: { type: 'number', required: true } }, 'number'), money: rule({ amount: { type: 'currency', required: true } }, 'currency') });

  it('accepts a mapped, assignable calc and auto-maps by the same name', async () => {
    const t = table([col('x', 'number'), col('y', 'number')]);
    expect(await validateCalc(tx, t, 'y', spec({}), r)).toEqual([]);
  });

  it('[security] refuses a sensitive column as a calc input (mapped or same-name), a check column, and a calculated sensitive column', async () => {
    const rs = resolver({ r: rule({ x: { type: 'text', required: true } }, 'text') });
    const t = table([col('uid', 'sensitive'), col('x', 'sensitive'), col('y', 'text'), col('z', 'sensitive')]);
    expect(codes(await validateCalc(tx, t, 'y', spec({ inputs: { x: { column: 'uid' } } }), rs))).toContain('sensitive_input');
    expect(codes(await validateCalc(tx, t, 'y', spec({}), rs))).toContain('sensitive_input'); // auto-mapped by the input name "x"
    expect(codes(await validateCalc(tx, t, 'z', spec({}), rs))).toContain('column_type');
    const ck = [{ key: 'c1', columns: ['uid'], rule: 'r', pin: null, inputs: { x: { column: 'y' } }, severity: 'block', message: 'm' }] as never;
    expect(codes(await validateChecks(tx, t, ck, rs))).toContain('sensitive_input');
  });

  it('refuses an unknown rule', async () => {
    const t = table([col('y', 'number')]);
    expect(codes(await validateCalc(tx, t, 'y', spec({ rule: 'nope' }), r))).toContain('unknown_rule');
  });

  it('refuses a text column fed into a currency input', async () => {
    const t = table([col('label', 'text'), col('total', 'currency')]);
    const p = await validateCalc(tx, t, 'total', spec({ rule: 'money', inputs: { amount: { column: 'label' } } }), r);
    expect(codes(p)).toEqual(['type_mismatch']);
  });

  it('refuses an unmapped required input, an unknown column and a source a table does not take', async () => {
    const t = table([col('y', 'number')]);
    expect(codes(await validateCalc(tx, t, 'y', spec({}), r))).toEqual(['missing_input']);
    expect(codes(await validateCalc(tx, t, 'y', spec({ inputs: { x: { column: 'ghost' } } }), r))).toContain('unknown_column');
    expect(codes(await validateCalc(tx, t, 'y', spec({ inputs: { x: { input: 'a' } } }), r))).toContain('bad_source');
  });

  it('refuses an output that does not fit the column', async () => {
    const t = table([col('x', 'number'), col('y', 'text')]);
    expect(codes(await validateCalc(tx, t, 'y', spec({}), r))).toContain('type_mismatch');
  });

  it('asOf must be a date or datetime column', async () => {
    const t = table([col('x', 'number'), col('y', 'number'), col('d', 'date'), col('s', 'text')]);
    expect(await validateCalc(tx, t, 'y', spec({ asOf: { column: 'd' } }), r)).toEqual([]);
    expect(codes(await validateCalc(tx, t, 'y', spec({ asOf: { column: 's' } }), r))).toEqual(['type_mismatch']);
  });

  it('finds a loop a <- b <- a, and a column reading itself', async () => {
    const a = col('a', 'number', { calc: spec({ inputs: { x: { column: 'b' } } }) });
    const b = col('b', 'number');
    const t = table([a, b]);
    const p = await validateCalc(tx, t, 'b', spec({ inputs: { x: { column: 'a' } } }), r);
    expect(codes(p)).toEqual(['calc_loop']);
    expect(p[0].message).toContain('a → b → a');
    expect(codes(await validateCalc(tx, table([b]), 'b', spec({ inputs: { x: { column: 'b' } } }), r))).toEqual(['calc_loop']);
  });

  it('refuses required, unique or default on a calculated column and calc on a link', async () => {
    const t = table([col('x', 'number'), col('y', 'number', { required: true })]);
    expect(codes(await validateCalc(tx, t, 'y', spec({}), r))).toEqual(['column_constraint']);
    expect(codes(await validateCalc(tx, table([col('x', 'number'), col('l', 'link')]), 'l', spec({}), r))).toContain('column_type');
  });

  it('checks an inline expression', async () => {
    const t = table([col('x', 'number'), col('y', 'number')]);
    const ok = await validateCalc(tx, t, 'y', { expression: { '+': [{ var: 'km' }, 1] }, pin: null, inputs: { km: { column: 'x' } }, asOf: null }, r);
    expect(ok).toEqual([]);
  });
});

describe('[rules] validateChecks', () => {
  const r = resolver({ ok: rule({ x: { type: 'number', required: true } }, 'boolean'), num: rule({ x: { type: 'number', required: true } }, 'number') });
  const t = table([col('x', 'number')]);
  const check = (over: object) => ({ key: 'c', label: 'c', rule: 'ok', severity: 'block' as const, message: 'm', columns: ['x'], ...over });

  it('accepts a boolean rule over existing columns', async () => {
    expect(await validateChecks(tx, t, [check({})], r)).toEqual([]);
  });
  it('refuses a non-boolean output, a missing column and a duplicate key', async () => {
    expect(codes(await validateChecks(tx, t, [check({ rule: 'num' })], r))).toEqual(['type_mismatch']);
    expect(codes(await validateChecks(tx, t, [check({ columns: ['ghost'] })], r))).toEqual(['unknown_column']);
    expect(codes(await validateChecks(tx, t, [check({}), check({})], r))).toEqual(['duplicate_key']);
  });
});

describe('[rules] validateChecks: a previous source', () => {
  const r = resolver({
    ok: rule({ x: { type: 'number', required: false } }, 'boolean'),
    req: rule({ x: { type: 'number', required: true } }, 'boolean'),
    dflt: rule({ x: { type: 'number', required: false, default: 0 } }, 'boolean'),
  });
  const t = table([col('amount', 'number'), col('remark', 'text'), col('uid', 'sensitive')]);
  const check = (over: object) => ({ key: 'c', label: 'c', severity: 'warn' as const, message: 'm', columns: [], ...over });
  const was = (k: string) => ({ x: { previous: k } }) as never;

  it('[rules] accepts a rule input fed by the previous value of a column, and an inline expression comparing it with the new value', async () => {
    expect(await validateChecks(tx, t, [check({ rule: 'ok', inputs: was('amount') })], r)).toEqual([]);
    const expr = { or: [{ '==': [{ var: 'was' }, { var: 'amount' }] }, { '!': { '!': [{ var: 'remark' }] } }] };
    const inputs = { was: { previous: 'amount' }, amount: { column: 'amount' }, remark: { column: 'remark' } };
    expect(await validateChecks(tx, t, [check({ expression: expr, inputs })], r)).toEqual([]);
  });
  it('[rules] refuses a previous input of a column the table does not have', async () => {
    expect(codes(await validateChecks(tx, t, [check({ rule: 'ok', inputs: was('ghost') })], r))).toEqual(['unknown_column']);
  });
  it('[rules] refuses a required rule input fed by previous (an insert gives it empty)', async () => {
    expect(codes(await validateChecks(tx, t, [check({ rule: 'req', inputs: was('amount') })], r))).toEqual(['previous_input_required']);
  });
  it('[rules] refuses a rule input with a default fed by previous (the default would apply on an insert)', async () => {
    expect(codes(await validateChecks(tx, t, [check({ rule: 'dflt', inputs: was('amount') })], r))).toEqual(['previous_input_default']);
  });
  it('[security] refuses the previous value of a sensitive column', async () => {
    expect(codes(await validateChecks(tx, t, [check({ rule: 'ok', inputs: was('uid') })], r))).toContain('sensitive_input');
  });
  it('[rules] a previous input is type-checked like a column input', async () => {
    expect(codes(await validateChecks(tx, t, [check({ rule: 'ok', inputs: was('remark') })], r))).toEqual(['type_mismatch']);
  });
  it('[rules] a calculated column cannot read previous', async () => {
    const rs = resolver({ r: rule({ x: { type: 'number', required: true } }, 'number') });
    const tt = table([col('amount', 'number'), col('y', 'number')]);
    expect(codes(await validateCalc(tx, tt, 'y', spec({ inputs: { x: { previous: 'amount' } } as never }), rs))).toContain('bad_source');
  });
  it('[rules] a column read only through previous has its check as a reader (removal and retype are guarded)', async () => {
    const tt = { table: { workspaceId: 'w', checks: [check({ rule: 'ok', inputs: was('amount') })] }, columnsByKey: t.columnsByKey } as unknown as TableMeta;
    const found = await readersOf(tx, tt, 'amount', r);
    expect(found.checks.map((c) => c.key)).toEqual(['c']);
    expect((await readersOf(tx, tt, 'remark', r)).checks).toEqual([]);
  });
});

describe('[rules] calc helpers', () => {
  it('findCalcLoop ignores non-calc leaves', () => {
    expect(findCalcLoop(new Map([['a', new Set(['x'])]]))).toBeNull();
    expect(findCalcLoop(new Map([['a', new Set(['b'])], ['b', new Set(['c'])], ['c', new Set(['a'])]]))).toEqual(['a', 'b', 'c', 'a']);
  });
  it('throwIfProblems is 422 invalid_calc with the problems', () => {
    try {
      throwIfProblems([{ level: 'error', code: 'x', message: 'bad' }]);
      throw new Error('no throw');
    } catch (e) {
      expect(e).toBeInstanceOf(PlatformError);
      expect((e as PlatformError).code).toBe('invalid_calc');
    }
  });
  it('usage refs: a rule calc, inline calls, checks', () => {
    expect(calcUsageRefs(spec({ pin: 2 }))).toEqual([{ ruleKey: 'r', path: '/calc/rule', pin: 2 }]);
    const refs = calcUsageRefs({ expression: { '+': [{ rule: ['fuel', { km: 1 }] }, 1] }, pin: null, inputs: {}, asOf: null });
    expect(refs.map((x) => x.ruleKey)).toEqual(['fuel']);
    expect(checkUsageRefs([{ key: 'c', label: 'c', rule: 'ok', severity: 'warn', message: 'm', columns: [] }])).toEqual([{ ruleKey: 'ok', path: '/checks/0/rule', pin: null }]);
  });
});
