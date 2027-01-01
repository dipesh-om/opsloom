import { flattenClauses, isUuid, type RelatedView, type ResolvedAccess } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { isVisible } from '../../common/access/column-levels';
import { PlatformError } from '../../common/errors';
import type { RowAccessPort } from '../../common/access/row-access.port';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { validateClauses } from '../rows/query/params';
import type { TableCatalog } from './table-catalog';

// CE-O6: `settings.relatedViews` is checked when it is saved. The config only selects (a linked table, a grouping column, columns
// and places); what a reader gets is decided per reader by the related-rows read, so nothing here widens access.

/** Column types a `groupBy` may use: scalar values whose text form is the group's identity (not files, lists, text bodies or links). */
export const GROUPABLE_TYPES: ReadonlySet<string> = new Set(['text', 'email', 'phone', 'number', 'currency', 'date', 'datetime', 'checkbox', 'single_select', 'member', 'status']);

function bad(i: number, field: string, message: string): never {
  throw new PlatformError('validation_failed', message, { issues: [{ path: ['settings', 'relatedViews', i, field], message }] });
}

/**
 * Every view names a live link column of another table that points at `tableId`, a grouping column that can group and live columns
 * of that same table, and the saver must be able to see that table and each of those columns (an id the saver cannot read is not
 * theirs to wire up). A view left stale later (a column deleted) is left out of the listing and answers 404.
 */
export async function assertRelatedViews(
  deps: { catalog: TableCatalog; access: RowAccessPort },
  tx: Transaction<DB>,
  ctx: TenantContext,
  tableId: string,
  views: readonly RelatedView[],
): Promise<void> {
  const ws = ctx.workspaceId;
  // one lookup per table however many views name it
  const seen = new Map<string, Promise<ResolvedAccess>>();
  const accessOf = (id: string): Promise<ResolvedAccess> => {
    let p = seen.get(id);
    if (!p) seen.set(id, (p = deps.access.effectiveAccess(ctx, id)));
    return p;
  };
  for (const [i, v] of views.entries()) {
    if (v.source.kind === 'step') {
      // a status column of this table that a workflow is bound to; the saver must be able to read it (not hidden, not masked)
      const mine = await deps.catalog.load(tx, tableId, { workspaceId: ws });
      const sid = v.source.statusColumnId;
      const col = [...mine.columnsByKey.values()].find((c) => c.id === sid && c.deletedAt === null && !c.isSystem);
      if (!col || !mine.table.workflows.some((w) => w.statusColumnId === sid)) bad(i, 'source', 'statusColumnId must be a status column of this table with a workflow bound');
      const own = await accessOf(tableId);
      if (!isVisible(own.columns, col.key) || Object.hasOwn(own.maskedColumns ?? {}, col.key)) bad(i, 'source', `you cannot read column ${col.key}`);
      continue;
    }
    const link = (
      await sql<{ table_id: string; key: string }>`
        select table_id, key from public.data_columns
         where workspace_id = ${ws}::uuid and id = ${v.source.linkColumnId}::uuid and type = 'link' and link_table_id = ${tableId}::uuid and deleted_at is null`.execute(tx)
    ).rows[0];
    if (!link) bad(i, 'source', 'linkColumnId must be a live link column of another table that points at this table');
    const other = await deps.catalog.load(tx, link.table_id, { workspaceId: ws });
    const access = await accessOf(link.table_id);
    if (!access.actions.includes('view')) bad(i, 'source', 'you cannot view the related table');
    if (!isVisible(access.columns, link.key)) bad(i, 'source', 'you cannot read the link column');
    const live = (id: string) => [...other.columnsByKey.values()].find((c) => c.id === id && c.deletedAt === null && !c.isSystem);
    if (v.source.groupBy !== undefined) {
      const g = isUuid(v.source.groupBy) ? live(v.source.groupBy) : undefined;
      if (!g) bad(i, 'source', 'groupBy must be a live column of the related table');
      if (!GROUPABLE_TYPES.has(g.type)) bad(i, 'source', `a ${g.type} column cannot group`);
      if (!isVisible(access.columns, g.key)) bad(i, 'source', 'you cannot read the grouping column');
    }
    for (const id of v.columns ?? []) {
      const c = live(id);
      if (!c) bad(i, 'columns', `column ${id} is not a live column of the related table`);
      if (!isVisible(access.columns, c.key)) bad(i, 'columns', `you cannot read column ${c.key}`);
    }
    if (v.filters) {
      // a filter on a column the saver cannot read (hidden or masked) would teach them its values: refused like any other column
      for (const { clause } of flattenClauses(v.filters)) {
        const c = other.columnsByKey.get(clause.column);
        if (c && (c.isSystem || c.deletedAt !== null)) bad(i, 'filters', `${c.key} is not a column of the related table that a view can filter on`);
        if (c && Object.hasOwn(access.maskedColumns ?? {}, c.key)) bad(i, 'filters', `you cannot read column ${c.key}`);
      }
      try {
        validateClauses(other, v.filters, access.columns);
      } catch (e) {
        bad(i, 'filters', e instanceof Error ? e.message : 'invalid filter');
      }
    }
  }
}
