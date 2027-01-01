import { Inject, Injectable } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { beforeCommit } from '../../db/pre-commit';
import { linkStep, traceIdOf } from '../../db/trace-links';
import type { DB } from '../../db/schema.generated';
import { withRole } from '../../modules/tables/ddl/ddl-executor';
import { JOBS_CONFIG, type JobsConfig } from '../../modules/jobs/jobs.config';
import { JobsService } from '../../modules/jobs/jobs.service';
import { routeKind } from '../../modules/jobs/queues';
import type { JobsPort } from './jobs.port';

/** Transactions that already carry the role switch below. */
const ROLE_SWITCHED = new WeakSet<object>();

/**
 * N's `JobsService.enqueue` registers the `queue_ready` flag insert as a `last` pre-commit hook, which runs as the
 * transaction's role at commit time. In a `withDdl` transaction that is `wb_ddl`, which has no grant on `queue_ready`
 * (`permission denied`), so A registers an earlier `last` hook that switches the rest of the transaction to `wb_app`
 * (transaction-local: the session's `wb_ddl` role is back after COMMIT). Registered once, before the first enqueue.
 */
async function ensureFlagInsertRole(tx: Transaction<DB>): Promise<void> {
  if (ROLE_SWITCHED.has(tx)) return;
  const { cu } = (await sql<{ cu: string }>`select current_user::text cu`.execute(tx)).rows[0];
  if (cu === 'wb_app') return;
  ROLE_SWITCHED.add(tx);
  beforeCommit(tx, async () => void (await sql`select set_config('role', 'wb_app', true)`.execute(tx)), { last: true });
}

/**
 * `JOBS_PORT` over N's `JobsService`. A message for `wb_maintenance` (A's DDL/purge kinds) gets its `public.jobs`
 * ledger row first (`status = 'pending'`, unique per `(workspace_id, idempotency_key)`, as `private.wb_enqueue_once`
 * does: a repeat key returns the existing job and enqueues nothing), then `JobsService.enqueue` sends the outbox message and
 * records its `msg_id` on that row, all in the caller's transaction. Every other kind is sent as is. Runs as `wb_app`
 * (the tenant wall applies to the ledger insert and the outbox insert) even inside a `withDdl` (`wb_ddl`) transaction.
 */
@Injectable()
export class LedgeredJobs implements JobsPort {
  constructor(
    private readonly jobs: JobsService,
    @Inject(JOBS_CONFIG) private readonly config: JobsConfig,
  ) {}

  async enqueue(tx: Transaction<DB>, msg: QueueMessage, opts?: { delaySeconds?: number }): Promise<string> {
    const queue = routeKind(this.config.routes, msg.kind);
    await ensureFlagInsertRole(tx);
    return withRole(tx, 'wb_app', async () => {
      if (queue === 'wb_maintenance') {
        const inserted = (
          await sql<{ id: string }>`
            insert into public.jobs (workspace_id, id, kind, queue, status, idempotency_key, depth, root_run_id, payload, trace_id)
            values (${msg.workspaceId}::uuid, ${msg.jobId}::uuid, ${msg.kind}, ${queue}, 'pending', ${msg.idempotencyKey},
                    ${msg.depth}, ${msg.rootRunId}::uuid, ${JSON.stringify(msg.payload ?? {})}::jsonb, ${traceIdOf(tx)}::uuid)
            on conflict (workspace_id, idempotency_key) do nothing
            returning id`.execute(tx)
        ).rows[0];
        if (inserted) await linkStep(tx, msg.workspaceId, { kind: 'job', id: inserted.id }, 'job');
        if (!inserted) {
          const existing = (
            await sql<{ id: string; msg_id: string | null }>`
              select id, msg_id::text from public.jobs where workspace_id = ${msg.workspaceId}::uuid and idempotency_key = ${msg.idempotencyKey}`.execute(tx)
          ).rows[0];
          return existing?.msg_id ?? existing?.id ?? msg.jobId;
        }
      }
      return this.jobs.enqueue(tx, msg, opts);
    });
  }
}
