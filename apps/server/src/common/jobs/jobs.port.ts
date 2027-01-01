import type { QueueMessage } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

// A-owned producer seam (kept after the merge with Track N; the other Wave-1 seams were replaced by N's classes, see
// the v3 interface resolutions (internal), Track A notes). `JOBS_PORT` has N's
// `JobsService.enqueue` signature but is NOT `useExisting: JobsService`: A's maintenance kinds (`build_index`,
// `change_type_backfill`, `purge_*`) need a `public.jobs` ledger row (three-phase idempotency, `attempts`, `dead_reason`,
// the pending-sibling check of `IndexBuilder.finish`) that `JobsService.enqueue` does not create; it only records the
// outbox message id on a row that exists. `LedgeredJobs` (ledgered-jobs.ts) inserts that row and then calls
// `JobsService.enqueue`; table events (`row.*`, `rows.upserted` on `wb_events`) carry no ledger row and go straight
// through `JobsService.enqueue`. Tests reach the seam with `app.get(JOBS_PORT)`.

export const JOBS_PORT = Symbol('JOBS_PORT');

/**
 * `enqueue(tx, msg, opts?): Promise<string>` of N's `JobsService` (02 §3 Jobs contract): transactional (a message
 * enqueued inside `tx` is only visible once `tx` commits) and workspace-member checked.
 */
export interface JobsPort {
  enqueue(tx: Transaction<DB>, msg: QueueMessage, opts?: { delaySeconds?: number }): Promise<string>;
}
