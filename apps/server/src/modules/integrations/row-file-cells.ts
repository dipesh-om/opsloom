import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { isVisible } from '../../common/access/column-levels';
import type { Actor } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { AccessService } from '../access/access.service';
import { lockHiddenForRows } from '../rows/row-lock-hidden';
import { TableCatalog } from '../tables/table-catalog';
import { tableRef } from '../tables/ddl/physical';

/** What `authorizeRowFile` needs from the row: the stored value of a file cell, only when the caller may read it. */
export interface RowFileReader {
  /** The stored cell of file column `columnId` of the row, or `null` when the caller may not read it (no view, row outside scope, column hidden or not a file column, row missing). */
  heldCell(tx: Transaction<DB>, actor: Actor, workspaceId: string, rowRef: { tableId: string; rowId: string }, columnId: string): Promise<{ value: unknown } | null>;
}

/**
 * The same read the download route makes (`GET .../files/download-url`): table `view`, the row inside the view scope, the column
 * not hidden, and the STORED cell (never anything the caller sent). Runs in the caller's transaction.
 */
@Injectable()
export class RowFileCells implements RowFileReader {
  constructor(
    private readonly access: AccessService,
    private readonly catalog: TableCatalog,
  ) {}

  async heldCell(tx: Transaction<DB>, actor: Actor, workspaceId: string, rowRef: { tableId: string; rowId: string }, columnId: string): Promise<{ value: unknown } | null> {
    const access = await this.access.effectiveAccessIn(tx, actor, rowRef.tableId);
    if (!access.actions.includes('view')) return null;
    const meta = await this.catalog.load(tx, rowRef.tableId, { workspaceId });
    const col = [...meta.columnsByKey.values()].find((c) => c.id === columnId && !c.isSystem && c.deletedAt === null && (c.type === 'file' || c.type === 'photo_checklist'));
    if (!col || !isVisible(access.columns, col.key)) return null;
    if (!(await this.access.rowMatches(tx, access, meta, rowRef.rowId, 'view'))) return null;
    const { rel, guard } = tableRef(meta);
    // the row's status is read with the cell: a `hidden` state lock hides the column while the row is in that state (spec D1)
    const rec = (await sql<Record<string, unknown>>`select * from ${rel} where ${guard} and id = ${rowRef.rowId}::uuid and archived_at is null`.execute(tx)).rows[0];
    if (!rec) return null;
    if ((await lockHiddenForRows(tx, meta, access, actor, [rec])).get(String(rec.id))?.has(col.key)) return null;
    return { value: rec[col.physicalName] };
  }
}
