import type { AccessLevel, ColumnDTO, ResolvedAccess, TableMeta } from '@wb/types';
import type { Expression, SqlBool } from 'kysely';
import { predicateSql } from '../../../common/access/predicate';
import { isVisible } from '../../../common/access/column-levels';
import { PlatformError } from '../../../common/errors';

export { isHidden, isVisible, levelOf } from '../../../common/access/column-levels';

// (Task 8) The reader's effective access applied to a read: the row scope, the action check and the visible columns.
// The predicate is embedded only through `predicateSql` (02 §3, decision C14); it references the generated table
// aliased `r` ("r"."c_<uuid>", "r"."id", ...), so it plugs into every statement that aliases the table that way.

/** The row predicate of `action`, or `null` when the reader sees every row. */
export function scopeWhere(access: ResolvedAccess, action: 'view' | 'export'): Expression<SqlBool> | null {
  const pred = access.rowPredicate[action];
  return pred ? predicateSql(pred) : null;
}

/**
 * `404 not_found` unless the reader holds `view` on the table: a table the caller cannot view does not exist for them
 * (no existence leak; the same answer as search, views and row-level reads, decided 2026-09-29).
 */
export function assertViewable(access: ResolvedAccess): void {
  if (!access.actions.includes('view')) throw new PlatformError('not_found', 'Not found');
}

/** `403 missing_permission {permission: 't:<action>'}` unless the reader holds the table action (`export` here; `view` is `assertViewable`). */
export function assertReadable(access: ResolvedAccess, action: 'view' | 'export'): void {
  if (!access.actions.includes(action)) throw new PlatformError('missing_permission', `Missing permission t:${action}`, { permission: `t:${action}` });
}

/**
 * The live, non-system columns the reader may see, in table order. A key missing from the access map counts as hidden
 * (fail closed, like the clause validation).
 */
export function visibleColumns(meta: TableMeta, access: Pick<ResolvedAccess, 'columns'>): (ColumnDTO & { physicalName: string })[] {
  return [...meta.columnsByKey.values()].filter(
    (c) => !c.isSystem && !c.deletedAt && isVisible(access.columns, c.key),
  );
}
