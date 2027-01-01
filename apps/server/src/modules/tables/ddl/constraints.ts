import { COLUMN_TYPES, type TableMeta } from '@wb/types';
import { type RawBuilder, sql, type SqlBool, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import type { PhysicalColumnDTO } from '../table-catalog';
import { uniqueModeOf } from './column-types';
import { withRole } from './ddl-executor';
import { IDENT_RE, tableRef } from './physical';

// Task 7: the violator reports of setRequired / setUnique and the option usage of setColumnOptions. Every query runs
// as wb_app (the tenant wall applies; archived rows are included) in the caller's withDdl transaction, before the DDL,
// so the report and the constraint see the same rows (the exclusive advisory lock holds RowWriters off).

/** Violator samples per report (Global Constraints: ≤ 20). */
export const VIOLATOR_LIMIT = 20;

export interface Violator {
  rowId: string;
  value: unknown;
}

/** `data_<ws>.t_<id>` and `c_<id>` as identifiers, checked against the ids (never taken from anywhere else). */
function physical(meta: TableMeta, col: PhysicalColumnDTO): { t: RawBuilder<unknown>; g: RawBuilder<SqlBool>; c: RawBuilder<unknown> } {
  if (!IDENT_RE.test(meta.schema) || !IDENT_RE.test(meta.physicalName) || !IDENT_RE.test(col.physicalName)) {
    throw new PlatformError('internal', `column ${col.id}: unexpected physical names`);
  }
  const { rel, guard } = tableRef(meta);
  return { t: rel, g: guard, c: sql.id(col.physicalName) as RawBuilder<unknown> };
}

/** The SQL that says a cell is empty (null, `'{}'` for multi_select, `'[]'` for file): the one definition of `required`'s violators and of the config plan's "column holds data". */
export function emptyCellSql(col: PhysicalColumnDTO, c: RawBuilder<unknown>): RawBuilder<unknown> {
  const shape = COLUMN_TYPES.get(col.type).storage.shape;
  return shape === 'array' ? sql`${c} is null or cardinality(${c}) = 0` : shape === 'json' ? sql`${c} is null or ${c} = '[]'::jsonb` : sql`${c} is null`;
}

/** Rows whose cell is empty for `required`: null, `'{}'` (multi_select) or `'[]'` (file); archived rows included. */
export async function requiredViolators(tx: Transaction<DB>, meta: TableMeta, col: PhysicalColumnDTO, limit = VIOLATOR_LIMIT): Promise<Violator[]> {
  const { t, g, c } = physical(meta, col);
  const empty = emptyCellSql(col, c);
  return withRole(tx, 'wb_app', async () =>
    (
      await sql<{ id: string; v: unknown }>`select id, ${c} v from ${t} where ${g} and (${empty}) order by id limit ${limit}`.execute(tx)
    ).rows.map((r) => ({ rowId: r.id, value: r.v })),
  );
}

/** How many rows `requiredViolators` would list (no values, no limit). */
export async function requiredViolatorCount(tx: Transaction<DB>, meta: TableMeta, col: PhysicalColumnDTO): Promise<number> {
  const { t, g, c } = physical(meta, col);
  const empty = emptyCellSql(col, c);
  return withRole(tx, 'wb_app', async () => Number((await sql<{ n: string }>`select count(*) n from ${t} where ${g} and (${empty})`.execute(tx)).rows[0]?.n ?? 0));
}

/**
 * Rows in groups of equal values with `count(*) > 1`: compared as `lower(btrim(c))` for a `ci_trim` type (the unique
 * index expression, from the descriptor's `storage.unique`), as `c` otherwise; nulls are never duplicates. Samples are ordered by the
 * compared value, so duplicates come out next to each other. multi_select, file and status → `invalid_options`.
 */
export async function uniqueViolators(tx: Transaction<DB>, meta: TableMeta, col: PhysicalColumnDTO, limit = VIOLATOR_LIMIT): Promise<Violator[]> {
  const mode = uniqueModeOf(col.type);
  if (mode === null) {
    throw new PlatformError('invalid_options', `A ${col.type} column cannot be unique`, { reason: 'unique_not_allowed' });
  }
  const { t, g, c } = physical(meta, col);
  const key = mode === 'ci_trim' ? sql`lower(btrim(${c}))` : c;
  return withRole(tx, 'wb_app', async () =>
    (
      await sql<{ id: string; v: unknown }>`
        with k as (select id, ${c} v, ${key} k from ${t} where ${key} is not null),
             d as (select k from k group by k having count(*) > 1)
        select k.id, k.v from k join d on d.k = k.k where ${g} order by k.k, k.id limit ${limit}`.execute(tx)
    ).rows.map((r) => ({ rowId: r.id, value: r.v })),
  );
}

/** How many rows `uniqueViolators` would list (no values, no limit). */
export async function uniqueViolatorCount(tx: Transaction<DB>, meta: TableMeta, col: PhysicalColumnDTO): Promise<number> {
  const mode = uniqueModeOf(col.type);
  if (mode === null) throw new PlatformError('invalid_options', `A ${col.type} column cannot be unique`, { reason: 'unique_not_allowed' });
  const { t, g, c } = physical(meta, col);
  const key = mode === 'ci_trim' ? sql`lower(btrim(${c}))` : c;
  return withRole(tx, 'wb_app', async () =>
    Number(
      (
        await sql<{ n: string }>`
          with k as (select id, ${key} k from ${t} where ${g} and ${key} is not null),
               d as (select k from k group by k having count(*) > 1)
          select count(*) n from k join d on d.k = k.k`.execute(tx)
      ).rows[0]?.n ?? 0,
    ),
  );
}

/**
 * Values of a single_select / multi_select column held by rows (archived included) that are not in `keep`, with the
 * number of rows holding each, ordered by value (the `options_in_use` details).
 */
export async function optionsInUse(
  tx: Transaction<DB>,
  meta: TableMeta,
  col: PhysicalColumnDTO,
  keep: readonly string[],
): Promise<{ value: string; count: number }[]> {
  const { t, g, c } = physical(meta, col);
  const q =
    col.type === 'multi_select'
      ? sql<{ value: string; count: number }>`
          select v value, count(distinct r.id)::int count from ${t} r cross join lateral unnest(r.${c}) v
          where ${g} and not (v = any (${[...keep]}::text[])) group by v order by v`
      : sql<{ value: string; count: number }>`
          select ${c} value, count(*)::int count from ${t}
          where ${g} and ${c} is not null and not (${c} = any (${[...keep]}::text[])) group by ${c} order by ${c}`;
  return withRole(tx, 'wb_app', async () => (await q.execute(tx)).rows);
}
