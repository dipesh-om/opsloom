import { type ColumnType, encodeFilters, type FilterItem, type TableMeta } from '@wb/types';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import type { SqlBool } from 'kysely';
import type { ResolvedDefinition } from './definition';
import { afterPredicate, cellPredicate, pageQuery, type ReadCtx, rollupPlan, unpopulatedAsNotReady, decodeReportCursor, encodeReportCursor, orderKeys, parseReportFilters, readPlan, ReportReader } from './report-reader';

const db = new Kysely<unknown>({
  dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
});
const compiled = (e: ReturnType<typeof afterPredicate>) => sql`select 1 where ${e}`.compile(db);

const col = (id: string, key: string, type: ColumnType) => ({ id, key, type, options: {} });
const meta = { columnsByKey: new Map([col('c-hub', 'hub', 'text'), col('c-km', 'km', 'number'), col('c-day', 'day', 'date'), col('c-fare', 'fare', 'currency')].map((c) => [c.key, c])) } as unknown as TableMeta;
const def: ResolvedDefinition = {
  version: 1,
  source: { kind: 'table', tableId: 'T1' },
  joins: [],
  filters: [],
  dimensions: [
    { key: 'hub', label: 'Hub', ref: 'c-hub' },
    { key: 'day', label: 'Day', ref: 'c-day', bucket: 'day' },
  ],
  measures: [
    { key: 'km_total', label: 'Km', fn: 'sum', ref: 'c-km' },
    { key: 'fare', label: 'Fare', fn: 'sum', ref: 'c-fare' },
    { key: 'util', label: 'Util', fn: 'percent', where: [{ column: 'c-hub', op: 'eq', value: 'x' }] },
  ],
};
const plan = readPlan(def, new Map([['T1', meta]]));

describe('[reports] reader plan', () => {
  test('columns carry kind, type, bucket and unit', () => {
    expect(plan.columns.map((c) => [c.dto.key, c.dto.kind, c.dto.type, c.dto.bucket, c.dto.unit])).toEqual([
      ['hub', 'dimension', 'text', null, null],
      ['day', 'dimension', 'date', 'day', null],
      ['km_total', 'measure', 'number', null, null],
      ['fare', 'measure', 'number', null, 'currency'],
      ['util', 'measure', 'number', null, 'percent'],
    ]);
  });
  test('a state_time source names its current-value dimensions', () => {
    const p = readPlan({ ...def, source: { kind: 'state_time', tableId: 'T1', statusColumnId: 's', windowDays: 7 }, dimensions: [{ key: 'hub', label: 'Hub', ref: 'c-hub' }, { key: 'day', label: 'Day', ref: 'state.day' }] }, new Map([['T1', meta]]));
    expect(p.caveats.map((c) => c.dimension)).toEqual(['hub']);
    expect(plan.caveats).toEqual([]);
  });
});

describe('[reports] sort, cursor and keyset', () => {
  test('default order is the dimensions; a sort goes first and the dimension tuple follows as the tiebreak', () => {
    expect(orderKeys(undefined, plan).map((k) => `${k.col.dto.key}:${k.dir}`)).toEqual(['hub:asc', 'day:asc']);
    expect(orderKeys('km_total:desc', plan).map((k) => `${k.col.dto.key}:${k.dir}`)).toEqual(['km_total:desc', 'hub:asc', 'day:asc']);
    expect(orderKeys('day:desc', plan).map((k) => `${k.col.dto.key}:${k.dir}`)).toEqual(['day:desc', 'hub:asc']);
  });
  test('unknown sort column and more than three keys are refused', () => {
    expect(() => orderKeys('nope:asc', plan)).toThrow(expect.objectContaining({ code: 'unknown_column' }));
    expect(() => orderKeys('hub:asc,day:asc,km_total:asc,fare:asc', plan)).toThrow(expect.objectContaining({ code: 'invalid_filter' }));
  });
  test('a cursor round-trips and is bound to its sort', () => {
    const keys = orderKeys('km_total:desc', plan);
    const c = encodeReportCursor(['5', 'a', null], keys);
    expect(decodeReportCursor(c, keys)).toEqual(['5', 'a', null]);
    expect(() => decodeReportCursor(c, orderKeys(undefined, plan))).toThrow(expect.objectContaining({ code: 'invalid_cursor' }));
    expect(() => decodeReportCursor('not-a-cursor', keys)).toThrow(expect.objectContaining({ code: 'invalid_cursor' }));
  });
  test('the after-predicate is a lexicographic chain with values as parameters; an all-null cursor matches nothing', () => {
    const keys = orderKeys('km_total:desc', plan);
    const q = compiled(afterPredicate(keys, ['5', 'a', null]));
    expect(q.parameters).toEqual(['5', '5', 'a']);
    expect(q.sql).toContain('"r"."km_total" < $1::numeric');
    expect(q.sql).toContain('"r"."hub" > $3::text');
    expect(compiled(afterPredicate(keys, [null, null, null])).sql).toContain('false');
  });
});

describe('[reports] filters over dimensions', () => {
  const f = (items: FilterItem[]) => parseReportFilters(encodeFilters(items), plan, 'UTC', new Date('2026-01-01T00:00:00Z'));
  test('a dimension compiles; a measure or unknown key is unknown_column', () => {
    expect(() => f([{ column: 'km_total', op: 'gt', value: 1 }])).toThrow(expect.objectContaining({ code: 'unknown_column' }));
    expect(() => f([{ column: 'nope', op: 'eq', value: 'x' }])).toThrow(expect.objectContaining({ code: 'unknown_column' }));
    expect(() => f([{ column: 'hub', op: 'eq', value: 'x' }])).not.toThrow();
  });
});

describe('[reports] replica freshness (readFresh)', () => {
  const T = '2026-10-04T10:00:00.000Z';
  // a fake Kysely whose every query answers with the next queued row of reports(live_hash, last_refresh_at)
  const fake = (rows: Array<{ live_hash: string | null; last_refresh_at: string | null }>) => {
    const queue = [...rows];
    const driver = {
      init: async () => undefined,
      acquireConnection: async () => ({ executeQuery: async () => ({ rows: [queue.shift()!] }), streamQuery: async function* () {} }),
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    return new Kysely<unknown>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver as never, createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() } });
  };
  const run = async (replica: Array<{ live_hash: string | null; last_refresh_at: string | null }>, primary: typeof replica) => {
    const calls: string[] = [];
    const r = fake(replica);
    const p = fake(primary);
    const dbs = {
      withTenantRead: async (_c: unknown, fn: (tx: never) => Promise<unknown>) => (calls.push('replica'), fn(r as never)),
      withTenant: async (_c: unknown, fn: (tx: never) => Promise<unknown>) => (calls.push('primary'), fn(p as never)),
    };
    const reader = new ReportReader(dbs as never, {} as never);
    const c = { auth: { row: { live_hash: 'h2', last_refresh_at: T, status: 'ready' } } };
    const out = await reader.readFresh({ workspaceId: 'w' } as never, 'r1', c as never, async () => 'data').then(
      (v) => v,
      (e: { code?: string }) => `err:${e.code}`,
    );
    return { out, calls };
  };

  test('a replica that holds the authorized build answers', async () => {
    expect(await run([{ live_hash: 'h2', last_refresh_at: T }], [])).toEqual({ out: 'data', calls: ['replica'] });
  });
  test('a lagging replica (previous build) falls back to the primary', async () => {
    expect(await run([{ live_hash: 'h1', last_refresh_at: T }], [{ live_hash: 'h2', last_refresh_at: T }])).toEqual({ out: 'data', calls: ['replica', 'primary'] });
    expect(await run([{ live_hash: 'h2', last_refresh_at: '2026-10-04T09:00:00.000Z' }], [{ live_hash: 'h2', last_refresh_at: T }])).toEqual({ out: 'data', calls: ['replica', 'primary'] });
  });
  test('a primary rebuilt since authorization is a 409 report_not_ready', async () => {
    expect(await run([{ live_hash: 'h1', last_refresh_at: T }], [{ live_hash: 'h3', last_refresh_at: T }])).toEqual({ out: 'err:report_not_ready', calls: ['replica', 'primary'] });
  });
});

describe('[reports] export batches re-authorize', () => {
  test('[reports] reauthorize runs authorize(export) on the primary and lets its refusal through', async () => {
    const calls: string[] = [];
    const dbs = { withTenant: async (_c: unknown, fn: (tx: never) => Promise<unknown>) => fn({} as never) };
    const ok = new ReportReader(dbs as never, { authorize: async (_tx: unknown, _c: unknown, _id: string, action: string) => void calls.push(action) } as never);
    await ok.reauthorize({ workspaceId: 'w' } as never, 'r1');
    expect(calls).toEqual(['export']);
    const denied = new ReportReader(dbs as never, { authorize: async () => { throw Object.assign(new Error('x'), { code: 'forbidden' }); } } as never);
    await expect(denied.reauthorize({ workspaceId: 'w' } as never, 'r1')).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('[reports] drill-down cell values', () => {
  const cell = (o: unknown) => cellPredicate(Buffer.from(JSON.stringify(o)).toString('base64url'), plan);
  test('a value that does not fit the dimension type is invalid_filter (422), never a database cast error', () => {
    for (const bad of [{ day: 'zzz' }, { day: '2026-02-30' }, { day: true }, { day: '' }, { hub: true }]) {
      expect(() => cell(bad)).toThrow(expect.objectContaining({ code: 'invalid_filter' }));
    }
  });
  test('well-typed values, NULL and the empty cell compile', () => {
    expect(() => cell({ day: '2026-02-28', hub: 'H1' })).not.toThrow();
    expect(() => cell({ day: null })).not.toThrow();
    expect(() => cell({})).not.toThrow();
  });

  // one dimension per compare family, to see each family's check without a column type for it
  const fam = (family: string, v: unknown) =>
    cellPredicate(Buffer.from(JSON.stringify({ d: v })).toString('base64url'), { columns: [1], byKey: new Map([['d', { dto: { key: 'd', kind: 'dimension' }, family }]]) } as never);
  test.each([
    ['numeric', '12.50', '1e5'],
    ['numeric', '-3', 'abc'],
    ['uuid', '0190c1a2-0000-7000-8000-000000000001', 'not-a-uuid'],
    ['timestamptz', '2026-02-28T10:00:00.000000Z', '2026-02-30T00:00:00Z'],
    ['timestamptz', '2026-02-28T10:00:00+05:30', '2026-13-01T00:00:00Z'],
    ['timestamptz', '2026-02-28T23:59:59Z', '2026-02-28T24:00:00Z'],
    ['timestamptz', '2026-02-28T10:00:00Z', 'zzz'],
    ['text_array', '{a,b}', true],
  ])('%s: %j fits, %j is invalid_filter', (family, good, badValue) => {
    expect(() => fam(family, good)).not.toThrow();
    expect(() => fam(family, badValue)).toThrow(expect.objectContaining({ code: 'invalid_filter' }));
  });
});

describe('[reports] a rollup page aggregates the view once', () => {
  const rolled = rollupPlan(plan, 'hub');
  const ctx = (rollup: boolean): ReadCtx => ({
    auth: {} as ReadCtx['auth'],
    blank: null,
    plan: rollup ? rolled : plan,
    view: 'ws.v_r',
    matview: 'ws.r',
    schema: 'ws',
    tz: 'UTC',
    now: new Date(0),
    where: sql<SqlBool>`true`,
    keys: orderKeys(undefined, rollup ? rolled : plan),
    rollup: rollup ? { groupBy: ['hub'], def } : null,
  });
  const text = (q: ReturnType<typeof pageQuery>) => q.compile(db).sql;
  const count = (s: string, needle: string) => s.split(needle).length - 1;

  test('the guarded page counts its groups inside the same statement: one GROUP BY, one read of the view', () => {
    const q = text(pageQuery(ctx(true), 50, null, true));
    expect(count(q, 'group by')).toBe(1);
    expect(count(q, 'ws.v_r')).toBe(1);
    expect(q).toContain('materialized');
    expect(q).toContain('__groups');
  });
  test('the guarded page orders at the top level too, by the raw keys (not the text of a number)', () => {
    const q = text(pageQuery(ctx(true), 50, null, true));
    expect(q).toMatch(/\) p on true\s+order by p\."__o0" asc nulls last/);
  });
  test('an unguarded page (later export batches) is the plain statement, and a plain read has no group count', () => {
    const grouped = text(pageQuery(ctx(true), 50, null, false));
    expect(count(grouped, 'group by')).toBe(1);
    expect(grouped).not.toContain('__groups');
    expect(text(pageQuery(ctx(false), 50, null, true))).not.toContain('__groups');
  });
});

describe('[reports] k_min locked view and blanking SQL', () => {
  const { assertFixedView } = jest.requireActual<typeof import('./report-reader')>('./report-reader');
  const two: ResolvedDefinition = { ...def, display: { groupBy: ['hub', 'day'] } };
  test.each([
    ['a coarser groupBy', { groupBy: 'hub' }, 'group_by'],
    ['empty groupBy', { groupBy: '' }, 'group_by'],
    ['coarser cell', { cell: 'e30' }, 'cell_partial'],
    ['a filter', { filters: encodeFilters([{ column: 'hub', op: 'eq', value: 'x' }]) }, 'filters'],
    ['a garbled filter', { filters: '!!' }, 'filters'],
  ])('%s is refused (k_min_fixed_view)', (_n, p, reason) => {
    expect(() => assertFixedView(p, def)).toThrow(expect.objectContaining({ code: 'k_min_fixed_view', details: { reason } }));
  });
  test('sort, paging and an empty filter pass; a saved pivot equal to the built grain passes, a coarser one is refused', () => {
    expect(() => assertFixedView({ sort: 'km_total:desc', limit: '10', filters: '' }, def)).not.toThrow();
    expect(() => assertFixedView({}, two)).not.toThrow();
    expect(() => assertFixedView({ groupBy: 'day, hub' }, two)).not.toThrow(); // the saved pivot at the built grain, any order
    expect(() => assertFixedView({ groupBy: 'hub,hub' }, two)).toThrow(expect.objectContaining({ code: 'k_min_fixed_view' }));
    expect(() => assertFixedView({}, { ...def, display: { groupBy: ['hub'] } })).toThrow(expect.objectContaining({ code: 'k_min_fixed_view' }));
  });
  test('the blanked source nulls every measure of a small group at the current k; dimensions stay; the page orders by the blanked value', () => {
    const c: ReadCtx = { auth: {} as ReadCtx['auth'], blank: 7, plan, view: 'ws.v_r', matview: 'ws.r', schema: 'ws', tz: 'UTC', now: new Date(), where: sql<SqlBool>`true`, keys: orderKeys('km_total:desc', plan), rollup: null };
    const q = pageQuery(c, 10, null).compile(db).sql;
    expect(q).toContain('(v."__blank" or v."__ns" < 7)');
    for (const m of ['km_total', 'fare', 'util']) expect(q).toContain(`case when (v."__blank" or v."__ns" < 7) then null else v."${m}" end as "${m}"`);
    expect(q).toContain('v."hub" as "hub"');
    expect(q).toContain('r."__sup" as "__sup"');
    expect(pageQuery({ ...c, blank: null }, 10, null).compile(db).sql).not.toContain('__ns');
  });
});

describe('[reports] an unpopulated matview', () => {
  test('55000 maps to a 409 report_not_ready; any other error is left alone', () => {
    expect(unpopulatedAsNotReady({ code: '55000' }, 'ready')).toMatchObject({ code: 'report_not_ready' });
    expect(unpopulatedAsNotReady({ code: '57014' }, 'ready')).toBeNull();
    expect(unpopulatedAsNotReady(null, 'ready')).toBeNull();
  });
});
