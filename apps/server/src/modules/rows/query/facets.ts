import {
  type CellValue,
  type ColumnTypeDescriptor,
  type FacetQuery,
  type FacetResult,
  type FacetValue,
  type ResolvedAccess,
  type TableMeta,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { PhysicalColumnDTO } from '../../tables/table-catalog';
import { scopeWhere } from './access-scope';
import { predicateOf } from './predicate-columns';
import { tableRef } from '../../tables/ddl/physical';
import { behaviourOf } from './column-behaviour';
import { choicesOf, compileFacetSql, facetColumn, toQuery, type FacetMode } from './compile';
import { memberNames } from './members';
import { targetTitles, withSearchableTitle, type LinkTarget } from './row-reader';

export { facetColumn, type FacetMode };

// Facets (Task 9) and group counts (Task 10): ONE builder, two modes. A facet is the cascading filter list of one
// column: every OTHER filter applies (the column's own is excluded so the user can widen a selection), ordered by
// count. A group count is the grid's group-by: EVERY filter applies and the groups are ordered by value (option
// position for select/status) so they stay stable. Which types are facetable, whether the cells unnest and how a
// value is labelled all come from the column's descriptor facet (Rev 7 H10): no branching on the column type here.

type FacetKind = ColumnTypeDescriptor['facet']['label'];

const EMPTY_LABEL = '(Empty)';
/** A link value whose target title the reader cannot see (FacetValue.label is a string, never null). */
const HIDDEN_LABEL = '';

/**
 * The value as the API returns it (and as a `raw` label's `format` receives it, from the String()ed key): a numeric
 * cell is a JSON number (numeric(18,2) arrives from the driver as a string), a boolean cell a boolean.
 */
const typedValue = (d: ColumnTypeDescriptor, v: unknown): unknown => {
  if (d.facet.unnest) return v;
  if (d.storage.compare === 'numeric') return Number(v);
  if (d.storage.compare === 'boolean') return v === true || v === 'true';
  return v;
};

interface Ctx {
  meta: TableMeta;
  column: PhysicalColumnDTO;
  q: FacetQuery;
  access: ResolvedAccess;
  tz: string;
  now: Date;
  mode: FacetMode;
  /** The facet column's link target (label 'link' only). */
  target: LinkTarget | undefined;
}

type LabelResolver = (tx: Transaction<any>, c: Ctx, values: string[]) => Promise<Map<string, string>>; // eslint-disable-line @typescript-eslint/no-explicit-any
export const LABELS: Record<FacetKind, LabelResolver> = {
  // the descriptor's display text (a text cell shows itself; a registered type shows what its formatter says)
  raw: async (_tx, c, values) => {
    const d = behaviourOf(c.column);
    return new Map(values.map((k) => [k, d.format(c.column, typedValue(d, k) as CellValue)]));
  },
  boolean: async () => new Map([['true', 'Yes'], ['false', 'No']]),
  option: async (_tx, c) => new Map(choicesOf(c.column).map((o) => [o.value, o.label])),
  // profile full_name, else email, of this workspace's members (any membership status); anyone else keeps the id as label
  member: (tx, c, ids) => memberNames(tx, c.meta.table.workspaceId, ids),
  // the target row's title (else its display id), with the TARGET table's scope and title permission as in hydrateLinkTitles;
  // hidden title / out-of-scope / vanished target → HIDDEN_LABEL (the caller keeps the uuid value)
  link: (tx, c, ids) => targetTitles(tx, c.target, ids),
};

export interface RunFacetInput {
  meta: TableMeta;
  column: PhysicalColumnDTO;
  q: FacetQuery;
  access: ResolvedAccess;
  tz: string;
  now: Date;
  mode: FacetMode;
  target?: LinkTarget | undefined;
  /** statement_timeout of the whole facet transaction, ms. */
  timeoutMs: number;
  /** Test only: sleep 50 ms first so a tiny timeout fires. */
  slow?: boolean | undefined;
}

/**
 * Runs the facet statement and the small label query inside the caller's transaction. A 57014 (statement timeout)
 * propagates as the raw pg error; the caller turns it into `{values: [], partial: true}` after rolling back.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function runFacet(tx: Transaction<any>, input: RunFacetInput): Promise<FacetResult> {
  // A bound parameter, like DbService.settingsStatement — `set local` itself takes no parameters.
  await sql`select set_config('statement_timeout', ${`${input.timeoutMs}ms`}, true)`.execute(tx);
  if (input.slow) await sql`select pg_sleep(0.05)`.execute(tx);
  const c: Ctx = { ...input, target: input.target };
  const stmt = compileFacetSql(input.meta, input.column.key, input.q, input.access.rowPredicate.view ?? null, {
    tz: input.tz, now: input.now, columns: predicateOf(input.access), mode: input.mode, target: await withSearchableTitle(tx, input.target),
  });
  const rows = (await tx.executeQuery<{ v: unknown; n: number }>(toQuery(stmt))).rows;
  const d = behaviourOf(c.column);
  const desc = d.facet;
  const keys = rows.filter((r) => r.v !== null).map((r) => String(r.v));
  const labels = await LABELS[desc.label](tx, c, keys);
  const values: FacetValue[] = rows.map((r) => {
    if (r.v === null) return { value: null, label: EMPTY_LABEL, count: r.n };
    const key = String(r.v);
    return { value: typedValue(d, r.v) as FacetValue['value'], label: labels.get(key) ?? (desc.label === 'link' ? HIDDEN_LABEL : key), count: r.n };
  });
  return { values, partial: false };
}
