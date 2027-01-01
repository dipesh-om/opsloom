import { REPORT_JOB_KINDS, type QueueName } from '@wb/types';

export type { QueueName };

// Queue routing (02 §7, track N Global Constraints). `notification_digest` is not a routed kind (removed, C11/P-5).
const ROUTES: Record<Exclude<QueueName, 'wb_dlq' | 'inflow_dlq'>, readonly string[]> = {
  wb_jobs: ['invoke', 'webhook', 'notify', 'create_row', 'update_row', 'connector', 'fire_transition', 'timer', 'payments.reconcile', 'invoker.reschedule'],
  wb_events: [
    'row.created', 'row.updated', 'row.archived', 'row.restored',
    'inflow.run.started', 'inflow.run.succeeded', 'inflow.run.partial', 'inflow.run.failed',
    'rows.upserted', // Rev 7 H8
    'ledger.posted', // PAY-GAP-1
  ],
  inflow_jobs: ['inflow.page', 'inflow.csv_chunk', 'inflow.finish', 'inflow.reaped'],
  wb_platform: ['platform.grant_expired', 'platform.purge_workspace', 'db_roles.check', 'secrets.rewrap', 'channel.deliver'], // Track X (Tasks 7, 8, 17); secrets.rewrap: PQ FF2; channel.deliver: CE-I1 (the engine consumer owns every wb_jobs kind)
  wb_maintenance: ['purge_column', 'purge_table', 'purge_rows', 'build_index', 'change_type_backfill', 'calc_backfill', 'calc_recompute', 'rules_compare', 'config.plan', 'config.verify', 'ledger.balances.verify', 'audit_export', 'sensitive.backfill', ...REPORT_JOB_KINDS],
};

/** The queue each `QueueMessage.kind` is sent to. Frozen: owner tracks add kinds by changing 02 §7 first. */
export const QUEUE_OF_KIND: Readonly<Record<string, QueueName>> = Object.freeze(
  Object.fromEntries(Object.entries(ROUTES).flatMap(([queue, kinds]) => kinds.map((k) => [k, queue as QueueName]))),
);

/** Dead-letter queue of each queue: `inflow_jobs` → `inflow_dlq`, every other queue → `wb_dlq`. */
export const DLQ_OF: Readonly<Record<QueueName, QueueName>> = Object.freeze({
  wb_jobs: 'wb_dlq',
  wb_events: 'wb_dlq',
  inflow_jobs: 'inflow_dlq',
  wb_maintenance: 'wb_dlq',
  wb_platform: 'wb_dlq',
  wb_dlq: 'wb_dlq',
  inflow_dlq: 'wb_dlq',
});

/** Looks `kind` up in `routes` (own keys only, so `toString`/`__proto__` are not kinds); throws `unknown_kind: <kind>`. */
export function routeKind<Q extends string>(routes: Readonly<Record<string, Q>>, kind: string): Q {
  if (!Object.hasOwn(routes, kind)) throw new Error(`unknown_kind: ${kind}`);
  return routes[kind];
}

/** The queue for `kind` (02 §7 routing); throws `Error('unknown_kind: <kind>')`. */
export function queueForKind(kind: string): QueueName {
  return routeKind(QUEUE_OF_KIND, kind);
}
