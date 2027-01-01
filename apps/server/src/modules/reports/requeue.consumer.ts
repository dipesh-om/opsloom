import { Inject, Injectable } from '@nestjs/common';
import { isUuid, type QueueMessage } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import type { DB } from '../../db/schema.generated';
import { QueueConsumer, type JobContext, type QueueHandler } from '../jobs/consumer.decorator';
import type { FinishRetry } from '../jobs/finish-retry';
import type { PreparedBase } from '../jobs/three-phase';
import { withRole } from '../tables/ddl/ddl-executor';
import { systemContext } from '../../common/request-context';
import { writeAuditEntry } from '../workspace/audit.service';
import { requeueOverriddenPage, resumeAfterDeadPage } from './report-rebuild';

const HELD_RETRY_SECONDS = 900;

interface Page {
  token: string;
  after: string | null;
  offset: number;
  by: string | null;
}

function pageOf(msg: QueueMessage): Page {
  const p = msg.payload as Partial<Page> | null;
  if (!p || !isUuid(p.token ?? '') || !(p.after === null || isUuid(p.after ?? '')) || !Number.isInteger(p.offset) || (p.offset as number) < 0 || !(p.by === null || isUuid(p.by ?? ''))) {
    throw new PlatformError('internal', `${msg.kind}: malformed payload`);
  }
  return { token: (p.token as string).toLowerCase(), after: p.after === null ? null : (p.after as string).toLowerCase(), offset: p.offset as number, by: p.by === null ? null : (p.by as string).toLowerCase() };
}

interface Prepared extends PreparedBase {
  input: Page;
}

/**
 * `requeue_blanked_reports` on `wb_maintenance`: after a workspace k_min floor change, queue a `build` for every live report with an
 * override, a page of `REBUILD_PAGE` per message (keyset on the report id; a full page enqueues the next), so the PATCH that changed the
 * floor stays constant-cost (design note docs/architecture/design/ce-l4-kmin.md §11.3). It does its work in `finish` (a transaction); `perform` has none.
 */
@Injectable()
@QueueConsumer('wb_maintenance', { kinds: ['requeue_blanked_reports'], perWorkspaceConcurrency: 1 })
export class ReportRequeueConsumer implements QueueHandler<Prepared, { done: true }> {
  constructor(@Inject(JOBS_PORT) private readonly jobs: JobsPort) {}

  async prepare(_tx: Transaction<DB>, msg: QueueMessage, _ctx: JobContext): Promise<Prepared | null> {
    const input = pageOf(msg);
    return { requestHash: `${input.token}:${input.after ?? ''}`, idempotent: true, input };
  }

  async perform(): Promise<{ done: true }> {
    return { done: true };
  }

  async finish(tx: Transaction<DB>, _result: unknown, msg: QueueMessage, _ctx: JobContext): Promise<{ ok: true } | FinishRetry> {
    // a suspended or deleting workspace holds its work: try again later rather than queue builds into it (a purge takes the job with it)
    const live = (await sql<{ status: string }>`select status from public.workspaces where id = ${msg.workspaceId}::uuid`.execute(tx)).rows[0];
    if (live?.status !== 'active') return { retryInSeconds: HELD_RETRY_SECONDS };
    await withRole(tx, 'wb_app', () => requeueOverriddenPage(tx, this.jobs, msg.workspaceId, pageOf(msg)));
    return { ok: true };
  }

  /** Dead (retries exhausted): the chain goes on with the next page and the gap is audited with counts only (the dead page's reports stay `rebuildRequired`). */
  async onDead(msg: QueueMessage, _error: string, ctx: JobContext): Promise<void> {
    let page: Page;
    try {
      page = pageOf(msg);
    } catch {
      return; // malformed: there is no chain to hand on
    }
    const tx = ctx.tx;
    const { skipped, resumed } = await withRole(tx, 'wb_app', () => resumeAfterDeadPage(tx, this.jobs, msg.workspaceId, page));
    await writeAuditEntry(tx as never, systemContext(msg.workspaceId, ctx.requestId), {
      action: 'report.k_min_rebuild_page_dead',
      targetType: 'workspace',
      targetId: msg.workspaceId,
      data: { run: page.token, offset: page.offset, reports: skipped, resumed }, // not "token": the audit writer drops secret-looking keys
    });
  }
}
