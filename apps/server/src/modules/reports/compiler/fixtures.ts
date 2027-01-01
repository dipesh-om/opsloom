import type { TableMeta } from '@wb/types';
import { FIXTURE_WORKSPACE_ID, tableMetaFixture, type ColumnSpec } from '../../access/scope/fixtures';
import type { FilterItem, ReportDimension, ReportMeasure } from '@wb/types';
import type { ResolvedDefinition } from '../definition';

// Unit-test support for the report compiler (goldens and the state-time goldens). Definitions are built in the id form the
// resolver stores (`../definition.ts`): ref strings `<columnId>`, `<alias>.<columnId>`, `id`, `state.*`; the join aliases are
// `hub` and `city` here, which the compiler renders as `j1`, `j2`. Not imported by production code.

export const REPORT_WS = { id: FIXTURE_WORKSPACE_ID, schema: 'data_acme' };

/** A fixture TableMeta with readable physical names (schema `data_acme`, table = key, column = key), as option B produces. */
function readable(columns: Record<string, ColumnSpec>, key: string, opts: { workspaceId?: string; schema?: string } = {}): TableMeta {
  const m = tableMetaFixture(columns, { key, ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}) });
  const cols = m.table.columns.map((c) => ({ ...c, physicalName: c.key }));
  return {
    ...m,
    schema: opts.schema ?? 'data_acme',
    physicalName: key,
    table: { ...m.table, columns: cols },
    columnsByKey: new Map(cols.map((c) => [c.key, c])),
  };
}

export type FixtureTable = 'orders' | 'hubs' | 'cities' | 'vehicles';

/** Defaults: workspace FIXTURE_WORKSPACE_ID, schema `data_acme`. The integration specs pass their own. */
export function reportMetas(opts: { workspaceId?: string; schema?: string } = {}): Map<string, TableMeta> {
  const orders = readable(
    {
      hub: { link: 'hubs' },
      amount: 'number',
      weight_secs: 'number',
      status: 'single_select',
      placed_on: 'date',
      scheduled_at: 'datetime',
      note: 'text',
      tags: 'multi_select',
      body: 'long_text',
    },
    'orders',
    opts,
  );
  const hubs = readable({ name: 'text', code: 'text', city: { link: 'cities' } }, 'hubs', opts);
  const cities = readable({ name: 'text' }, 'cities', opts);
  const vehicles = readable({ registration: 'text', hub: { link: 'hubs' }, hub_code: 'text', city_code: 'text', lifecycle: 'status' }, 'vehicles', opts);
  return new Map([orders, hubs, cities, vehicles].map((m) => [m.table.id, m]));
}

export const tableId = (key: FixtureTable): string => [...reportMetas().values()].find((m) => m.table.key === key)!.table.id;

/** The id of column `key` of table `table`. */
export function colId(table: FixtureTable, key: string): string {
  const meta = [...reportMetas().values()].find((m) => m.table.key === table)!;
  return meta.columnsByKey.get(key)!.id;
}

/** `hub` and `city` are the join aliases the fixture definitions use (compiled as `j1` and `j2`). */
export type RelAlias = 'source' | 'hub' | 'city';
const prefixed = (alias: RelAlias, col: string): string => (alias === 'source' ? col : `${alias}.${col}`);

export const ref = (table: FixtureTable, key: string, alias: RelAlias = 'source'): string => prefixed(alias, colId(table, key));
/** The row id (`id`) or a system column (by its id on `table`). */
export const sys = (
  system: 'id' | 'row_no' | 'created_at' | 'updated_at' | 'created_by' | 'updated_by',
  alias: RelAlias = 'source',
  table: FixtureTable = 'orders',
): string => prefixed(alias, system === 'id' ? 'id' : colId(table, system));

const dim = (key: string, r: string, bucket?: ReportDimension['bucket']): ReportDimension => ({
  key,
  label: key,
  ref: r,
  ...(bucket ? { bucket } : {}),
});
const count = (key: string, extra: Partial<Extract<ReportMeasure, { fn: 'count' }>> = {}): ReportMeasure => ({ key, label: key, fn: 'count', ...extra });

export function definition(parts: Partial<ResolvedDefinition>): ResolvedDefinition {
  return { version: 1, source: { kind: 'table', tableId: tableId('orders') }, joins: [], filters: [], dimensions: [], measures: [count('orders')], ...parts };
}

const hubJoin = { as: 'hub', from: 'source', linkColumnId: colId('orders', 'hub'), tableId: tableId('hubs') } as const;
const cityJoin = { as: 'city', from: 'hub', linkColumnId: colId('hubs', 'city'), tableId: tableId('cities') } as const;
const orderFilter = (key: string, op: 'in' | 'eq' | 'between' | 'is_not_empty' | 'contains', value?: unknown): FilterItem =>
  ({ column: colId('orders', key), op, ...(value === undefined ? {} : { value }) }) as FilterItem;

export const GOLDEN_DEFS: [string, ResolvedDefinition][] = [
  ['table_count_by_hub', definition({ dimensions: [dim('hub', ref('orders', 'hub'))] })],
  ['table_count_no_dimensions', definition({})],
  [
    'table_count_ref_by_status',
    definition({ dimensions: [dim('status', ref('orders', 'status'))], measures: [count('notes', { ref: ref('orders', 'note') })] }),
  ],
  [
    'table_sum_where_divide_by',
    definition({
      dimensions: [dim('status', ref('orders', 'status'))],
      measures: [
        { key: 'hours', label: 'Hours', fn: 'sum', ref: ref('orders', 'weight_secs'), divideBy: 3600, where: [orderFilter('status', 'in', ['open', 'held'])] },
      ],
    }),
  ],
  [
    'table_avg_helpers',
    definition({
      dimensions: [dim('status', ref('orders', 'status'))],
      measures: [{ key: 'avg_amount', label: 'Average amount', fn: 'avg', ref: ref('orders', 'amount') }],
    }),
  ],
  [
    'table_min_max_date',
    definition({
      dimensions: [dim('status', ref('orders', 'status'))],
      measures: [
        { key: 'first_placed', label: 'First', fn: 'min', ref: ref('orders', 'placed_on') },
        { key: 'last_placed', label: 'Last', fn: 'max', ref: ref('orders', 'placed_on') },
      ],
    }),
  ],
  [
    'table_distinct_hubs',
    definition({ dimensions: [dim('status', ref('orders', 'status'))], measures: [{ key: 'hubs', label: 'Hubs', fn: 'distinct', ref: ref('orders', 'hub') }] }),
  ],
  ['table_bucket_day_datetime', definition({ dimensions: [dim('day', ref('orders', 'scheduled_at'), 'day')] })],
  ['table_bucket_week_date', definition({ dimensions: [dim('week', ref('orders', 'placed_on'), 'week')] })],
  ['table_bucket_month_date', definition({ dimensions: [dim('month', ref('orders', 'placed_on'), 'month')] })],
  ['table_bucket_month_created_at', definition({ dimensions: [dim('month', sys('created_at'), 'month')] })],
  ['table_bucket_quarter_date', definition({ dimensions: [dim('quarter', ref('orders', 'placed_on'), 'quarter')] })],
  ['table_bucket_year_created_at', definition({ dimensions: [dim('year', sys('created_at'), 'year')] })],
  [
    'table_filters_relative_before',
    definition({
      dimensions: [dim('status', ref('orders', 'status'))],
      filters: [
        { column: colId('orders', 'placed_on'), op: 'lt', value: { relative: 'today' } },
        { column: colId('orders', 'scheduled_at'), op: 'lte', value: { relative: 'this_month' } },
      ],
    }),
  ],
  [
    'table_join_dimension',
    definition({
      joins: [hubJoin],
      dimensions: [dim('hub_name', ref('hubs', 'name', 'hub'))],
      measures: [count('orders'), { key: 'total', label: 'Total', fn: 'sum', ref: ref('orders', 'amount') }],
    }),
  ],
  [
    'table_two_hop_join',
    definition({ joins: [hubJoin, cityJoin], dimensions: [dim('hub_name', ref('hubs', 'name', 'hub')), dim('city_name', ref('cities', 'name', 'city'))] }),
  ],
  [
    'table_filters_relative_in',
    definition({
      dimensions: [dim('status', ref('orders', 'status'))],
      filters: [
        orderFilter('status', 'in', ['open', 'held']),
        { column: colId('orders', 'placed_on'), op: 'eq', value: { relative: 'last_7_days' } },
        { column: colId('orders', 'scheduled_at'), op: 'between', value: [{ relative: 'this_month' }, '2026-12-31T00:00:00Z'] },
      ],
    }),
  ],
  [
    'table_filter_on_join_column',
    definition({
      joins: [hubJoin],
      dimensions: [dim('hub_name', ref('hubs', 'name', 'hub'))],
      filters: [{ column: `hub.${colId('hubs', 'code')}`, op: 'eq', value: 'BLR' }],
    }),
  ],
  [
    'table_percent_ratio',
    definition({
      dimensions: [dim('hub', ref('orders', 'hub'))],
      measures: [
        count('all_orders'),
        count('open_orders', { where: [orderFilter('status', 'in', ['open'])] }),
        { key: 'open_pct', label: 'Open %', fn: 'percent', numerator: 'open_orders', denominator: 'all_orders' },
      ],
    }),
  ],
  [
    'table_percent_share',
    definition({
      dimensions: [dim('hub', ref('orders', 'hub'))],
      measures: [{ key: 'open_share', label: 'Open share', fn: 'percent', where: [orderFilter('status', 'in', ['open'])] }],
    }),
  ],
  ['table_system_dimensions', definition({ dimensions: [dim('row', sys('id')), dim('number', sys('row_no')), dim('creator', sys('created_by'))] })],
];

// ---- time-in-state goldens (the table `vehicles`, status column `lifecycle`) ----

export const stateSource = (windowDays: number): ResolvedDefinition['source'] => ({
  kind: 'state_time',
  tableId: tableId('vehicles'),
  statusColumnId: colId('vehicles', 'lifecycle'),
  windowDays,
});
const vehicleHub = { as: 'hub', from: 'source', linkColumnId: colId('vehicles', 'hub'), tableId: tableId('hubs') } as const;
const stateKeys = (...keys: string[]): FilterItem => ({ column: 'state.key', op: 'in', value: keys });
const seconds = (key: string, where?: FilterItem[], fn: 'sum' | 'avg' = 'sum', divideBy?: number): ReportMeasure => ({
  key,
  label: key,
  fn,
  ref: 'state.seconds',
  ...(where ? { where } : {}),
  ...(divideBy ? { divideBy } : {}),
});

export const STATE_GOLDEN_DEFS: [string, ResolvedDefinition][] = [
  [
    'state_vehicle_utilisation',
    definition({
      source: stateSource(35),
      joins: [vehicleHub],
      dimensions: [
        dim('day', 'state.day'),
        dim('vehicle', sys('id')),
        dim('registration', ref('vehicles', 'registration')),
        dim('hub', ref('vehicles', 'hub')),
        { ...dim('hub_name', ref('hubs', 'name', 'hub')) },
        { ...dim('hub_code', ref('vehicles', 'hub_code')), scope: true },
        { ...dim('city_code', ref('vehicles', 'city_code')), scope: true },
      ],
      measures: [
        seconds('on_road_hours', [stateKeys('on_road')], 'sum', 3600),
        seconds('available_hours', [stateKeys('reserved', 'on_road', 'temp_dropped')], 'sum', 3600),
        { key: 'utilisation', label: 'Utilisation %', fn: 'percent', numerator: 'on_road_hours', denominator: 'available_hours' },
      ],
    }),
  ],
  [
    'state_on_road_hours_by_day',
    definition({
      source: stateSource(30),
      dimensions: [dim('day', 'state.day')],
      measures: [seconds('on_road_hours', [stateKeys('on_road')], 'sum', 3600)],
    }),
  ],
  [
    'state_avg_seconds_per_state',
    definition({ source: stateSource(14), dimensions: [dim('state', 'state.key')], measures: [seconds('avg_seconds', undefined, 'avg')] }),
  ],
  [
    'state_window_one_day_filter',
    definition({
      source: stateSource(1),
      dimensions: [dim('vehicle', sys('id'))],
      filters: [{ column: 'state.key', op: 'eq', value: 'on_road' }],
      measures: [seconds('on_road_seconds')],
    }),
  ],
  [
    'state_day_dimension_with_join',
    definition({
      source: stateSource(7),
      joins: [vehicleHub],
      dimensions: [dim('day', 'state.day'), dim('hub_name', ref('hubs', 'name', 'hub'))],
      filters: [{ column: 'state.day', op: 'gte', value: '2026-10-01' }],
      measures: [{ key: 'rows', label: 'rows', fn: 'count' }, seconds('total_seconds')],
    }),
  ],
];
