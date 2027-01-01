import { Inject, Injectable } from '@nestjs/common';
import { isUuid, type RowDTO, type TableMeta } from '@wb/types';
import { sql } from 'kysely';
import { tableRef } from '../tables/ddl/physical';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { notFound } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { TableCatalog } from '../tables/table-catalog';
import { toRowDTO } from './row-mapper';
import { lockedForRows, masksForRows } from './row-masks';
import { lockedAccess, lockHiddenForRows } from './row-lock-hidden';
import { hydrateLinkTitles, rowSatisfiesPredicate } from './row-queries';

/**
 * 02-interfaces.md §3 RowsModule: `RowsService.get(ctx, table, rowId): Promise<RowDTO>` — as the acting user, hidden
 * columns absent, `not_found` when unreadable. Consumed by `RowDetailService` (Task 13, `row-detail.service.ts`) and
 * L's `row` bindings (Wave 2). Opens its own short transaction (the port takes `ctx`, not a caller's `tx` — same
 * shape as `RowAccessPort.effectiveAccess`, see the Task 11 report's open question on connection pressure).
 */
@Injectable()
export class RowsService {
  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    @Inject(ROW_ACCESS) private readonly rowAccess: RowAccessPort,
  ) {}

  async get(ctx: TenantContext, table: TableMeta, rowId: string, opts: { masks?: boolean } = {}): Promise<RowDTO> {
    if (!isUuid(rowId)) throw notFound();
    // withMeta: re-reads the meta in the read transaction; a stale schema version retries once, then 409 schema_changed
    return this.catalog.withMeta((fn) => this.db.withTenant(ctx, fn), [table.table.id], async (tx, metas) => {
      table = metas.get(table.table.id)!;
      const access = await this.rowAccess.effectiveAccess(ctx, table.table.id);
      if (!access.actions.includes('view')) throw notFound();
      const { rel, guard } = tableRef(table);
      const rec = (await sql<Record<string, unknown>>`select * from ${rel} where ${guard} and id = ${rowId}::uuid`.execute(tx)).rows[0];
      if (!rec) throw notFound();
      const visible = await rowSatisfiesPredicate(tx, table, access.rowPredicate.view ?? null, rowId);
      if (!visible) throw notFound();
      const linkTitles = await hydrateLinkTitles(tx, this.catalog, table, rec, (tableId) =>
        this.rowAccess.effectiveAccess({ ...ctx, workspaceId: table.table.workspaceId }, tableId), ctx.actor,
      );
      // a masking path (row detail) opts in; every other caller (function bindings, rules) keeps a masked column absent
      const masks = opts.masks ? (await masksForRows(tx, table, access, [rec])).get(rowId) : undefined;
      // default-on: a `hidden` state lock hides the column while the row is in that state (spec D1); engine actors and managers keep it
      const dropped = await lockHiddenForRows(tx, table, access, ctx.actor, [rec]);
      // the same path shows which columns this row's state locks, so the record page opens no editor a save would refuse (a dropped column stays in the list: the client draws its empty cell read-only)
      const locked = opts.masks ? (await lockedForRows(tx, table, access, [rec])).get(rowId) : undefined;
      return toRowDTO(table, rec, lockedAccess(access, dropped.get(rowId)), linkTitles, masks, locked);
    }, { workspaceId: ctx.workspaceId });
  }
}
