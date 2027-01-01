import { Injectable, type OnModuleInit } from '@nestjs/common';
import { isUuid } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../../db/schema.generated';
import { registerEngineHandler } from '../../jobs/engine-job-runner';
import type { JobRow } from '../../jobs/engine-jobs.service';
import { nextInvokerRun } from '../../../../common/schedule/schedule-next';
import { permanent } from './support';
import { isObject } from '../../../../common/is-object';

// S1 (supabase-reduction spec §7.4/§7.5): `invoker.reschedule`, payload `{invokerId, after?}`, enqueued by
// `private.enqueue_due_invokers()` right after it fires a due schedule invoker and clears its `next_run_at`. It computes the next
// occurrence in TypeScript (cron-parser, IST) and stores it. An overdue invoker has fired ONCE (the scan coalesces), so the next
// occurrence is taken after max(now, `after`): it never backfills the missed slots. Idempotent: it only fills a null
// `next_run_at` (a redelivery, or a user who re-saved the schedule in between, keeps the newer value). A deleted, disabled,
// non-schedule or unparseable invoker is a no-op.
@Injectable()
export class InvokerRescheduleHandler implements OnModuleInit {
  onModuleInit(): void {
    registerEngineHandler('invoker.reschedule', { handle: (tx, job) => this.#reschedule(tx, job) });
  }

  /** Overridable in tests. */
  now(): Date {
    return new Date();
  }

  async #reschedule(tx: Transaction<DB>, job: JobRow): Promise<Record<string, unknown>> {
    const ws = job.workspaceId;
    const p = job.payload as { invokerId?: unknown; after?: unknown };
    if (typeof p.invokerId !== 'string' || !isUuid(p.invokerId)) throw permanent('The invoker.reschedule job names no invoker.');
    const row = await tx.selectFrom('invokers').select(['kind', 'enabled', 'config', 'next_run_at']).where('workspace_id', '=', ws).where('id', '=', p.invokerId).executeTakeFirst();
    if (!row) return { skipped: 'not_found' };
    if (row.kind !== 'schedule' || !row.enabled) return { skipped: 'not_scheduled' };
    if (row.next_run_at !== null) return { skipped: 'already_scheduled' };
    const cron = isObject(row.config) && typeof row.config.cron === 'string' ? row.config.cron : '';
    const after = typeof p.after === 'string' && !Number.isNaN(Date.parse(p.after)) ? new Date(p.after) : null;
    const now = this.now();
    const next = nextInvokerRun(cron, after !== null && after > now ? after : now);
    if (next === null) return { skipped: 'invalid_cron' };
    await sql`
      update public.invokers set next_run_at = ${next.toISOString()}::timestamptz
       where workspace_id = ${ws}::uuid and id = ${p.invokerId}::uuid and next_run_at is null
         and enabled and kind = 'schedule' and config->>'cron' = ${cron}`.execute(tx);
    return { nextRunAt: next.toISOString() };
  }
}
