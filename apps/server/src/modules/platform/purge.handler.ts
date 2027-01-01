import { Inject, Injectable, Logger } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { STORAGE_BUCKETS, StorageService } from '../../common/storage/storage.service';
import { DbService } from '../../db/db.service';
import { DdlPool } from '../../db/ddl-pool';
import type { DB } from '../../db/schema.generated';
import { QueueConsumer, type JobContext, type QueueHandler } from '../jobs/consumer.decorator';
import type { PerformContext, PreparedBase, Reconcile } from '../jobs/three-phase';
import { dropRoleSql } from './db-roles.logic';
import { dropWorkspaceSchemaSql } from '../tables/ddl/ddl-builder';
import { WorkspaceSchemas } from '../tables/workspace-schemas';
import { PLATFORM_QUEUES, type PlatformQueues } from './platform-queues';

/** The tables `private.platform_purge_batch` accepts (its allow-list), the big append-only ones first. */
export const PURGE_BATCH_TABLES = [
  'row_history', 'audit_log', 'run_history', 'events', 'jobs', 'integration_calls',
  'function_results', 'notifications', 'inflow_run_errors', 'inflow_run_pages', 'trace_links', 'trace_keys', 'inflow_dry_run_keys',
] as const;
const BATCH_ROWS = 5000;

interface PurgePrepared extends PreparedBase {
  workspaceId: string;
  schema: string;
  slug: string;
  key: string;
}

interface PurgeResult {
  rowsRemoved: number;
}

/**
 * `wb_platform` handler for `platform.purge_workspace` (D4, 02 §12.2; sent by `private.enqueue_platform_ticks` for a workspace
 * that is `deleting` and past `purge_after`; ledger-less, deduplicated by `platform_ticks`).
 *  - prepare: locks the workspace row and returns null (message deleted, nothing done) unless it is still deleting and due,
 *    so a restored workspace is never purged.
 *  - perform (no transaction open): empties its Storage prefixes (`removePrefix` per bucket), drops
 *    its data schema on a session-mode DDL connection, then deletes the big tenant tables in short batches. Every step
 *    can run again after a crash: an empty prefix, a missing schema and an empty table are no-ops.
 *  - finish: drops the workspace's queued messages (through `PlatformQueues`, the only door to the outbox
 *    and dead letters), writes the tombstone (`platform_audit_log` has no foreign key to workspaces, so the row outlives it; written
 *    BEFORE the delete because the helper checks the workspace is deleting and due), then deletes the workspace row.
 */
@Injectable()
@QueueConsumer('wb_platform', { kinds: ['platform.purge_workspace'], perWorkspaceConcurrency: 1 })
export class PurgeHandler implements QueueHandler<PurgePrepared, PurgeResult> {
  readonly #logger = new Logger(PurgeHandler.name);

  constructor(
    private readonly db: DbService,
    private readonly ddl: DdlPool,
    private readonly storage: StorageService,
    @Inject(PLATFORM_QUEUES) private readonly queues: PlatformQueues,
  ) {}

  async prepare(tx: Transaction<DB>, msg: QueueMessage): Promise<PurgePrepared | null> {
    const r = await sql<{ slug: string; key: string }>`
      select slug, key from public.workspaces
      where id = ${msg.workspaceId}::uuid and status = 'deleting' and purge_after <= statement_timestamp()
      for update`.execute(tx);
    const w = r.rows[0];
    if (!w) return null;
    const schema = await WorkspaceSchemas.of(tx, msg.workspaceId);
    return { requestHash: `platform.purge_workspace:${msg.workspaceId}`, idempotent: true, workspaceId: msg.workspaceId, schema, slug: w.slug, key: w.key };
  }

  async perform(p: PurgePrepared, ctx: PerformContext): Promise<PurgeResult> {
    const ws = p.workspaceId;
    for (const bucket of STORAGE_BUCKETS) {
      ctx.signal.throwIfAborted();
      // idempotent: an empty or missing prefix is a no-op
      await this.storage.removePrefix(bucket, `${ws}/`);
    }
    // DDL on the session-mode pool, never the transaction pooler
    await this.ddl.withSession({ requestId: ctx.requestId, lockTimeout: '10s', statementTimeout: '120s' }, async (s) => {
      for (const stmt of dropWorkspaceSchemaSql(p.schema)) await s.exec(stmt);
    });
    let rowsRemoved = 0;
    for (const table of PURGE_BATCH_TABLES) {
      for (;;) {
        ctx.signal.throwIfAborted();
        const n = await this.db.withWorker(ws, ctx.requestId, async (tx) => {
          const r = await sql<{ n: number }>`select private.platform_purge_batch(${ws}::uuid, ${`public.${table}`}::regclass, ${BATCH_ROWS}::int) as n`.execute(tx);
          return r.rows[0].n;
        });
        if (n === 0) break;
        rowsRemoved += n;
      }
    }
    await this.#dropRole(ws, ctx);
    return { rowsRemoved };
  }

  /**
   * The workspace's database role (X2), last: its schema and the default privileges in it are gone, so the drop fails only while
   * the role still holds a grant elsewhere. Retried here; a persistent failure fails the job (every step above is idempotent, so
   * the queue's retry repeats them harmlessly) and ends as a dead job, visible in the console, instead of leaking the role.
   */
  async #dropRole(ws: string, ctx: PerformContext): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.ddl.withSession({ requestId: ctx.requestId, lockTimeout: '10s', statementTimeout: '30s' }, async (s) => {
          await s.exec(dropRoleSql(ws));
        });
        return;
      } catch (err) {
        ctx.signal.throwIfAborted();
        if (attempt >= 3) throw err;
        this.#logger.warn(`workspace ${ws}: dropping its database role failed (attempt ${attempt}): ${err instanceof Error ? err.message : String(err)}`);
        await new Promise((r) => setTimeout(r, 200 * attempt));
      }
    }
  }

  async finish(tx: Transaction<DB>, result: PurgeResult | Reconcile, msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    if ('reconcile' in result) return { skipped: 'reconcile' };
    const ws = msg.workspaceId;
    const w = (
      await sql<{ slug: string; key: string; due: boolean }>`
        select slug, key, (status = 'deleting' and purge_after <= statement_timestamp()) as due
        from public.workspaces where id = ${ws}::uuid for update`.execute(tx)
    ).rows[0];
    if (!w || !w.due) return { skipped: w ? 'not_due' : 'gone' };
    const dropped = await this.queues.dropWorkspaceMessages(tx, ws, { queue: ctx.queue, msgId: ctx.msgId });
    const data = JSON.stringify({ slug: w.slug, key: w.key, via: 'purge_job' });
    // platform side only: the workspace-side row would go with the workspace
    await sql`
      select private.platform_audit('platform.workspace.purged', 'workspace', ${ws}, ${ws}::uuid, null, ${data}::jsonb, ${ctx.requestId}, null, false)`.execute(tx);
    await sql`select private.platform_purge_workspace(${ws}::uuid)`.execute(tx);
    return { purged: true, messagesDropped: dropped, ...result };
  }
}
