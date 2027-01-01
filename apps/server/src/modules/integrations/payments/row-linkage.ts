import { isUuid } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import { AccessService } from '../../access/access.service';
import { TableCatalog } from '../../tables/table-catalog';
import type { NativeCallContext } from '../native-operation.port';
import { tableRef } from '../../tables/ddl/physical';

/**
 * The row a payment request is linked to (`ctx.rowRef`), checked inside the prepare transaction of the operation (no second
 * connection: `effectiveAccessIn`). The actor needs `edit` on the table AND on that row's scope, the row must exist and not be
 * archived (an unreachable row is `not_found`: existence is not revealed), and the table needs a payment binding for the connector.
 */
export async function assertRowLinkage(tx: Transaction<DB>, ctx: NativeCallContext, access: AccessService, catalog: TableCatalog): Promise<void> {
  const ref = ctx.rowRef;
  if (!ref) return;
  const resolved = await access.effectiveAccessIn(tx, ctx.tenant.actor, ref.tableId);
  if (!resolved.actions.includes('edit')) throw new PlatformError('forbidden', 'You cannot edit this table');
  const b = await tx
    .selectFrom('payment_bindings')
    .select('table_id')
    .where('workspace_id', '=', ctx.tenant.workspaceId)
    .where('connector_id', '=', ctx.connector.id)
    .where('table_id', '=', ref.tableId)
    .executeTakeFirst();
  if (!b) throw new PlatformError('invalid_config', 'This table has no payment binding for this connector');
  if (!isUuid(ref.rowId)) throw new PlatformError('not_found', 'Not found');
  const meta = await catalog.load(tx, ref.tableId, { workspaceId: ctx.tenant.workspaceId });
  const { rel, guard } = tableRef(meta);
  const live = await sql<{ present: number }>`select 1 as present from ${rel} where ${guard} and id = ${ref.rowId}::uuid and archived_at is null`.execute(tx);
  if (live.rows.length === 0 || !(await access.rowMatches(tx, resolved, meta, ref.rowId, 'edit'))) throw new PlatformError('not_found', 'Not found');
}
