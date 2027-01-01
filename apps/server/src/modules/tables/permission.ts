import type { PermissionKey } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { withRole } from './ddl/ddl-executor';

/** Whether the transaction's user holds `perm` in `ws` (`private.has_permission`, run as `wb_app`). */
export async function hasPermission(tx: Transaction<DB>, ws: string, perm: PermissionKey): Promise<boolean> {
  return withRole(tx, 'wb_app', async () =>
    (await sql<{ ok: boolean }>`select private.has_permission(${ws}::uuid, ${perm}) ok`.execute(tx)).rows[0]?.ok === true,
  );
}

/**
 * Throws `403 missing_permission` (details `{permission}`) unless the transaction's user holds `perm` in `ws`
 * (`private.has_permission`: owner/admin hold every permission, others the union of their roles'). Callable from any
 * service transaction, including `withDdl` (the check runs as `wb_app`, the role allowed to execute the helper).
 */
export async function assertPermission(tx: Transaction<DB>, ws: string, perm: PermissionKey): Promise<void> {
  if (!(await hasPermission(tx, ws, perm))) throw new PlatformError('missing_permission', `Missing permission ${perm}`, { permission: perm });
}
