import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { isUuid, type QueueMessage } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { QueueConsumer, type JobContext, type QueueHandler } from '../../jobs/consumer.decorator';
import { isReconcile, type PerformContext, type PreparedBase, type Reconcile } from '../../jobs/three-phase';
import type { FinishRetry } from '../../jobs/finish-retry';
import { ConfigPlanService, PLAN_JOB_KIND, type PlanOutcome, type PlanRow } from './config-plan.service';

interface Prepared extends PreparedBase {
  workspaceId: string;
  row: PlanRow;
}

/**
 * `wb_maintenance` handler for `config.plan`: makes the plan of a `running` row (one message per workspace at a time). The queue is the existing maintenance
 * queue: a queue of its own would change the frozen queue names, the dead-letter map and the platform queue DTOs.
 *
 * Three phases, so that no transaction is open while the plan computes (a transaction idle for 10 s is killed, and a full package takes longer): `prepare`
 * reads the row, `perform` computes it (its own read-only snapshot, nothing else open), `finish` writes the result in a short transaction. The plan is a
 * read of the workspace, so a repeat of `perform` is harmless; `finish` only lands on a plan still `running`, and a change to the workspace after the
 * snapshot is caught when the plan is applied (its `targetHash` is compared with the workspace then: `plan_stale`).
 */
@Injectable()
@QueueConsumer('wb_maintenance', { kinds: [PLAN_JOB_KIND], perWorkspaceConcurrency: 1 })
export class ConfigPlanConsumer implements QueueHandler<Prepared, PlanOutcome> {
  constructor(private readonly plans: ConfigPlanService) {}

  async prepare(tx: Transaction<DB>, msg: QueueMessage, _ctx: JobContext): Promise<Prepared | null> {
    const planId = planIdOf(msg);
    if (!planId) return null;
    const row = await this.plans.begin(tx, msg.workspaceId, planId);
    if (!row) return null;
    return { requestHash: createHash('sha256').update(`${msg.workspaceId}:${planId}`).digest('hex'), idempotent: true, workspaceId: msg.workspaceId, row };
  }

  perform(prepared: Prepared, _ctx: PerformContext): Promise<PlanOutcome> {
    return this.plans.make(prepared.workspaceId, prepared.row);
  }

  async finish(tx: Transaction<DB>, result: PlanOutcome | Reconcile, msg: QueueMessage, _ctx: JobContext): Promise<{ ok: true } | FinishRetry> {
    // perform was skipped (the reaper found the attempt stuck): a recorded retry, the next delivery prepares again
    if (isReconcile(result)) return { retryInSeconds: 1 };
    const planId = planIdOf(msg);
    if (planId) await this.plans.finish(tx, msg.workspaceId, planId, result);
    return { ok: true };
  }

  async onDead(msg: QueueMessage, _error: string, ctx: JobContext): Promise<void> {
    const planId = planIdOf(msg);
    if (!planId) return;
    await this.plans.failInJob(ctx.tx, msg.workspaceId, planId);
  }
}

function planIdOf(msg: QueueMessage): string | null {
  const planId = (msg.payload as { planId?: unknown } | null)?.planId;
  return msg.kind === PLAN_JOB_KIND && typeof planId === 'string' && isUuid(planId) ? planId : null;
}
