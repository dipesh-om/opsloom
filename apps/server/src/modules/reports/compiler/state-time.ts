import { isDate, isFilterGroup, isUuid, USER_SCHEDULE_TZ, RelativeDateEnum, type FilterClause, type FilterItem, type RelativeDate } from '@wb/types';
import { quoteIdent, quoteLiteral } from '../../tables/ddl/physical';
import { relativeRangeSql } from './relative-sql';
import type { ResolvedDefinition } from '../definition';

// The time-in-state source (spec §5.4, §6.4): one input row per (source row, state key, IST day) with the seconds the row
// spent in that state that day. This file builds the CTEs `w`, `h`, `iv`, `d` and the state.* clauses; report-compiler.ts
// plugs them in as a SourcePlan (`d join <source table> r on r.id = d.row_id and r.archived_at is null`).

export const MIN_WINDOW_DAYS = 1;
export const MAX_WINDOW_DAYS = 400;

/** Relations the CTEs read; all three are on the compiler's allow-list. */
export const STATE_TIME_RELATIONS: readonly string[] = ['"public"."run_history"', '"public"."workflow_runs"', '"public"."states"'];

/** The CTE alias the state columns are read from. */
export const STATE_ALIAS = 'd';
const STATE_COLUMN: Record<'key' | 'day' | 'seconds', string> = { key: 'state_key', day: 'day', seconds: 'seconds' };

/** `"d"."state_key"`, `"d"."day"` or `"d"."seconds"`. */
export const stateColumnSql = (state: 'key' | 'day' | 'seconds'): string => `${quoteIdent(STATE_ALIAS)}.${quoteIdent(STATE_COLUMN[state])}`;

/**
 * A change-triggered refresh cannot know when a time-in-state view goes stale (it depends on `now()` and on run history),
 * so only scheduled and on-demand refreshes are allowed for it (spec §7.5; the refresh service answers `invalid_config`).
 */
export function refreshOnChangeAllowed(def: Pick<ResolvedDefinition, 'source'>): boolean {
  return def.source.kind !== 'state_time';
}

const uuidLiteral = (id: string, what: string): string => {
  if (!isUuid(id)) throw new Error(`state-time: ${what} is not a uuid`);
  return `${quoteLiteral(id)}::uuid`;
};

/** The four CTEs as `name as (...)` texts, in order (they go after `with`, comma-separated). */
export function stateTimeCtes(src: { wsId: string; tableId: string; statusColumnId: string; windowDays: number }): string[] {
  const { windowDays } = src;
  if (!Number.isInteger(windowDays) || windowDays < MIN_WINDOW_DAYS || windowDays > MAX_WINDOW_DAYS) {
    throw new Error(`state-time: windowDays must be an integer from ${MIN_WINDOW_DAYS} to ${MAX_WINDOW_DAYS}`);
  }
  const ws = uuidLiteral(src.wsId, 'workspace id');
  const tbl = uuidLiteral(src.tableId, 'table id');
  const col = uuidLiteral(src.statusColumnId, 'status column id');
  const tz = quoteLiteral(USER_SCHEDULE_TZ);
  return [
    `w as (
  select ((date_trunc('day', now() at time zone ${tz}) - interval '${windowDays - 1} days') at time zone ${tz}) as w0
)`,
    `h as (
  select wr.row_id,
         st.key        as state_key,
         rh.created_at as s,
         lead(rh.created_at) over (partition by wr.row_id order by rh.created_at, rh.id) as next_s,
         wr.status     as run_status,
         wr.completed_at as run_end
    from public.run_history rh
    join public.workflow_runs wr on wr.workspace_id = rh.workspace_id and wr.id = rh.run_id
    join public.states st        on st.workspace_id = rh.workspace_id and st.id = rh.to_state_id
   where rh.workspace_id = ${ws}
     and wr.workspace_id = ${ws}
     and wr.table_id = ${tbl}
     and wr.status_column_id = ${col}
     and rh.to_state_id is not null
)`,
    `iv as (
  select row_id, state_key, s,
         case when run_status in ('cancelled', 'failed') then least(coalesce(next_s, run_end), run_end)
              else coalesce(next_s, now()) end as e
    from h
)`,
    `d as (
  select iv.row_id, iv.state_key, g.day::date as day,
         extract(epoch from
             least(iv.e, ((g.day::date + 1)::timestamp at time zone ${tz}))
           - greatest(iv.s, (g.day::date::timestamp at time zone ${tz}))) as seconds
    from iv
    cross join w
    cross join lateral generate_series(
           (greatest(iv.s, w.w0) at time zone ${tz})::date::timestamp,
           ((iv.e - interval '1 microsecond') at time zone ${tz})::date::timestamp,
           interval '1 day') as g(day)
   where iv.e > iv.s and iv.e > w.w0
)`,
  ];
}

// ---- state.key / state.day clauses ----

const MAX_LIST = 1000;
const isRelative = (v: unknown): v is { relative: RelativeDate } =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  Object.keys(v).length === 1 &&
  RelativeDateEnum.safeParse((v as { relative?: unknown }).relative).success;

const bad = (msg: string): never => {
  throw new Error(`state-time: ${msg}`);
};

function keyClause(c: FilterClause): string {
  const col = stateColumnSql('key');
  const one = (v: unknown): string => (typeof v === 'string' && v !== '' ? quoteLiteral(v) : bad(`state.key ${c.op} needs a non-empty string`));
  const list = (): string => {
    const v = c.value;
    if (!Array.isArray(v) || v.length < 1 || v.length > MAX_LIST || !v.every((x) => typeof x === 'string' && x !== ''))
      bad(`state.key ${c.op} needs 1 to ${MAX_LIST} non-empty strings`);
    return `ARRAY[${(v as string[]).map(quoteLiteral).join(', ')}]::text[]`;
  };
  switch (c.op) {
    case 'in':
      return `${col} = any(${list()})`;
    case 'not_in':
      return `${col} <> all(${list()})`;
    case 'eq':
      return `${col} = ${one(c.value)}`;
    case 'neq':
      return `${col} <> ${one(c.value)}`;
    default:
      return bad(`state.key does not support op ${JSON.stringify(c.op)}`);
  }
}

function dayClause(c: FilterClause): string {
  const col = stateColumnSql('day');
  const abs = (v: unknown): string => (isDate(v) ? `${quoteLiteral(v)}::date` : bad(`state.day ${c.op} needs an ISO date or a relative date`));
  const bounds = (v: { relative: RelativeDate }) => relativeRangeSql(v.relative, USER_SCHEDULE_TZ, 'date');
  const inRange = (v: { relative: RelativeDate }): string => `(${col} >= ${bounds(v).from} and ${col} < ${bounds(v).to})`;
  const scalar = (cmp: string): string => `${col} ${cmp} ${abs(c.value)}`;
  // a relative bound, as for table date columns: lt before the range, gte from its start, lte through its end, gt after it
  const edge = (cmp: '<' | '>=', side: 'from' | 'to', plain: string): string => (isRelative(c.value) ? `${col} ${cmp} ${bounds(c.value)[side]}` : scalar(plain));
  switch (c.op) {
    case 'eq':
      return isRelative(c.value) ? inRange(c.value) : scalar('=');
    case 'neq':
      return isRelative(c.value) ? `not ${inRange(c.value)}` : scalar('<>');
    case 'gt':
      return edge('>=', 'to', '>');
    case 'gte':
      return edge('>=', 'from', '>=');
    case 'lt':
      return edge('<', 'from', '<');
    case 'lte':
      return edge('<', 'to', '<=');
    case 'between': {
      if (isRelative(c.value)) return inRange(c.value);
      if (!Array.isArray(c.value) || c.value.length !== 2) return bad('state.day between needs [from, to]');
      const [lo, hi] = c.value as [unknown, unknown];
      // as for table date columns: a relative low end is inclusive of its first day, a relative high end exclusive of the day after its last
      const low = isRelative(lo) ? `${col} >= ${bounds(lo).from}` : `${col} >= ${abs(lo)}`;
      const high = isRelative(hi) ? `${col} < ${bounds(hi).to}` : `${col} <= ${abs(hi)}`;
      if (!isRelative(lo) && !isRelative(hi) && (lo as string) > (hi as string)) bad('state.day between is out of order');
      return `(${low} and ${high})`;
    }
    default:
      return bad(`state.day does not support op ${JSON.stringify(c.op)}`);
  }
}

function clauseSql(c: FilterClause): string {
  if (c.column === 'state.key') return keyClause(c);
  if (c.column === 'state.day') return dayClause(c);
  return bad(`unknown state column ${JSON.stringify(c.column)}`);
}

/**
 * A filter item over `state.key` / `state.day` as inlined SQL against the `d` CTE: values are checked here and go through
 * quoteLiteral, never raw. A group renders as `(a or b)`. Ops: state.key in, not_in, eq, neq; state.day eq, neq, gt, gte,
 * lt, lte, between, each with a relative date too.
 */
export function compileStateClause(item: FilterItem): string {
  if (!isFilterGroup(item)) return clauseSql(item);
  if (item.any.length === 0) bad('a filter group needs at least one clause');
  return `(${item.any.map(clauseSql).join(' or ')})`;
}
