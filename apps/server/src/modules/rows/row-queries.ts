import type { ResolvedAccess, SqlPredicate, TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { tableRef } from '../tables/ddl/physical';
import { predicateSql } from '../../common/access/predicate';
import type { DB } from '../../db/schema.generated';
import type { PhysicalColumnDTO, TableCatalog } from '../tables/table-catalog';
import { hydrateLinkColumns, type LinkTarget } from './query/row-reader';

// Read helpers shared by `RowWriter` (Task 11/12), `RowsService` and `RowDetailService` (Task 13): querying a
// generated table by a `SqlPredicate`, and hydrating `link` cell titles. Pure I/O over the caller's own transaction;
// no access decisions of their own (the caller resolves `ResolvedAccess`/`EffectiveAccess` first).

export type RawRow = Record<string, unknown>;

/**
 * Whether `rowId` currently satisfies `pred` — `null` means "all rows" (`ResolvedAccess.rowPredicate`, §5 access.ts),
 * so that case never runs a query. Reads the row in the CALLER's transaction, so a just-written row is checked
 * against its own new values (read-your-writes).
 */
export async function rowSatisfiesPredicate(tx: Transaction<DB>, meta: TableMeta, pred: SqlPredicate | null, rowId: string): Promise<boolean> {
  if (!pred) return true;
  const { rel, guard } = tableRef(meta);
  const cond = predicateSql(pred);
  // the guard is on the outer select, which is always evaluated (inside the exists it would be skipped for a zero-row scan)
  const r = await sql<{ ok: boolean }>`select exists(select 1 from ${rel} as r where r.id = ${rowId}::uuid and (${cond})) ok where ${guard}`.execute(tx);
  return r.rows[0]?.ok === true;
}

/**
 * The reader's resolved access to a link TARGET table (`RowAccessPort.effectiveAccess` for that table, or a cached
 * equivalent). Link titles are target-table data: they are only ever read through the reader's own access to the
 * target (same rule as B's list, `track-b-query.md` Task 8: "title null when the target title column is hidden or the
 * target row is outside the reader's view scope").
 */
export type TargetAccess = (targetTableId: string) => Promise<ResolvedAccess>;

/** `hydrateLinkTitlesForRows` for a single record. */
export function hydrateLinkTitles(tx: Transaction<DB>, catalog: TableCatalog, meta: TableMeta, rec: RawRow, targetAccess: TargetAccess, actor?: LinkTarget['actor']): Promise<Map<string, string | null>> {
  return hydrateLinkTitlesForRows(tx, catalog, meta, [rec], targetAccess, actor);
}

/**
 * `title` = the target row's title column value (trimmed; falls back below when empty), else its display id — only for
 * target rows the reader can view (`view` action and `rowPredicate.view` of the TARGET table, via `targetAccess`), and
 * never from a title column that is hidden for the reader (then `null`). A target the reader cannot view, or that has
 * since become unreadable/gone, is skipped: its links stay `title: null` (the row-mapper's default without a map
 * entry); the link id itself is this row's own cell. One query per link column (its distinct target ids over all the
 * rows), not per row; the map is keyed by `linkTitleKey(target table, id)`.
 */
export async function hydrateLinkTitlesForRows(
  tx: Transaction<DB>,
  catalog: TableCatalog,
  meta: TableMeta,
  recs: RawRow[],
  targetAccess: TargetAccess,
  actor?: LinkTarget['actor'],
): Promise<Map<string, string | null>> {
  const titles = new Map<string, string | null>();
  if (recs.length === 0) return titles;
  const linkCols = [...meta.columnsByKey.values()].filter((c): c is PhysicalColumnDTO & { linkTableId: string } => c.type === 'link' && !!c.linkTableId);
  if (linkCols.length === 0) return titles;

  const targets = new Map<string, LinkTarget>();
  for (const targetTableId of new Set(linkCols.map((c) => c.linkTableId))) {
    try {
      targets.set(targetTableId, { meta: await catalog.load(tx, targetTableId, { workspaceId: meta.table.workspaceId }), access: await targetAccess(targetTableId), actor });
    } catch {
      // a target that is gone or unreadable: its links stay `title: null`
    }
  }
  return hydrateLinkColumns(tx, linkCols, recs, targets);
}
