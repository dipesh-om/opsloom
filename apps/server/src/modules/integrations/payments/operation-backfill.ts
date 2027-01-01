import type { PaymentProvider } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { Actor, TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { writeAuditEntry } from '../../workspace/audit.service';
import type { IntegrationsRepo } from '../integrations.repo';
import { SEEDED_OPERATIONS } from './seeded-operations';

// CE-L5c: a payment connector installed before an operation existed has no row for it (rows are seeded at install, and the executor
// resolves an operation through its row). This adds the missing seeded rows, never touching or removing one that is there.
// Called by the reconcile job for its connector (the tick wakes a Razorpay connector that lacks `fetch_payment_refunds`).

const SYSTEM_ACTOR: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };

/**
 * Adds the seeded operation rows a connector lacks; returns the keys it added. Two jobs for one connector (a tick job and a wake-up) may
 * run it at once: a transaction-scoped advisory lock per connector makes the second wait and then find the rows there (instead of hitting
 * the unique key and aborting its whole prepare). Each addition is audited (system actor), as any change to a connector's operations is.
 */
export async function ensureSeededOperations(repo: IntegrationsRepo, tx: Transaction<DB>, ws: string, connectorId: string, provider: PaymentProvider): Promise<string[]> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`payments.seed_operations:${connectorId}`}, 0))`.execute(tx);
  const have = new Set((await tx.selectFrom('connector_operations').select('key').where('workspace_id', '=', ws).where('connector_id', '=', connectorId).execute()).map((o) => o.key));
  const added: string[] = [];
  for (const v of SEEDED_OPERATIONS[provider]) {
    if (have.has(v.key)) continue;
    await repo.insertOperation(tx, ws, connectorId, v);
    added.push(v.key);
  }
  if (added.length > 0) {
    const ctx: TenantContext = { workspaceId: ws, requestId: `seed_operations:${connectorId}`, actor: SYSTEM_ACTOR };
    await writeAuditEntry(tx, ctx, { action: 'payment_connector.operations_seeded', targetType: 'connector', targetId: connectorId, data: { added } });
  }
  return added;
}
