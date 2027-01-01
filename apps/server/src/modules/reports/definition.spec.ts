import { REPORT_LIMITS, type ColumnType, type ReportDefinition } from '@wb/types';
import { catalogOf, definitionHash, resolveDefinition, toKeyForm, type CatalogTable } from './definition';

const col = (key: string, type: ColumnType, linkTableId: string | null = null) => ({ id: `c-${key}`, key, type, linkTableId });
const T = (id: string, key: string, columns: ReturnType<typeof col>[], canView = true): CatalogTable => ({ id, key, columns: columns.map((c) => ({ ...c, id: `${id}:${c.key}` })), canView });

// vehicles -> hub -> city -> region -> country (a chain of links, for the hop-depth test)
const vehicles = T('t-veh', 'vehicles', [
  col('registration', 'text'), col('odometer', 'number'), col('fare', 'currency'), col('seats', 'auto_number'), col('bought', 'date'),
  col('notes', 'long_text'), col('tags', 'multi_select'), col('doc', 'file'), col('lifecycle', 'status'), col('created_at', 'created_at'),
  col('hub', 'link', 't-hub'), col('owner', 'member'), col('uid', 'sensitive'), col('insured', 'checkbox'),
]);
const hub = T('t-hub', 'hubs', [col('name', 'text'), col('city', 'link', 't-city'), col('capacity', 'number')]);
const city = T('t-city', 'cities', [col('name', 'text'), col('region', 'link', 't-region')]);
const region = T('t-region', 'regions', [col('name', 'text'), col('country', 'link', 't-country')]);
const country = T('t-country', 'countries', [col('name', 'text')]);
const catalog = catalogOf([vehicles, hub, city, region, country]);

const base = (over: Partial<ReportDefinition> = {}): ReportDefinition => ({
  version: 1,
  source: { kind: 'table', table: 'vehicles' },
  joins: [],
  filters: [],
  dimensions: [{ key: 'reg', label: 'Reg', ref: 'registration' }],
  measures: [{ key: 'n', label: 'N', fn: 'count' }],
  ...over,
});
const codes = (d: ReportDefinition, c = catalog) => resolveDefinition(d, c).problems.map((p) => `${p.path}:${p.code}`);

describe('[reports] resolveDefinition', () => {
  test('maps keys to ids and lists the tables read, source first', () => {
    const r = resolveDefinition(
      base({
        joins: [{ as: 'h', from: 'source', link: 'hub' }],
        dimensions: [{ key: 'hn', label: 'Hub', ref: 'h.name' }, { key: 'v', label: 'V', ref: 'id' }],
        measures: [{ key: 'km', label: 'Km', fn: 'sum', ref: 'odometer', where: [{ column: 'h.capacity', op: 'gt', value: 1 }] }],
        filters: [{ column: 'registration', op: 'contains', value: 'x' }],
      }),
      catalog,
    );
    expect(r.problems).toEqual([]);
    expect(r.sourceTableIds).toEqual(['t-veh', 't-hub']);
    expect(r.resolved?.source).toEqual({ kind: 'table', tableId: 't-veh' });
    expect(r.resolved?.joins).toEqual([{ as: 'h', from: 'source', linkColumnId: 't-veh:hub', tableId: 't-hub' }]);
    expect(r.resolved?.dimensions.map((d) => d.ref)).toEqual(['h.t-hub:name', 'id']);
    expect(r.resolved?.measures[0]).toMatchObject({ ref: 't-veh:odometer', where: [{ column: 'h.t-hub:capacity' }] });
    expect(r.resolved?.filters).toEqual([{ column: 't-veh:registration', op: 'contains', value: 'x' }]);
  });

  test('unknown table and unknown column', () => {
    expect(codes(base({ source: { kind: 'table', table: 'nope' } }))).toContain('source.table:unknown_table');
    expect(codes(base({ dimensions: [{ key: 'a', label: 'A', ref: 'nope' }] }))).toEqual(['dimensions.0.ref:unknown_column']);
    expect(codes(base({ dimensions: [{ key: 'a', label: 'A', ref: 'zz.name' }] }))).toEqual(['dimensions.0.ref:unknown_alias']);
  });

  test('a table the designer cannot view is a problem, source or joined', () => {
    const hidden = catalogOf([vehicles, { ...hub, canView: false }]);
    expect(codes(base({ joins: [{ as: 'h', from: 'source', link: 'hub' }] }), hidden)).toEqual(['joins.0.link:table_not_viewable']);
    expect(codes(base(), catalogOf([{ ...vehicles, canView: false }]))).toEqual(['source.table:table_not_viewable']);
  });

  test('joins are forward links; a non-link column is refused', () => {
    expect(codes(base({ joins: [{ as: 'h', from: 'source', link: 'registration' }] }))).toEqual(['joins.0.link:not_a_link']);
    expect(codes(base({ joins: [{ as: 'h', from: 'source', link: 'nope' }] }))).toEqual(['joins.0.link:unknown_column']);
  });

  test('hop depth is at most 3 (server side)', () => {
    const chain = (n: number): ReportDefinition['joins'] =>
      [
        { as: 'j1', from: 'source', link: 'hub' },
        { as: 'j2', from: 'j1', link: 'city' },
        { as: 'j3', from: 'j2', link: 'region' },
        { as: 'j4', from: 'j3', link: 'country' },
      ].slice(0, n) as ReportDefinition['joins'];
    expect(codes(base({ joins: chain(3) }))).toEqual([]);
    // country is the 4th table of the chain; vehicles->hub->city->region is 3 hops, a 4th is refused
    const four = [...chain(3), { as: 'j4', from: 'j3', link: 'country' }] as ReportDefinition['joins'];
    expect(codes(base({ joins: four }))).toEqual(['joins.3:too_many_hops']);
    expect(REPORT_LIMITS.maxHops).toBe(3);
  });

  test('a join of a deleted link target is a problem, not a throw', () => {
    expect(codes(base({ joins: [{ as: 'h', from: 'source', link: 'hub' }] }), catalogOf([vehicles]))).toEqual(['joins.0.link:unknown_table']);
  });

  test('dimension types: file, long_text, multi_select are refused; buckets need a date', () => {
    for (const k of ['notes', 'tags', 'doc']) expect(codes(base({ dimensions: [{ key: 'a', label: 'A', ref: k }] }))).toEqual(['dimensions.0.ref:type_not_allowed']);
    expect(codes(base({ dimensions: [{ key: 'a', label: 'A', ref: 'bought', bucket: 'month' }] }))).toEqual([]);
    expect(codes(base({ dimensions: [{ key: 'a', label: 'A', ref: 'created_at', bucket: 'day' }] }))).toEqual([]);
    expect(codes(base({ dimensions: [{ key: 'a', label: 'A', ref: 'registration', bucket: 'day' }] }))).toEqual(['dimensions.0.bucket:bucket_needs_date']);
  });

  test('a filter value the build would refuse is a problem when the definition is saved', () => {
    const f = (column: string, op: string, value?: unknown) => ({ column, op, ...(value === undefined ? {} : { value }) }) as never;
    expect(codes(base({ filters: [f('bought', 'lt', { relative: 'today' }), f('bought', 'between', ['2026-01-01', { relative: 'yesterday' }])] }))).toEqual([]);
    expect(codes(base({ filters: [f('bought', 'lt', { relative: 'next_decade' })] }))).toEqual(['filters.0.value:invalid_filter']);
    expect(codes(base({ filters: [{ any: [f('odometer', 'gt', 1), f('odometer', 'gt', { relative: 'today' })] }] }))).toEqual(['filters.0.any.1.value:invalid_filter']);
    expect(codes(base({ measures: [{ key: 'n', label: 'N', fn: 'count', where: [f('bought', 'eq', '2026-02-30')] }] }))).toEqual(['measures.0.where.0.value:invalid_filter']);
    // the time-in-state columns follow their own list of operators
    const st = { source: { kind: 'state_time' as const, table: 'vehicles', statusColumn: 'lifecycle', windowDays: 30 }, dimensions: [{ key: 'd', label: 'D', ref: 'state.day' }] };
    expect(codes(base({ ...st, filters: [f('state.day', 'gte', { relative: 'this_month' }), f('state.key', 'in', ['idle'])] }))).toEqual([]);
    expect(codes(base({ ...st, filters: [f('state.day', 'lt', 'soon')] }))).toEqual(['filters.0.value:invalid_filter']);
    expect(codes(base({ ...st, filters: [f('state.key', 'contains', 'x')] }))).toEqual(['filters.0.op:invalid_filter']);
    expect(codes(base({ ...st, filters: [f('state.seconds', 'gt', 5)] }))).toEqual(['filters.0.column:invalid_filter']);
  });

  test('[security] a sensitive column is no dimension, measure input or filter', () => {
    expect(codes(base({ dimensions: [{ key: 'a', label: 'A', ref: 'uid' }] }))).toEqual(['dimensions.0.ref:type_not_allowed']);
    for (const fn of ['count', 'distinct', 'min'] as const) {
      expect(codes(base({ measures: [{ key: 'm', label: 'M', fn, ref: 'uid' } as never] }))).toEqual(['measures.0.ref:type_not_allowed']);
    }
    expect(codes(base({ filters: [{ column: 'uid', op: 'is_empty' } as never] }))).toEqual(['filters.0.op:invalid_filter']);
    // a type with no filter operators still gives a whole sentence
    const m = resolveDefinition(base({ filters: [{ column: 'uid', op: 'is_empty' } as never] }), catalog).problems[0]!.message;
    expect(m).toContain('it takes no operators');
  });

  test('measure types per fn', () => {
    const m = (fn: 'sum' | 'avg' | 'min' | 'max' | 'distinct', ref: string) => codes(base({ measures: [{ key: 'm', label: 'M', fn, ref } as never] }));
    expect(m('sum', 'odometer')).toEqual([]);
    expect(m('sum', 'seats')).toEqual([]); // auto_number sums
    expect(m('sum', 'registration')).toEqual(['measures.0.ref:type_not_allowed']);
    expect(m('avg', 'fare')).toEqual([]);
    expect(m('avg', 'seats')).toEqual(['measures.0.ref:type_not_allowed']);
    expect(m('min', 'bought')).toEqual([]);
    expect(m('max', 'registration')).toEqual(['measures.0.ref:type_not_allowed']);
    expect(m('distinct', 'owner')).toEqual([]);
    expect(m('distinct', 'id')).toEqual([]);
    expect(m('distinct', 'tags')).toEqual(['measures.0.ref:type_not_allowed']);
    expect(codes(base({ measures: [{ key: 'm', label: 'M', fn: 'count', ref: 'notes' }] }))).toEqual([]); // count of non-null values: any type
  });

  // #954: the problem says which operators a checkbox takes
  test('eq on a checkbox is refused with a message that names is_true and is_false', () => {
    const p = resolveDefinition(base({ filters: [{ column: 'insured', op: 'eq', value: true }] }), catalog).problems;
    expect(p.map((x) => `${x.path}:${x.code}`)).toEqual(['filters.0.op:invalid_filter']);
    expect(p[0]!.message).toMatch(/is_true.*is_false/);
    expect(codes(base({ filters: [{ column: 'insured', op: 'is_true' }] }))).toEqual([]);
  });

  test('filter operators must fit the column type', () => {
    expect(codes(base({ filters: [{ column: 'odometer', op: 'contains', value: 1 }] }))).toEqual(['filters.0.op:invalid_filter']);
  });

  test('state refs only on a time-in-state source; the status column must be a status column', () => {
    const st = (over: Partial<ReportDefinition> = {}) =>
      base({ source: { kind: 'state_time', table: 'vehicles', statusColumn: 'lifecycle', windowDays: 30 }, dimensions: [{ key: 'day', label: 'Day', ref: 'state.day' }], measures: [{ key: 'h', label: 'H', fn: 'sum', ref: 'state.seconds', divideBy: 3600 }], ...over });
    const ok = resolveDefinition(st(), catalog);
    expect(ok.problems).toEqual([]);
    expect(ok.resolved?.source).toEqual({ kind: 'state_time', tableId: 't-veh', statusColumnId: 't-veh:lifecycle', windowDays: 30 });
    expect(ok.resolved?.dimensions[0].ref).toBe('state.day');
    expect(codes(base({ dimensions: [{ key: 'a', label: 'A', ref: 'state.day' }] }))).toEqual(['dimensions.0.ref:state_ref_not_allowed']);
    expect(codes(st({ source: { kind: 'state_time', table: 'vehicles', statusColumn: 'registration', windowDays: 30 } }))).toContain('source.statusColumn:not_status_column');
    expect(codes(st({ dimensions: [{ key: 'a', label: 'A', ref: 'state.seconds' }] }))).toEqual(['dimensions.0.ref:type_not_allowed']);
    expect(codes(st({ measures: [{ key: 'h', label: 'H', fn: 'sum', ref: 'state.nope' }] }))).toEqual(['measures.0.ref:unknown_column']);
  });

  test('nothing resolved when there are problems', () => {
    expect(resolveDefinition(base({ dimensions: [{ key: 'a', label: 'A', ref: 'nope' }] }), catalog).resolved).toBeNull();
  });
});

describe('[reports] toKeyForm', () => {
  test('round-trips', () => {
    const def = base({
      joins: [{ as: 'h', from: 'source', link: 'hub' }],
      dimensions: [{ key: 'hn', label: 'Hub', ref: 'h.name' }, { key: 'v', label: 'V', ref: 'id', scope: true }],
      measures: [{ key: 'km', label: 'Km', fn: 'sum', ref: 'odometer', where: [{ any: [{ column: 'h.capacity', op: 'gt', value: 1 }, { column: 'registration', op: 'is_empty' }] }] }],
    });
    const r = resolveDefinition(def, catalog).resolved!;
    const back = toKeyForm(r, catalog);
    expect(back.problems).toEqual([]);
    expect(back.definition).toEqual(def);
  });

  test('a deleted column reads back with a problem and a placeholder, not a throw', () => {
    const r = resolveDefinition(base({ dimensions: [{ key: 'a', label: 'A', ref: 'registration' }] }), catalog).resolved!;
    const without = catalogOf([{ ...vehicles, columns: vehicles.columns.filter((c) => c.key !== 'registration') }]);
    const back = toKeyForm(r, without);
    expect(back.problems.map((p) => `${p.path}:${p.code}`)).toEqual(['dimensions.0.ref:unknown_column']);
    expect(back.definition.dimensions[0].ref).toMatch(/^missing_[a-z0-9]+$/);
  });

  test('a deleted table reads back with a problem', () => {
    const r = resolveDefinition(base({ joins: [{ as: 'h', from: 'source', link: 'hub' }], dimensions: [{ key: 'a', label: 'A', ref: 'h.name' }] }), catalog).resolved!;
    const back = toKeyForm(r, catalogOf([vehicles]));
    expect(back.problems.map((p) => p.code)).toContain('unknown_table');
  });
});

describe('[reports] definitionHash', () => {
  test('equal definitions hash alike whatever the key order; a change changes it', () => {
    const a = resolveDefinition(base(), catalog).resolved!;
    const b = JSON.parse(JSON.stringify(a)) as typeof a;
    const reordered = { measures: b.measures, dimensions: b.dimensions, version: b.version, filters: b.filters, joins: b.joins, source: b.source } as typeof a;
    expect(definitionHash(reordered)).toBe(definitionHash(a));
    expect(definitionHash(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(definitionHash({ ...a, filters: [{ column: 'x', op: 'eq', value: 1 }] })).not.toBe(definitionHash(a));
  });
});

describe('[reports] hidden columns, at-time, labels', () => {
  const hiddenVeh = catalogOf([{ ...vehicles, hidden: ['odometer', 'hub'] }, hub]);
  test('a hidden column is a problem wherever it is read: ref, filter, measure where, join link', () => {
    expect(codes(base({ dimensions: [{ key: 'a', label: 'A', ref: 'odometer' }] }), hiddenVeh)).toEqual(['dimensions.0.ref:hidden_column']);
    expect(codes(base({ filters: [{ column: 'odometer', op: 'gt', value: 1 }] }), hiddenVeh)).toEqual(['filters.0.column:hidden_column']);
    expect(codes(base({ measures: [{ key: 'n', label: 'N', fn: 'count', where: [{ column: 'odometer', op: 'gt', value: 1 }] }] }), hiddenVeh)).toEqual(['measures.0.where.0.column:hidden_column']);
    expect(codes(base({ joins: [{ as: 'h', from: 'source', link: 'hub' }] }), hiddenVeh)).toEqual(['joins.0.link:hidden_column']);
    expect(codes(base(), hiddenVeh)).toEqual([]);
  });
  test('at_time and atTimeOf are not supported on table sources', () => {
    expect(codes(base({ atTimeOf: 'bought', dimensions: [{ key: 'a', label: 'A', ref: 'registration', at: 'at_time' }] }))).toEqual(['dimensions.0.at:not_supported', 'atTimeOf:not_supported']);
  });
  test('labels and display do not change the hash; the placeholder keeps the random tail of the id', () => {
    const a = resolveDefinition(base(), catalog).resolved!;
    const relabelled = { ...a, dimensions: a.dimensions.map((d) => ({ ...d, label: 'Other' })), measures: a.measures.map((m) => ({ ...m, label: 'Other' })), display: { chart: 'bar' as const } };
    expect(definitionHash(relabelled)).toBe(definitionHash(a));
    const r = resolveDefinition(base({ dimensions: [{ key: 'a', label: 'A', ref: 'registration' }] }), catalog).resolved!;
    const back = toKeyForm(r, catalogOf([{ ...vehicles, columns: vehicles.columns.filter((c) => c.key !== 'registration') }]));
    expect(back.definition.dimensions[0].ref).toBe('missing_stration');
  });
});
