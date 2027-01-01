import type { CommitEffect, TableMeta } from '@wb/types';
import { FOR_EACH_MAX } from '@wb/types';
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type QueryResult } from 'kysely';
import type { DB } from '../../../../db/schema.generated';
import { PlatformError } from '../../../../common/errors';
import { buildRoot } from '../../roots';
import { passes } from '../../templates';
import { renderFiredInput } from './render-value';
import { invalidDefinition } from '../../graph-check';
import { afterCommit, closeAfterCommit, openAfterCommit } from '../../../../db/after-commit';
import { activeEffectChain, asEffectError, assertFiredShape, newChain, assertNoEngineColumns, evaluateEffects, renderEffectValues, UNIQUE_COLLISION_PREFIX, uniqueConstraintName, pickUniqueIndexes } from './commit-effects';

const COL_ID = '01890000-0000-7000-8000-00000000abcd';
const HEX = COL_ID.replace(/-/g, '');
const meta = (indexStatus = 'ready'): TableMeta =>
  ({
    columnsByKey: new Map<string, unknown>([
      ['slot', { id: COL_ID, key: 'slot', type: 'text', indexStatus }],
      ['qty', { id: COL_ID.replace('abcd', 'dcba'), key: 'qty', type: 'number', indexStatus }],
      ['stage', { id: 'x', key: 'stage', type: 'status', indexStatus: 'ready' }],
    ]),
  }) as unknown as TableMeta;
const effect = { key: 'mk', kind: 'create_row', table: 't' } as CommitEffect;
const collision = (details: Record<string, unknown>): PlatformError => new PlatformError('invalid_values', 'Some values are invalid', details);

describe('[engine] commit effects: error translation and guards', () => {
  test('a unique collision (RowWriter text) is 409 duplicate_key with the catalog index name and the column', () => {
    const out = asEffectError(effect, collision({ errors: { slot: `${UNIQUE_COLLISION_PREFIX} REC-7` } }), meta()) as PlatformError;
    expect(out.code).toBe('duplicate_key');
    // without a catalog lookup the derivation is the fallback: a text column is a ci_trim expression index, `ux_<hex>`
    expect(out.details).toMatchObject({ effect: 'mk', column: 'slot', constraint: `ux_${HEX}` });
  });
  test('the real catalog name wins over the derivation (an empty-table index stays ux_ although index_status is ready)', () => {
    const qtyHex = HEX.replace('abcd', 'dcba');
    expect(uniqueConstraintName(meta(), 'qty', new Map([['qty', `ux_${qtyHex}`]]))).toBe(`ux_${qtyHex}`);
    expect(uniqueConstraintName(meta(), 'qty', new Map([['qty', `uq_${qtyHex}`]]))).toBe(`uq_${qtyHex}`);
    const out = asEffectError(effect, collision({ errors: { qty: `${UNIQUE_COLLISION_PREFIX} 5` } }), meta(), new Map([['qty', `ux_${qtyHex}`]])) as PlatformError;
    expect(out.details).toMatchObject({ column: 'qty', constraint: `ux_${qtyHex}` });
  });
  test('while the unique index is still building the constraint is the ux_ index', () => {
    expect(uniqueConstraintName(meta('building'), 'qty')).toBe(`ux_${HEX.replace('abcd', 'dcba')}`);
    const out = asEffectError(effect, collision({ errors: { slot: `${UNIQUE_COLLISION_PREFIX} another record` } }), meta('building')) as PlatformError;
    expect(out.details).toMatchObject({ constraint: `ux_${HEX}` });
  });
  test('structured details.column / details.constraint win over the text match', () => {
    const out = asEffectError(effect, collision({ column: 'slot', constraint: 'uq_custom' }), meta()) as PlatformError;
    expect(out.code).toBe('duplicate_key');
    expect(out.details).toMatchObject({ column: 'slot', constraint: 'uq_custom' });
  });
  test('other invalid_values errors and other codes keep their code and gain details.effect (innermost wins)', () => {
    const plain = asEffectError(effect, collision({ errors: { slot: 'Too long' } }), meta()) as PlatformError;
    expect([plain.code, (plain.details as { effect: string }).effect]).toEqual(['invalid_values', 'mk']);
    const inner = asEffectError(effect, new PlatformError('conflict', 'x', { effect: 'inner' }), meta()) as PlatformError;
    expect((inner.details as { effect: string }).effect).toBe('inner');
  });
  test('nested checks_failed keys read outer/inner/check', () => {
    const inner = asEffectError({ ...effect, key: 'inner' }, new PlatformError('checks_failed', 'no', { failures: [{ key: 'free', message: 'no' }] }), null);
    const outer = asEffectError({ ...effect, key: 'outer' }, inner, null) as PlatformError;
    expect((outer.details as { failures: { key: string }[] }).failures[0].key).toBe('outer/inner/free');
  });
  test('an update_row can never write an engine (status) column', () => {
    expect(() => assertNoEngineColumns(effect, meta(), { slot: 'x' })).not.toThrow();
    expect(() => assertNoEngineColumns(effect, meta(), { slot: 'x', stage: 'done' })).toThrow(/engine-managed column "stage"/);
  });
});

describe('[rules] effect conditions with a failing rule call', () => {
  test('[rules] an evaluation error fails the commit as an invalid definition, without quoting values', async () => {
    const scope = { ws: 'w', run: { id: 'r', run_no: 1, workflow_id: 'wf', context: {}, depth: 0 }, row: null, actor: { kind: 'workflow', workflowId: 'wf', userId: null }, rules: { rules: { resolve: () => null, exists: () => false } as never, asOf: '2026-10-03' } };
    const e = { key: 'fx', kind: 'create_row', table: 't', condition: { rule: ['missing', { amount: 'secret-value' }] } } as unknown as CommitEffect;
    const err = await evaluateEffects({} as never, {} as never, scope as never, [e], {} as never, []).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(PlatformError);
    expect(JSON.stringify((err as PlatformError).details)).toContain('effect_shape');
    expect(JSON.stringify((err as PlatformError).details)).not.toContain('secret-value');
  });
});

describe('[rules] effect {expr} values', () => {
  const refund = { key: 'ledger', kind: 'create_row', table: 'ledger', condition: { var: 'transforms.refund.allowed' }, values: { amount: { expr: { '-': [0, { var: 'transforms.refund.amount' }] } }, note: 'refund' } } as unknown as CommitEffect;
  const root = (allowed: boolean) => buildRoot({ row: { ref: 'R-1' }, run: undefined, input: {}, actor: { id: 'u', kind: 'user', roles: [], attributes: {} }, calls: {}, transforms: { refund: { allowed, amount: 100 } } } as never);

  test('[rules] the effect is evaluated only when the transform allowed it, and the value is the negated amount', () => {
    expect(passes(refund.condition, root(true))).toBe(true);
    expect(passes(refund.condition, root(false))).toBe(false);
    expect(renderEffectValues(refund, root(true))).toEqual({ amount: -100, note: 'refund' });
  });

  test('[rules] an {expr} value may call a rule', () => {
    const rules = { rules: { resolve: (key: string) => (key === 'double' ? ({ key, versionNo: 1, definition: { kind: 'expression', inputs: { n: { type: 'number', required: true } }, params: {}, body: { '*': [{ var: 'n' }, 2] }, output: { type: 'number' }, tests: [] } } as never) : null), exists: (key: string) => key === 'double' } as never, asOf: '2026-10-03' };
    const e = { key: 'e', kind: 'create_row', table: 't', values: { v: { expr: { rule: ['double', { n: 21 }] } } } } as unknown as CommitEffect;
    expect(renderEffectValues(e, root(true), rules)).toEqual({ v: 42 });
  });

  test('[rules] a failing {expr} is 422 rule_error without the values, so the transition rolls back', () => {
    const e = { key: 'e', kind: 'create_row', table: 't', values: { v: { expr: { rule: ['missing', { n: 'secret-value' }] } } } } as unknown as CommitEffect;
    const rules = { rules: { resolve: () => null, exists: () => false } as never, asOf: '2026-10-03' };
    let err: unknown;
    try {
      renderEffectValues(e, root(true), rules);
    } catch (x) {
      err = x;
    }
    expect(err).toMatchObject({ code: 'rule_error', details: { effect: 'e', column: 'v' } });
    expect((err as PlatformError).message).not.toContain('secret-value');
    expect(asEffectError(e, err, null)).toMatchObject({ code: 'rule_error' });
    expect(JSON.stringify((err as PlatformError).details)).not.toContain('secret-value');
    for (const x of ((err as PlatformError).details as { errors: Record<string, unknown>[] }).errors) expect(Object.keys(x)).not.toContain('message');
  });
});

describe('[engine] uniqueIndexNames matching', () => {
  const idOf = (tail: string) => `01890000-0000-7000-8000-00000000${tail}`;
  const hexOf = (tail: string) => idOf(tail).replace(/-/g, '');
  // `name` and `name_first` are both unique; the physical name of one is a substring of the other
  const cols = [
    { key: 'name', id: idOf('0001'), physicalName: 'name' },
    { key: 'name_first', id: idOf('0002'), physicalName: 'name_first' },
  ];
  const rows = [
    { name: `ux_${hexOf('0002')}`, def: 'CREATE UNIQUE INDEX ... USING btree (lower(btrim(name_first)))' },
    { name: `uq_${hexOf('0001')}`, def: 'CREATE UNIQUE INDEX ... USING btree (name)' },
  ];
  test('matches by index name, never by a substring of the index definition', () => {
    const out = pickUniqueIndexes(cols as never, rows);
    expect(out.get('name')).toBe(`uq_${hexOf('0001')}`);
    expect(out.get('name_first')).toBe(`ux_${hexOf('0002')}`);
  });
  test('a column whose only index belongs to a longer-named column is absent, not mismatched', () => {
    const out = pickUniqueIndexes(cols as never, [rows[0]]);
    expect(out.has('name')).toBe(false);
    expect(out.get('name_first')).toBe(`ux_${hexOf('0002')}`);
  });
});

describe('[engine] an effect-fired transition: run-time shape guard', () => {
  const plain = { form_id: null, form_version_id: null, pre_calls: [], transforms: [] };
  test('a plain system-only transition passes', () => {
    expect(() => assertFiredShape('mk', 'ws_ready', plain)).not.toThrow();
  });
  test.each([
    ['transforms', { transforms: [{ key: 't' }] }],
    ['pre-calls', { pre_calls: [{ key: 'c' }] }],
    ['a form', { form_id: 'f1' }],
    ['a form version', { form_version_id: 'fv1' }],
  ])('a step with %s is refused as system_only_shape', (_n, over) => {
    expect(() => assertFiredShape('mk', 'ws_ready', { ...plain, ...over })).toThrow(/fired by effect "mk" but has a form, pre-calls or transforms/);
  });
});

describe('[engine] renderFiredInput', () => {
  const root = buildRoot({ row: { code: 'R-9', qty: 4 }, run: undefined, input: {}, actor: { id: 'u', kind: 'user', roles: [], attributes: {} }, calls: {} } as never);
  const fire = (input?: Record<string, unknown>) => ({ key: 'f', kind: 'fire_transition', table: 't', transitionKey: 'k', ...(input ? { input } : {}) }) as unknown as CommitEffect;

  test('no input is exactly {}', () => {
    expect(renderFiredInput(fire(), root)).toEqual({});
  });
  test('templates and {expr} values are rendered over the root', () => {
    expect(renderFiredInput(fire({ note: 'ref {{row.code}}', n: { expr: { '*': [{ var: 'row.qty' }, 2] } }, plain: 'x' }), root)).toEqual({ note: 'ref R-9', n: 8, plain: 'x' });
  });
  test('a failing {expr} is 422 rule_error', () => {
    const rules = { rules: { resolve: () => null, exists: () => false } as never, asOf: '2026-10-03' };
    expect(() => renderFiredInput(fire({ v: { expr: { rule: ['missing', {}] } } }), root, rules)).toThrow(expect.objectContaining({ code: 'rule_error' }));
  });
});

describe('[engine] for_each: items, budget, failure modes and result', () => {
  type Rec = { title: string };
  const TABLE = 't-lines';
  const lineMeta = { table: { id: TABLE }, schema: 's', physicalName: 'p', columnsByKey: new Map([['title', { id: COL_ID, key: 'title', type: 'text', unique: false, indexStatus: 'ready' }]]) } as unknown as TableMeta;
  /** A Kysely handle over a driver that records each statement; `fail(sql)` may throw to simulate the database. */
  const fakeTx = (fail: (text: string) => unknown = () => undefined) => {
    const log: string[] = [];
    const connection = {
      executeQuery: async <R>(q: { sql: string }): Promise<QueryResult<R>> => {
        log.push(q.sql);
        const err = fail(q.sql);
        if (err) throw err;
        return { rows: [] as R[] };
      },
      streamQuery: async function* () {},
    };
    const tx = new Kysely<DB>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createDriver: () => ({
          init: async () => {},
          acquireConnection: async () => connection,
          beginTransaction: async () => {},
          commitTransaction: async () => {},
          rollbackTransaction: async () => {},
          releaseConnection: async () => {},
          destroy: async () => {},
        }),
      },
    });
    return { tx, log };
  };
  /** A pg driver error (node-postgres DatabaseError shape: a SQLSTATE and a severity). */
  const pgError = (code: string): Error => Object.assign(new Error(`pg ${code}`), { code, severity: 'ERROR' });
  /** Deps whose RowWriter writes `{id: 'id-<title>'}`, or throws what `failOn[title]` gives. */
  const deps = (failOn: Record<string, () => unknown> = {}) => {
    const writes: Record<string, unknown>[] = [];
    const write = jest.fn(async (_tx: unknown, _meta: unknown, _rowId: unknown, values: Record<string, unknown>) => {
      const f = failOn[String(values.title)];
      if (f) throw f();
      writes.push(values);
      return { id: `id-${String(values.title)}`, values };
    });
    return { d: { catalog: { load: async () => lineMeta }, rows: { write } } as never, writes, write };
  };
  const scopeOf = (lines: unknown) =>
    ({
      ws: 'w',
      run: { id: 'r1', run_no: 1, workflow_id: 'wf', context: {}, depth: 0 },
      workflowKey: 'orders',
      transition: { key: 'go', name: 'Go' },
      fromKey: 'a',
      toKey: 'b',
      table: null,
      rowId: 'own',
      row: { id: 'own', code: 'O-1' },
      input: {},
      calls: {},
      transforms: { plan: lines === undefined ? {} : { lines } },
      actor: { kind: 'workflow', workflowId: 'wf', userId: null, roles: [], attributes: {} },
      now: '2026-11-26T00:00:00.000Z',
    }) as never;
  const items = (...titles: string[]): Rec[] => titles.map((title) => ({ title }));
  const forEach = (over: Partial<CommitEffect> = {}): CommitEffect =>
    ({ key: 'lines', kind: 'for_each', table: '', over: 'transforms.plan.lines', effect: { key: 'line', kind: 'create_row', table: TABLE, values: { title: '{{item.title}}', pos: '{{itemIndex}}', order: '{{row.id}}' } }, ...over }) as CommitEffect;
  const chain = () => newChain({ depth: 0, rootRunId: 'r1' }, { workflowId: 'wf', transitionKey: 'go', runId: 'r1' });
  const create = (key: string, values: Record<string, unknown> = { title: key }): CommitEffect => ({ key, kind: 'create_row', table: TABLE, values }) as CommitEffect;

  test('each item runs the inner create_row once, in list order, with item, itemIndex and the outer root in scope', async () => {
    const { tx } = fakeTx();
    const { d, writes } = deps();
    const steps = await evaluateEffects(tx as never, d, scopeOf(items('a', 'b', 'c')), [forEach()], chain(), []);
    expect(writes).toEqual([
      { title: 'a', pos: 0, order: 'own' },
      { title: 'b', pos: 1, order: 'own' },
      { title: 'c', pos: 2, order: 'own' },
    ]);
    expect(steps).toEqual([expect.objectContaining({ stage: 'commit', key: 'effect:lines', status: 'passed', detail: { count: 3, skipped: [] } })]);
  });

  test('a custom item name (as) is what the inner effect reads', async () => {
    const { tx } = fakeTx();
    const { d, writes } = deps();
    const e = forEach({ as: 'line', effect: create('line', { title: '{{line.title}}' }) });
    await evaluateEffects(tx as never, d, scopeOf(items('x')), [e], chain(), []);
    expect(writes).toEqual([{ title: 'x' }]);
  });

  test('the result { count, ids, skipped } is effects.<key> for the later effects', async () => {
    const { tx } = fakeTx();
    const { d, writes } = deps();
    const after = create('summary', { title: 'n={{effects.lines.count}}', ids: '{{effects.lines.ids}}', skipped: '{{effects.lines.skipped}}' });
    await evaluateEffects(tx as never, d, scopeOf(items('a', 'b')), [forEach(), after], chain(), []);
    expect(writes.at(-1)).toEqual({ title: 'n=2', ids: ['id-a', 'id-b'], skipped: [] });
  });

  test('a missing or null list is zero items and succeeds with count 0', async () => {
    for (const lines of [undefined, null, []]) {
      const { tx } = fakeTx();
      const { d, write } = deps();
      const steps = await evaluateEffects(tx as never, d, scopeOf(lines), [forEach()], chain(), []);
      expect(write).not.toHaveBeenCalled();
      expect(steps[0]).toMatchObject({ status: 'passed', detail: { count: 0, skipped: [] } });
    }
  });

  test('the condition is checked first: false skips the effect without reading the list', async () => {
    const { tx } = fakeTx();
    const { d, write } = deps();
    const steps = await evaluateEffects(tx as never, d, scopeOf('not a list'), [forEach({ condition: { '==': [1, 2] } })], chain(), []);
    expect(write).not.toHaveBeenCalled();
    expect(steps[0]).toMatchObject({ status: 'skipped', message: 'condition is false' });
  });

  test('more items than max is for_each_too_many before any write', async () => {
    const { tx } = fakeTx();
    const { d, write } = deps();
    const err = await evaluateEffects(tx as never, d, scopeOf(items('a', 'b', 'c')), [forEach({ max: 2 })], chain(), []).catch((x: unknown) => x);
    expect(err).toMatchObject({ code: 'for_each_too_many' });
    expect(write).not.toHaveBeenCalled();
  });

  test('a transition covers at most FOR_EACH_MAX items across its for_each effects (checked before the second one writes)', async () => {
    const { tx } = fakeTx();
    const { d, write } = deps();
    const many = Array.from({ length: Math.ceil(FOR_EACH_MAX * 0.6) }, (_, i) => ({ title: `t${i}` }));
    const scope = scopeOf(many);
    const err = await evaluateEffects(tx as never, d, scope, [forEach(), forEach({ key: 'again' })], chain(), []).catch((x: unknown) => x);
    expect(err).toMatchObject({ code: 'for_each_too_many', details: expect.objectContaining({ effect: 'again', max: FOR_EACH_MAX }) });
    expect(write).toHaveBeenCalledTimes(many.length);
  });

  test('budget: the for_each counts as ONE effect in the outer chain however many items it runs', async () => {
    const { tx } = fakeTx();
    const { d } = deps();
    const many = Array.from({ length: 20 }, (_, i) => ({ title: `t${i}` }));
    const nine = Array.from({ length: 9 }, (_, i) => create(`c${i}`));
    const ch = chain();
    await evaluateEffects(tx as never, d, scopeOf(many), [...nine, forEach()], ch, []);
    expect(ch.effectCount).toBe(10);
    const err = await evaluateEffects(tx as never, d, scopeOf(many), [...nine, create('c9'), forEach()], chain(), []).catch((x: unknown) => x);
    expect(JSON.stringify((err as PlatformError).details)).toContain('effect_limit');
  });

  test('budget: each item runs on a fresh child chain (own count) that shares fire depth, the cycle path and the runs', async () => {
    const { tx } = fakeTx();
    const seen: { effectCount: number; fireDepth: number; path: string[]; runs: string[] }[] = [];
    const write = jest.fn(async (t: object, _m: unknown, _r: unknown, values: Record<string, unknown>) => {
      const c = activeEffectChain(t)!;
      seen.push({ effectCount: c.effectCount, fireDepth: c.fireDepth, path: c.path, runs: c.runs });
      // what an on_create start of the row would add to the item's own budget
      c.effectCount += 8;
      return { id: `id-${String(values.title)}`, values };
    });
    const d = { catalog: { load: async () => lineMeta }, rows: { write } } as never;
    const ch = chain();
    await evaluateEffects(tx as never, d, scopeOf(items('a', 'b', 'c')), [forEach()], ch, []);
    expect(seen.map((s) => s.effectCount)).toEqual([1, 1, 1]);
    for (const s of seen) {
      expect(s.fireDepth).toBe(ch.fireDepth);
      expect(s.path).toBe(ch.path);
      expect(s.runs).toBe(ch.runs);
    }
    expect(ch.effectCount).toBe(1);
  });

  test('abort (the default): the first failing item stops everything, named by details.effect and details.item', async () => {
    const { tx, log } = fakeTx();
    const { d, write } = deps({ b: () => new PlatformError('invalid_values', 'Some values are invalid', { errors: { title: 'Too long' } }) });
    const err = (await evaluateEffects(tx as never, d, scopeOf(items('a', 'b', 'c')), [forEach()], chain(), []).catch((x: unknown) => x)) as PlatformError;
    expect(err).toBeInstanceOf(PlatformError);
    expect(err.code).toBe('invalid_values');
    expect(err.details).toMatchObject({ effect: 'lines', item: { index: 1 }, errors: { title: 'Too long' } });
    expect((err.details as { item: Record<string, unknown> }).item).toEqual({ index: 1 });
    expect(write).toHaveBeenCalledTimes(2);
    expect(log.filter((s) => /savepoint for_each_item/.test(s))).toEqual([]);
  });

  test('abort: a unique collision of an item is duplicate_key, still named by the for_each and the item', async () => {
    const { tx } = fakeTx();
    const { d } = deps({ a: () => new PlatformError('invalid_values', 'Some values are invalid', { errors: { title: `${UNIQUE_COLLISION_PREFIX} REC-1` } }) });
    const err = (await evaluateEffects(tx as never, d, scopeOf(items('a')), [forEach()], chain(), []).catch((x: unknown) => x)) as PlatformError;
    expect(err.code).toBe('duplicate_key');
    expect(err.details).toMatchObject({ effect: 'lines', item: { index: 0 }, column: 'title' });
  });

  test('abort: a refused check of an item keeps checks_failed, keys read <for_each>/<inner>/<check>', async () => {
    const { tx } = fakeTx();
    const { d } = deps({ a: () => new PlatformError('checks_failed', 'no', { failures: [{ key: 'free', message: 'no', severity: 'block' }] }) });
    const err = (await evaluateEffects(tx as never, d, scopeOf(items('a')), [forEach()], chain(), []).catch((x: unknown) => x)) as PlatformError;
    expect(err.code).toBe('checks_failed');
    expect(err.details).toMatchObject({ effect: 'lines', item: { index: 0 }, failures: [{ key: 'lines/line/free' }] });
  });

  test('skip: each item runs in its own savepoint; a failing one is rolled back alone and listed, the next one runs', async () => {
    const { tx, log } = fakeTx();
    const { d, writes } = deps({ b: () => new PlatformError('invalid_values', 'Some values are invalid', { errors: { title: 'Too long' } }) });
    const after = create('summary', { title: 'n={{effects.lines.count}}' });
    const steps = await evaluateEffects(tx as never, d, scopeOf(items('a', 'b', 'c')), [forEach({ onItemFailure: 'skip' }), after], chain(), []);
    expect(writes.map((w) => w.title)).toEqual(['a', 'c', 'n=2']);
    expect(log.filter((s) => /savepoint for_each_item/.test(s))).toEqual([
      'savepoint for_each_item',
      'release savepoint for_each_item',
      'savepoint for_each_item',
      'rollback to savepoint for_each_item',
      'release savepoint for_each_item',
      'savepoint for_each_item',
      'release savepoint for_each_item',
    ]);
    expect(steps[0]).toMatchObject({ status: 'passed', detail: { count: 2, skipped: [{ index: 1, code: 'invalid_values', message: 'Some values are invalid' }] } });
  });

  test('skip: the ids and count are those of the applied items only', async () => {
    const { tx } = fakeTx();
    const { d, writes } = deps({ a: () => new PlatformError('conflict', 'taken') });
    await evaluateEffects(tx as never, d, scopeOf(items('a', 'b')), [forEach({ onItemFailure: 'skip' }), create('summary', { title: 'n', count: '{{effects.lines.count}}', ids: '{{effects.lines.ids}}' })], chain(), []);
    expect(writes.at(-1)).toEqual({ title: 'n', count: 1, ids: ['id-b'] });
  });

  // R7: a poisoning error is proven here with a fake driver (no production test hook): it aborts the whole transition under skip too
  test.each([
    ['statement timeout (57014)', () => pgError('57014')],
    ['deadlock (40P01)', () => pgError('40P01')],
    ['serialization failure (40001)', () => pgError('40001')],
    ['idle-in-transaction timeout (25P03)', () => pgError('25P03')],
    ['connection failure (08006)', () => pgError('08006')],
    ['a wrapped pg error (cause)', () => Object.assign(new Error('wrapped'), { cause: pgError('57014') })],
    ['a PlatformError wrapping a pg error (cause)', () => Object.assign(new PlatformError('conflict', 'x'), { cause: pgError('40P01') })],
    ['the mapped statement_timeout', () => new PlatformError('statement_timeout', 'The query took too long')],
    ['the mapped deadlock / lock contention', () => new PlatformError('conflict', 'Another write holds a lock', { reason: 'lock_contention', retryable: true })],
  ])('skip: %s aborts the whole transition, never a skipped item', async (_n, make) => {
    const { tx, log } = fakeTx();
    const { d, write } = deps({ b: make });
    const err = await evaluateEffects(tx as never, d, scopeOf(items('a', 'b', 'c')), [forEach({ onItemFailure: 'skip' })], chain(), []).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(Error);
    expect(write).toHaveBeenCalledTimes(2);
    expect(log).not.toContain('rollback to savepoint for_each_item');
  });

  test.each([
    ['effect_limit', () => invalidDefinition([{ level: 'error', code: 'effect_limit', message: 'More than 10 effects would run in this transition tree' }])],
    ['effect_depth', () => invalidDefinition([{ level: 'error', code: 'effect_depth', message: 'too deep' }])],
    ['effect_cycle', () => invalidDefinition([{ level: 'error', code: 'effect_cycle', message: 'cycle' }])],
    ['effect_not_system_only', () => invalidDefinition([{ level: 'error', code: 'effect_not_system_only', message: 'not system only' }])],
    ['a nested for_each over the total cap', () => new PlatformError('for_each_too_many', 'too many', { count: FOR_EACH_MAX + 1, max: FOR_EACH_MAX })],
  ])('[engine] skip: a definition fault (%s) aborts the whole step with that error, never a skipped item', async (_n, make) => {
    const { tx, log } = fakeTx();
    const { d, write } = deps({ b: make });
    const err = (await evaluateEffects(tx as never, d, scopeOf(items('a', 'b', 'c')), [forEach({ onItemFailure: 'skip' })], chain(), []).catch((x: unknown) => x)) as PlatformError;
    expect(err).toBeInstanceOf(PlatformError);
    expect(err.code).toBe(make().code);
    expect(err.details).toMatchObject({ effect: 'lines', item: { index: 1 } });
    expect(write).toHaveBeenCalledTimes(2);
    expect(log).not.toContain('rollback to savepoint for_each_item');
  });

  test('[engine] skip: a skipped item\'s after-commit work is dropped and its fired runs trimmed; the other items keep theirs', async () => {
    const { tx } = fakeTx();
    openAfterCommit(tx as never, 'req');
    const fired: string[] = [];
    const ran: string[] = [];
    const write = jest.fn(async (_tx: unknown, _meta: unknown, _rowId: unknown, values: Record<string, unknown>) => {
      const title = String(values.title);
      // what an item's writes leave behind: a callback for after the commit and a run it moved (on_create / fired step)
      afterCommit(tx as never, () => void ran.push(title));
      fired.push(`run-${title}`);
      if (title === 'b') throw new PlatformError('invalid_values', 'Some values are invalid');
      return { id: `id-${title}`, values };
    });
    const d = { catalog: { load: async () => lineMeta }, rows: { write } } as never;
    const steps = await evaluateEffects(tx as never, d, scopeOf(items('a', 'b', 'c')), [forEach({ onItemFailure: 'skip' })], chain(), fired);
    expect(steps[0]).toMatchObject({ detail: { count: 2, skipped: [{ index: 1 }] } });
    expect(fired).toEqual(['run-a', 'run-c']);
    for (const cb of closeAfterCommit(tx as never)) await cb();
    expect(ran).toEqual(['a', 'c']);
  });
});
