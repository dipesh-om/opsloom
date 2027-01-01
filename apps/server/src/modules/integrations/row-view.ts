import { Injectable } from '@nestjs/common';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { AccessService } from '../access/access.service';
import { TableCatalog } from '../tables/table-catalog';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether the caller may see one row: the table's `view` action is granted and the row is inside the actor's `view`
 * scope (`rowPredicate.view`). Anything else (no grant, row outside the scope, missing row, unknown table, malformed
 * id) is `false`: the executor answers `404 not_found` for all of them, so existence is never leaked.
 */
@Injectable()
export class RowView {
  constructor(
    private readonly db: DbService,
    private readonly access: AccessService,
    private readonly catalog: TableCatalog,
  ) {}

  async canView(ctx: TenantContext, tableId: string, rowId: string): Promise<boolean> {
    if (!UUID_RE.test(tableId) || !UUID_RE.test(rowId)) return false;
    try {
      const access = await this.access.effectiveAccess(ctx, tableId);
      if (!access.actions.includes('view')) return false;
      return await this.db.withTenant(ctx, async (tx) => {
        const table = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
        return this.access.rowMatches(tx, access, table, rowId, 'view');
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'not_found') return false;
      throw err;
    }
  }
}
