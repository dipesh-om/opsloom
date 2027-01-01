import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

/**
 * The DDL advisory-lock key of one report: the key the build, the swap and the delete take through `DbService.withDdl`.
 *
 * GLOBAL LOCK ORDER of the cross-kind `…InTx` helpers (reports and access), outermost first. A transaction that takes several of these takes
 * them in this order, so two such transactions never wait on each other in a cycle:
 *
 *   data_tables → modules → workflow_versions → workflows → transitions → reports (advisory `report:<id>`, then the `reports` row)
 *
 * Reports come last: the table purge (`tables.service` `#breakDependentReports`) holds `data_tables` and then the `reports` rows, and the
 * publish holds the version row and then the `workflows` row. Within one kind, objects are taken in key (id) order.
 */
export const reportLockKey = (reportId: string): string => `report:${reportId.toLowerCase()}`;

/** Takes the report's advisory lock (re-entrant for a caller whose `withDdl` was keyed by it); always BEFORE the `reports` row. */
export async function lockReport(tx: Transaction<DB>, reportId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${reportLockKey(reportId)}::text, 0))`.execute(tx);
}
