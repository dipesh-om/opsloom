import { Injectable } from '@nestjs/common';
import { type EffectiveAccess, isUuid, type ResolvedAccess, type RowDTO, type TableAction, type TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { isVisible } from '../../common/access/column-levels';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { AccessService } from '../access/access.service';
import { toRowDTO } from '../rows/row-mapper';
import { lockedAccessFor } from '../rows/row-lock-hidden';
import { TableCatalog } from '../tables/table-catalog';
import { tableRef } from '../tables/ddl/physical';

export interface RowContextResult {
  table: TableMeta;
  access: ResolvedAccess;
  row: RowDTO;
}

/**
 * Track P Task 2: the guard every collaboration entry point opens with. Loads the table, runs K's `assertRow` for
 * the action (`not_found` when the row is missing or outside `view`, `forbidden`, `row_scope`), then reads the row
 * with the columns hidden from the caller left out (`toRowDTO` drops them), so labels and activity never see them.
 */
@Injectable()
export class RowContext {
  constructor(
    private readonly access: AccessService,
    private readonly catalog: TableCatalog,
  ) {}

  async load(tx: Transaction<DB>, ctx: TenantContext, tableId: string, rowId: string, action: TableAction): Promise<RowContextResult> {
    if (!isUuid(rowId)) throw new PlatformError('not_found', 'Not found');
    const table = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
    const plain = await this.access.assertRow(tx, ctx, table, rowId, action);
    const { rel, guard } = tableRef(table);
    const rec = (await sql<Record<string, unknown>>`select * from ${rel} where ${guard} and id = ${rowId}::uuid`.execute(tx)).rows[0];
    if (!rec) throw new PlatformError('not_found', 'Not found');
    // a `hidden` state lock hides the column on the row's own state from a member (the row read's rule): the activity feed, labels and
    // comments built from this access then leave it out too, whatever it was in the states the history passed through
    const access = await lockedAccessFor(tx, table, rec, plain, ctx.actor);
    return { table, access, row: toRowDTO(table, rec, access) };
  }
}

/**
 * `"<displayId> · <title>"`, or just `"<displayId>"` when the table has no title column, the title column is hidden
 * for `access`, or its value is empty.
 */
export function rowLabel(table: TableMeta, row: RowDTO, access: EffectiveAccess): string {
  const titleId = table.table.titleColumnId;
  const col = titleId ? [...table.columnsByKey.values()].find((c) => c.id === titleId) : undefined;
  if (!col || !isVisible(access.columns, col.key)) return row.displayId;
  const v = row.values[col.key];
  const title = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
  return title === '' ? row.displayId : `${row.displayId} · ${title}`;
}
