import type { AuditEntryInput } from '@wb/types';
import type { Transaction } from 'kysely';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { writeAuditEntry } from '../workspace/audit.service';
import { withRole } from './ddl/ddl-executor';

/**
 * (Interface decision A-9, switched on K's rebase per 03-interface-resolutions.md "Track K notes") Appends one
 * `audit_log` entry for a schema/metadata change in the caller's transaction, so the entry commits or rolls back
 * with the change. Backs onto K's `writeAuditEntry` (the same insert `AuditService.write` uses, scrub included)
 * rather than duplicating the SQL; `AuditService` itself is not injected here (see that function's doc comment for
 * why). Runs as `wb_app` (audit_log is append-only for it, under the tenant wall); works inside `withDdl`.
 */
export async function writeDdlAudit(tx: Transaction<DB>, ctx: TenantContext, entry: AuditEntryInput): Promise<void> {
  await withRole(tx, 'wb_app', () => writeAuditEntry(tx, ctx, entry));
}
