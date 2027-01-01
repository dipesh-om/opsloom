import type { ResolvedDefinition } from './definition';
import { actorFixture, tableMetaFixture } from '../access/scope/fixtures';
import { andBound, coverageReasons, coverScope, orBound, overrideProblems, readVerdict, tableVerdict, type TableFacts } from './report-access';

const T = (over: Partial<TableFacts> = {}): TableFacts => ({ key: 'trips', canView: true, hiddenRead: [], scoped: false, ...over });
const base = { bypass: false, granted: true, tables: [T()], status: 'ready', hasData: true };
const code = (e: { code: string } | null) => e?.code ?? null;

describe('[reports] report access order (§8.1)', () => {
  test('a reader with the grant and open tables passes', () => {
    expect(readVerdict(base)).toBeNull();
  });
  test('no grant is a 404, before anything else about the report is revealed', () => {
    expect(code(readVerdict({ ...base, granted: false, tables: [T({ hiddenRead: ['km'] })], status: 'draft' }))).toBe('not_found');
  });
  test('a table the reader cannot view is a 404 even when columns are hidden and a scope applies', () => {
    expect(code(readVerdict({ ...base, tables: [T({ canView: false, hiddenRead: ['km'], scoped: true })] }))).toBe('not_found');
    expect(code(readVerdict({ ...base, tables: [T(), T({ key: 'hubs', canView: false })] }))).toBe('not_found');
  });
  test('hidden column is 403 and wins over a scope; details name table.column', () => {
    const e = tableVerdict([T({ hiddenRead: ['km'], scoped: true })]);
    expect(e?.code).toBe('hidden_column');
    expect(e?.details).toEqual({ columns: ['trips.km'] });
  });
  test('any row scope is 403 report_scope_unsupported with details.missing', () => {
    const e = tableVerdict([T(), T({ key: 'hubs', scoped: true })]);
    expect(e?.code).toBe('report_scope_unsupported');
    expect(e?.details).toEqual({ missing: ['hubs.*'] });
  });
  test('owner/admin bypass the grant and the table checks, not the status', () => {
    expect(readVerdict({ ...base, bypass: true, granted: false, tables: [T({ canView: false, hiddenRead: ['x'], scoped: true })] })).toBeNull();
    expect(code(readVerdict({ ...base, bypass: true, status: 'draft' }))).toBe('report_not_ready');
  });
  test('status: ready and failed-with-data read; everything else is 409', () => {
    expect(readVerdict({ ...base, status: 'failed', hasData: true })).toBeNull();
    for (const status of ['draft', 'building', 'broken', 'stale_definition']) expect(code(readVerdict({ ...base, status }))).toBe('report_not_ready');
    expect(code(readVerdict({ ...base, status: 'failed', hasData: false }))).toBe('report_not_ready');
  });
  test('coverage lists every reason per table', () => {
    expect(coverageReasons([T(), T({ key: 'hubs', canView: false }), T({ key: 'v', hiddenRead: ['a'], scoped: true })])).toEqual(['no_view:hubs', 'hidden_column:v.a', 'scope_unsupported:v']);
    expect(coverageReasons([T()])).toEqual([]);
  });
});

describe('[reports] hidden-measure override validation (k_min design note §8)', () => {
  const ms = [
    { key: 'n', fn: 'count' as const },
    { key: 'km', fn: 'sum' as const },
    { key: 'top', fn: 'max' as const },
    { key: 'who', fn: 'distinct' as const },
  ] as never;
  const o = (measureKey: string, kMin: number | null) => ({ measureKey, roleKey: 'viewer', kMin });
  test('count, sum, avg and percent at or above the floor pass', () => {
    expect(overrideProblems(ms, [o('n', 5), o('km', 10)], false)).toEqual([]);
  });
  test('min, max and distinct, and an unknown measure, are refused', () => {
    expect(overrideProblems(ms, [o('top', 5), o('who', 5), o('ghost', 5)], true).map((p) => p.code)).toEqual(['override_aggregate', 'override_aggregate', 'unknown_measure']);
  });
  test('the floor is checked only for rows that are new or changed', () => {
    const existing = new Map<string, number | null>([['n/viewer', 3], ['km/viewer', null]]);
    expect(overrideProblems(ms, [o('n', 3), o('km', null)], false, existing)).toEqual([]);
    expect(overrideProblems(ms, [o('n', 2)], false, existing).map((p) => p.code)).toEqual(['override_floor']);
    expect(overrideProblems(ms, [o('n', 3)], false, new Map([['n/other', 3]])).map((p) => p.code)).toEqual(['override_floor']);
  });
  test('a (measure, role) twice is refused, and a ratio percent needs both inputs for that role', () => {
    expect(overrideProblems(ms, [o('n', 5), o('n', 6)], true).map((p) => p.code)).toEqual(['duplicate_override']);
    const ratio = [...ms, { key: 'share', fn: 'percent' as const, numerator: 'n', denominator: 'km' }] as never;
    expect(overrideProblems(ratio, [o('share', 5), o('n', 5)], true).map((p) => p.code)).toEqual(['override_ratio_inputs']);
    expect(overrideProblems(ratio, [o('share', 5), o('n', 5), o('km', 5)], true)).toEqual([]);
  });
  test('below the floor or null is for an owner or admin only', () => {
    expect(overrideProblems(ms, [o('n', 4), o('km', null)], false).map((p) => p.code)).toEqual(['override_floor', 'override_floor']);
    expect(overrideProblems(ms, [o('n', 2), o('km', null)], true)).toEqual([]);
  });
});

describe('[reports] k_min override cover (design note 11.1)', () => {
  const { overrideCover, whereOnDimension } = jest.requireActual<typeof import('./report-access')>('./report-access');
  const def = (over: Partial<ResolvedDefinition> = {}): ResolvedDefinition => ({
    version: 1,
    source: { kind: 'table', tableId: 'T1' },
    joins: [],
    filters: [],
    dimensions: [{ key: 'hub', label: 'Hub', ref: 'c-hub' }],
    measures: [{ key: 'km', label: 'Km', fn: 'sum', ref: 'c-km' }],
    ...over,
  });
  const keys: Record<string, string> = { 'c-hub': 'hub', 'c-km': 'km', 'c-grade': 'grade' };
  const keyOf = (_t: string, c: string) => keys[c];
  const levels = (km: string, hub = 'edit', grade = 'edit') => new Map([['T1', { hub, km, grade }]]);
  const row = (kMin: number | null = 5, measureKey = 'km') => [{ measureKey, roleKey: 'viewer', kMin }];

  test('a hidden measure column with an override is covered, and blanks when a k is set', () => {
    expect(overrideCover(def(), levels('hidden'), keyOf, row())).toEqual({ ok: true, blank: true });
    expect(overrideCover(def(), levels('hidden'), keyOf, row(null))).toEqual({ ok: true, blank: false });
  });
  test('no hidden column: nothing to cover', () => {
    expect(overrideCover(def(), levels('edit'), keyOf, [])).toEqual({ ok: true, blank: false });
  });
  test.each([
    ['no override row', () => overrideCover(def(), levels('hidden'), keyOf, [])],
    ['the measure is gone (the row names another key)', () => overrideCover(def(), levels('hidden'), keyOf, row(5, 'gone'))],
    ['the aggregate changed to a raw-value one', () => overrideCover(def({ measures: [{ key: 'km', label: 'Km', fn: 'max', ref: 'c-km' }] }), levels('hidden'), keyOf, row())],
    ['a dimension reads the hidden column', () => overrideCover(def({ dimensions: [{ key: 'hub', label: 'Hub', ref: 'c-km' }] }), levels('hidden'), keyOf, row())],
    ['a report filter reads it', () => overrideCover(def({ filters: [{ column: 'c-km', op: 'is_not_empty' }] }), levels('hidden'), keyOf, row())],
    ['the measure also reads a masked column', () => overrideCover(def({ measures: [{ key: 'km', label: 'Km', fn: 'sum', ref: 'c-km', where: [{ column: 'c-grade', op: 'is_not_empty' }] }] }), levels('hidden', 'edit', 'hidden'), keyOf, row(), new Map([['T1', new Set(['grade'])]]))],
    ['a measure where on a grouped column', () => overrideCover(def({ measures: [{ key: 'km', label: 'Km', fn: 'sum', ref: 'c-km', where: [{ column: 'c-hub', op: 'is_not_empty' }] }] }), levels('hidden'), keyOf, row())],
  ])('fails closed: %s', (_n, run) => {
    expect(run()).toEqual({ ok: false, blank: false });
  });
  test('whereOnDimension', () => {
    const m = { key: 'x', label: 'x', fn: 'sum', ref: 'c-km', where: [{ column: 'c-hub', op: 'is_not_empty' }] } as never;
    expect(whereOnDimension(m, [{ ref: 'c-hub' }])).toBe(true);
    expect(whereOnDimension(m, [{ ref: 'c-km' }])).toBe(false);
  });
  test('overrideProblems refuses a measure where on a dimension', () => {
    const m = { key: 'x', label: 'x', fn: 'sum', ref: 'c-km', where: [{ column: 'c-hub', op: 'is_not_empty' }] } as never;
    expect(overrideProblems([m], [{ measureKey: 'x', roleKey: 'viewer', kMin: 5 }], true, new Map(), 5, [{ ref: 'c-hub' }]).map((p) => p.code)).toEqual(['override_measure_where_dimension']);
  });
});

describe('[reports] coverScope (SP-CB-11)', () => {
  const meta = tableMetaFixture({ hub: 'text', grade: 'text', km: 'number' }, { key: 'trips' });
  const idOf = (k: string) => meta.table.columns.find((c) => c.key === k)!.id;
  const dim = (key: string, k: string, extra: Record<string, unknown> = {}) => ({ key, label: key, ref: idOf(k), ...extra });
  const def = (dimensions: unknown[]) => ({ version: 1, source: { kind: 'table', tableId: meta.table.id }, joins: [], filters: [], dimensions, measures: [] }) as unknown as ResolvedDefinition;
  const actor = actorFixture();
  const hub = (v: unknown) => ({ '==': [{ var: 'row.hub' }, v] });

  test('a scope on a scope dimension is covered and uses the dimension key as the column', () => {
    const r = coverScope(def([dim('h', 'hub', { scope: true })]), meta, [hub('H1')], actor);
    expect(r.covered).toBe(true);
    if (r.covered) expect(r.predicate.sql).toContain('"r"."h"');
  });
  test('an unmarked, bucketed or at-time dimension never counts; the path is named', () => {
    for (const extra of [{}, { scope: true, at: 'at_time' }, { scope: true, bucket: 'month' }, { scope: false }]) {
      expect(coverScope(def([dim('h', 'hub', extra)]), meta, [hub('H1')], actor)).toEqual({ covered: false, missing: ['trips.hub'] });
    }
  });
  test('row.id, assignees, a status path, a link path and an unknown column are missing', () => {
    const d = def([dim('h', 'hub', { scope: true })]);
    for (const [v, path] of [['row.id', 'id'], ['row.assignees', 'assignees'], ['row._status.s', '_status.s'], ['row.hub.city', 'hub.city'], ['row.km', 'km']] as const) {
      expect(coverScope(d, meta, [{ '==': [{ var: v }, 'x'] }], actor)).toEqual({ covered: false, missing: [`trips.${path}`] });
    }
  });
  test('one uncovered scope in a union refuses all of it', () => {
    const d = def([dim('h', 'hub', { scope: true })]);
    expect(coverScope(d, meta, [hub('H1'), { '==': [{ var: 'row.km' }, 1] }], actor)).toEqual({ covered: false, missing: ['trips.km'] });
  });
  test('NULL and the empty string share a view group, so a free-text scope dimension is judged for both forms', () => {
    const r = coverScope(def([dim('h', 'hub', { scope: true })]), meta, [hub(null)], actor);
    expect(r.covered).toBe(true);
    if (r.covered) {
      expect(r.predicate.sql).toContain(`''::text as "h"`);
      expect(r.predicate.sql).toContain('"r"."h" is null');
    }
  });
  test('more than four free-text scope dimensions are not covered', () => {
    const m = tableMetaFixture({ a: 'text', b: 'text', c: 'text', d: 'text', e: 'text' }, { key: 't' });
    const dims = ['a', 'b', 'c', 'd', 'e'].map((k) => ({ key: k, label: k, ref: m.table.columns.find((c) => c.key === k)!.id, scope: true }));
    const d = { version: 1, source: { kind: 'table', tableId: m.table.id }, joins: [], filters: [], dimensions: dims, measures: [] } as unknown as ResolvedDefinition;
    expect(coverScope(d, m, [{ '==': [{ var: 'row.a' }, 'x'] }], actor)).toEqual({ covered: false, missing: ['t.*'] });
  });
});

describe('[reports] orBound / andBound renumber parameters', () => {
  const a = { sql: '"r"."h" = $1 and "r"."g" = $2', params: ['H1', 'A'] };
  const b = { sql: '"r"."h" = $1', params: ['H2'] };
  const c = { sql: '"r"."h" <> $1 and "r"."g" <> $2 and "r"."n" > $3', params: ['x', 'y', 3] };
  test('or of three keeps each parameter with its text', () => {
    expect(orBound([a, b, c])).toEqual({
      sql: '("r"."h" = $1 and "r"."g" = $2) or ("r"."h" = $3) or ("r"."h" <> $4 and "r"."g" <> $5 and "r"."n" > $6)',
      params: ['H1', 'A', 'H2', 'x', 'y', 3],
    });
  });
  test('and renumbers the same way; one predicate is returned as is', () => {
    expect(andBound([a, b]).sql).toBe('("r"."h" = $1 and "r"."g" = $2) and ("r"."h" = $3)');
    expect(andBound([a, b]).params).toEqual(['H1', 'A', 'H2']);
    expect(orBound([b])).toBe(b);
  });
});
