import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { type InflowSync, StreamManifestSchema, type TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { PlatformError } from '../../../common/errors';
import { scrubSecret } from '../../../common/http/scrub';
import { runInJobScope, type TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { QueueConsumer, type JobContext, type QueueHandler } from '../../jobs/consumer.decorator';
import { JOBS_CONFIG, type JobsConfig } from '../../jobs/jobs.config';
import { RetryLaterError } from '../../jobs/retry-later.error';
import { isReconcile, type PerformContext, type PreparedBase, type Reconcile } from '../../jobs/three-phase';
import { JobsService } from '../../jobs/jobs.service';
import { TableCatalog } from '../../tables/table-catalog';
import { InflowConnectionsService } from '../connections/connections.service';
import { canonicalJson } from '../../../common/canonical-json';
import { mapRecord, type MappedRecord } from '../mapping/mapping';
import { InflowMatchResolver } from '../mapping/match-resolver';
import type { ConnectionRuntime } from '../registry/connector';
import { InflowRegistry } from '../registry/registry';
import { SYNC_COLUMNS, type SyncRow, InflowSyncsService } from '../syncs/syncs.service';
import { maxCursor, cursorReadPath } from './cursor';
import { InflowFetchError } from './errors';
import { InflowLimits, staticNeedles, tokenNeedles, type InflowLimitValues } from './http';
import { InflowHttp } from './http';
import { InflowJobHooks } from './job-hooks';
import { RowEvents } from '../../rows/row-events';
import { firstPage, type PageState } from './pagination';
import { InflowRateBucket } from './rate-bucket';
import { readPath } from './json-path';
import { InflowRunNotifier } from './run-notify';
import { pageMessage, RUN_COLUMNS, type RunRow } from './runs.service';
import { InflowUpserter, type UpsertCounts } from './upserter';
import { InflowAlerts } from './alerts';
import { failRunOfDeadMessage } from './dead-letter';
import { InflowRunSteps, isLive, MAX_RUN_ERRORS } from './run-steps';
import { InflowRuleLogic } from './rule-logic';

export { MAX_RUN_ERRORS };

const PagePayloadSchema = z.object({ syncId: z.guid(), runId: z.guid(), pageNo: z.number().int().min(0), priorFailures: z.number().int().min(0).optional() });

/** What `prepare` decided: fetch this page, by its stored cursor (Rev 7 H1: the fetch is `perform`, with no transaction open). */
export interface PagePlan extends PreparedBase {
  workspaceId: string;
  syncId: string;
  runId: string;
  pageNo: number;
  cursor: PageState;
  /** The incremental cursor the run started from (`inflow_runs.cursor_before`), null for a full sync. */
  cursorValue: string | null;
  /** The run's starter: whose reach decides what a `matchBy` reference may find (null: the sync's own). */
  startedBy: string | null;
  sync: InflowSync;
  table: TableMeta;
  conn: ConnectionRuntime;
}

/** What `perform` returns: the fetched, mapped page, or the reason the run cannot go on (a non-retryable fetch failure). */
export interface FetchedPage {
  plan: PagePlan;
  records: unknown[];
  mapped: MappedRecord[];
  next: PageState | null;
  failure: string | null;
  /** The connection's secrets as they could appear in a message (read in `perform`, where no transaction is open). */
  needles: string[];
}

/** The pagination the run uses: a valid `params.pagination` (REST syncs override the stream's) or the stream's own. */
export function effectivePagination(sync: { params: unknown }, streamPagination: PageStateSource): PageStateSource {
  const own = (sync.params as { pagination?: unknown } | null)?.pagination;
  const parsed = StreamManifestSchema.shape.pagination.safeParse(own);
  return parsed.success ? parsed.data : streamPagination;
}
type PageStateSource = Parameters<typeof firstPage>[0];

/**
 * Track E Task 8: the `inflow.page` worker (`inflow_jobs`). A run is a chain of these messages; each fetches ONE page
 * through the connector, maps and upserts it, records it in `inflow_run_pages` and enqueues the next page or
 * `inflow.finish`, all in one transaction, so a message delivered twice commits once.
 *
 * Three phases (Rev 7 H1, N's `QueueHandler`; page messages carry no `jobs` row, `jobId` is ''):
 * - `prepare` (a worker transaction): lock the run; ignore a run that is over or a page that is already committed; page 0
 *   starts the run (`running`, `inflow.run.started`, quota and upsert-key checks, `next_run_at`); take a token from the
 *   connection's bucket (an empty bucket re-sends the same message after the wait and is not an attempt); return the
 *   page's stored cursor.
 * - `perform` (no transaction): the connector fetches by that cursor, records are mapped (transforms run through L).
 * - `finish` (a worker transaction): re-lock the run, re-read the page ledger row (committed or run over → drop the
 *   fetched page), upsert, write errors and counters, mark the page committed, enqueue the next message. A worker that
 *   dies between `perform` and `finish` leaves the page `pending` with the same stored cursor, so the redelivery fetches
 *   the same page again and commits it once.
 *
 * A retryable fetch failure (429/5xx/timeout) throws `RetryLaterError(Retry-After)`: N waits `max(backoff, Retry-After)`
 * and dead-letters after `JOBS_CONFIG.maxAttempts`, when `onDead` fails the run. A non-retryable one fails the run.
 */
@Injectable()
@QueueConsumer('inflow_jobs', { kinds: ['inflow.page'] })
export class InflowPageWorker implements QueueHandler<PagePlan, FetchedPage> {
  constructor(
    private readonly registry: InflowRegistry,
    private readonly connections: InflowConnectionsService,
    private readonly syncs: InflowSyncsService,
    private readonly catalog: TableCatalog,
    private readonly upserter: InflowUpserter,
    private readonly bucket: InflowRateBucket,
    private readonly http: InflowHttp,
    private readonly jobs: JobsService,
    private readonly rowEvents: RowEvents,
    private readonly hooks: InflowJobHooks,
    private readonly alerts: InflowAlerts,
    private readonly runNotifier: InflowRunNotifier,
    private readonly steps: InflowRunSteps,
    private readonly ruleLogic: InflowRuleLogic,
    private readonly matches: InflowMatchResolver,
    @Inject(InflowLimits) private readonly limits: InflowLimitValues,
    @Inject(JOBS_CONFIG) private readonly jobsConfig: JobsConfig,
  ) {}

  async prepare(tx: Transaction<DB>, msg: { workspaceId: string; payload: unknown }, ctx: JobContext): Promise<PagePlan | null> {
    const ws = msg.workspaceId;
    const parsed = PagePayloadSchema.safeParse(msg.payload);
    if (!parsed.success) throw new PlatformError('validation_failed', 'Invalid inflow.page payload', { issues: parsed.error.issues });
    const { syncId, runId, pageNo } = parsed.data;
    const priorFailures = parsed.data.priorFailures ?? 0;

    // Producer backpressure (Rev 7 H8), first of all: `assertCapacity` opens its own connection, so no row lock of this
    // transaction may be held yet. A pause is caught, not thrown, so this transaction can commit the `paused` status and
    // its progress stamp (Rev 7b F6); it is acted on below, once the run is known to be live.
    let capacityPause: number | null = null;
    try {
      await this.jobs.assertCapacity(ws, { producer: 'inflow' });
    } catch (e) {
      if (!(e instanceof RetryLaterError && !e.countsAsAttempt)) throw e;
      capacityPause = e.delaySeconds;
    }

    const run = (await tx
      .selectFrom('inflow_runs')
      .select([...RUN_COLUMNS])
      .where('workspace_id', '=', ws)
      .where('id', '=', runId)
      .forUpdate()
      .executeTakeFirst()) as RunRow | undefined;
    // gone (its sync was deleted), another sync's, or over (cancelled, failed, finished): nothing to fetch, ack
    if (!run || run.sync_id.toLowerCase() !== syncId.toLowerCase() || !isLive(run.status)) return null;

    const syncRow = (await tx.selectFrom('inflow_syncs').select([...SYNC_COLUMNS]).where('workspace_id', '=', ws).where('id', '=', syncId).executeTakeFirst()) as SyncRow | undefined;
    if (!syncRow) return null;
    const impl = this.registry.get((await this.#connectorKey(tx, ws, syncRow.connection_id)) ?? '');
    const stream = impl.manifest.streams.find((s) => s.key === syncRow.stream);
    if (!stream) {
      await this.alerts.failRun(tx, runId, `The connector has no stream "${syncRow.stream}".`);
      return null;
    }

    let page = (
      await sql<{ status: string; cursor: string | null }>`
        select status, cursor from public.inflow_run_pages
        where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid and page_no = ${pageNo}::int for update`.execute(tx)
    ).rows[0];
    if (page?.status === 'committed') return null;

    // A wait for an empty token bucket re-sends the message as a fresh copy, which restarts N's delivery count. The
    // failures before the wait travel in the payload, so waits interleaved with 5xx cannot reset the retry budget.
    if (priorFailures > 0 && priorFailures + ctx.attempt > this.jobsConfig.maxAttempts) {
      await this.alerts.failRun(tx, runId, `dead_letter: the page failed ${priorFailures + ctx.attempt - 1} times (limit ${this.jobsConfig.maxAttempts}); waits for the rate limit do not reset the count`);
      return null;
    }

    // page 0 starts the run; a redelivery finds it `running` and skips this
    if (!(await this.steps.begin(tx, ws, run, syncRow, pageNo))) return null;

    if (!page) {
      if (pageNo !== 0) throw new PlatformError('internal', `Page ${pageNo} of run ${runId} has no ledger row`, { runId });
      const state = firstPage(effectivePagination(syncRow, stream.pagination));
      await sql`
        insert into public.inflow_run_pages (workspace_id, run_id, page_no, cursor, status)
        values (${ws}::uuid, ${runId}::uuid, 0, ${JSON.stringify(state)}, 'pending')
        on conflict do nothing`.execute(tx);
      page = { status: 'pending', cursor: JSON.stringify(state) };
    }

    if (capacityPause !== null) {
      // nothing is fetched and no attempt is consumed
      await this.steps.pause(tx, ws, runId, pageMessage(ws, syncId, runId, pageNo, priorFailures + ctx.attempt - 1), capacityPause);
      return null;
    }

    const perMinute = impl.manifest.rateLimit?.requestsPerMinute;
    if (perMinute !== undefined) {
      const taken = await this.bucket.take(tx, ws, `inflow:${syncRow.connection_id}`, perMinute);
      // not an attempt: the same message, later; earlier failures ride along in the payload
      if (!taken.ok) {
        await this.steps.pause(tx, ws, runId, pageMessage(ws, syncId, runId, pageNo, priorFailures + ctx.attempt - 1), taken.waitSeconds);
        return null;
      }
    }
    await this.steps.resume(tx, ws, run);

    const cursor = JSON.parse(page.cursor ?? 'null') as PageState | null;
    if (!cursor) throw new PlatformError('internal', `Page ${pageNo} of run ${runId} has no cursor`, { runId });
    const table = await this.catalog.load(tx, syncRow.table_id, { workspaceId: ws });
    // The connection's secret is read on demand by `conn.getSecret()`, in `perform`, through its own short worker
    // transaction (a second pooled connection): never inside this one.
    const conn = await this.connections.runtime(tx, syncRow.connection_id);
    const sync = this.syncs.toDTO(syncRow);
    return {
      requestHash: createHash('sha256').update(`${syncId}:${pageNo}:${canonicalJson(cursor)}`).digest('hex'),
      idempotent: true, // a fetch by a stored cursor can be repeated
      workspaceId: ws,
      syncId,
      runId,
      pageNo,
      cursor,
      cursorValue: run.cursor_before,
      startedBy: run.started_by,
      sync,
      table,
      conn,
    };
  }

  perform(plan: PagePlan, ctx: PerformContext): Promise<FetchedPage> {
    return runInJobScope(plan.workspaceId, () => this.#perform(plan, ctx));
  }

  async #perform(plan: PagePlan, ctx: PerformContext): Promise<FetchedPage> {
    const fetched = await this.#fetch(plan, ctx);
    if (fetched.failure === null) await this.hooks.afterPerform?.({ kind: 'inflow.page', runId: plan.runId, pageNo: plan.pageNo });
    return fetched;
  }

  async #fetch(plan: PagePlan, ctx: PerformContext): Promise<FetchedPage> {
    const impl = this.registry.get(plan.conn.connectorKey);
    const stream = impl.manifest.streams.find((s) => s.key === plan.sync.stream);
    const failed = (failure: string): FetchedPage => ({ plan, records: [], mapped: [], next: null, failure, needles: [] });
    if (!stream) return failed(`The connector has no stream "${plan.sync.stream}".`);
    let needles: string[] = [];
    try {
      needles = await staticNeedles(plan.conn);
      const res = await impl.fetchPage({
        connection: plan.conn,
        stream,
        params: plan.sync.params,
        mode: plan.sync.mode,
        cursorValue: plan.cursorValue,
        page: plan.cursor,
        http: this.http,
      });
      const tctx: TenantContext = { workspaceId: plan.workspaceId, actor: this.steps.actor(plan.syncId), requestId: ctx.requestId };
      let mapped: MappedRecord[] = [];
      // rules are resolved once for the page, as of each record's date
      const logic = await this.ruleLogic.forRecords(tctx, plan.sync, res.records, undefined, plan.table.table.columns);
      for (const record of res.records) mapped.push(await mapRecord(record, plan.sync, plan.table.table.columns, this.steps.transformRunner(tctx), logic));
      mapped = await this.matches.sealForRun({ workspaceId: plan.workspaceId, requestId: ctx.requestId, startedBy: plan.startedBy, sync: plan.sync, table: plan.table, records: mapped, logic });
      logic?.hashKey?.fill(0); // the row-hash key is only needed while the page maps
      return { plan, records: res.records, mapped, next: res.next, failure: null, needles };
    } catch (e) {
      // Whatever a connector throws may quote the credential (a URL with the key, an upstream body): scrub it with the
      // connection's secrets and any OAuth token before it reaches the run, the DLQ or the logs. Types are kept.
      needles = [...needles, ...(await tokenNeedles(plan.conn))];
      const clean = (m: string): string => scrubSecret(m, needles);
      if (e instanceof InflowFetchError) {
        if (e.retryable) throw new RetryLaterError(e.retryAfterSec ?? 0, clean(e.message));
        return failed(clean(e.message));
      }
      // a configuration fault (an unsupported path, an unknown key column) will not fix itself on a retry
      if (e instanceof PlatformError && (e.code === 'invalid_config' || e.code === 'not_found')) {
        return failed(clean(`${e.code}: ${e.message}`));
      }
      if (e instanceof PlatformError) throw new PlatformError(e.code, clean(e.message), scrubSecret(e.details, needles));
      if (e instanceof Error) {
        const scrubbed = new Error(clean(e.message));
        scrubbed.name = e.name;
        throw scrubbed;
      }
      throw new Error(clean(String(e)));
    }
  }

  finish(tx: Transaction<DB>, fetched: FetchedPage | Reconcile, msg: { workspaceId: string }, _ctx: JobContext): Promise<void> {
    return runInJobScope(msg.workspaceId, () => this.#finish(tx, fetched, msg, _ctx));
  }

  async #finish(tx: Transaction<DB>, fetched: FetchedPage | Reconcile, msg: { workspaceId: string }, _ctx: JobContext): Promise<void> {
    if (isReconcile(fetched)) return; // page messages have no jobs row, so N never reconciles them
    const { plan } = fetched;
    const ws = msg.workspaceId;
    const { runId, pageNo, syncId } = plan;

    const run = (await tx
      .selectFrom('inflow_runs')
      .select([...RUN_COLUMNS])
      .where('workspace_id', '=', ws)
      .where('id', '=', runId)
      .forUpdate()
      .executeTakeFirst()) as RunRow | undefined;
    if (!run || !isLive(run.status)) return; // cancelled or failed meanwhile: drop the page
    const page = (
      await sql<{ status: string }>`
        select status from public.inflow_run_pages
        where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid and page_no = ${pageNo}::int for update`.execute(tx)
    ).rows[0];
    if (!page || page.status === 'committed') return; // committed by another delivery: it wins

    if (fetched.failure !== null) {
      await this.alerts.failRun(tx, runId, fetched.failure);
      return;
    }

    const needles = fetched.needles; // scrubbed from every stored error sample

    let counts: UpsertCounts;
    await sql`savepoint inflow_page`.execute(tx);
    try {
      counts = await this.upserter.upsertBatch(tx, plan.table, plan.sync, runId, fetched.mapped, fetched.records, { needles });
      await sql`release savepoint inflow_page`.execute(tx);
    } catch (e) {
      await sql`rollback to savepoint inflow_page`.execute(tx);
      if (e instanceof PlatformError && e.code === 'quota_exceeded') {
        // Nothing of the page is kept (the savepoint took the rows and the usage increment with it). Retrying cannot
        // help before the quota resets, so the run fails now instead of cycling through the retry budget.
        await this.alerts.failRun(tx, runId, `quota_exceeded: ${e.message}`);
        return;
      }
      throw e;
    }

    await this.steps.writeErrors(tx, ws, runId, counts, needles);
    let cursorAfter = run.cursor_after;
    if (plan.sync.mode === 'incremental' && plan.sync.cursorField !== null) {
      const path = cursorReadPath(plan.sync.cursorField);
      for (const r of fetched.records) cursorAfter = maxCursor(cursorAfter, readPath(r, path));
    }
    await sql`
      update public.inflow_runs
         set pages = pages + 1, rows_inserted = rows_inserted + ${counts.inserted}::int, rows_updated = rows_updated + ${counts.updated}::int,
             rows_unchanged = rows_unchanged + ${counts.unchanged}::int, rows_failed = rows_failed + ${counts.failed}::int,
             cursor_after = ${cursorAfter}, status = 'running', last_progress_at = now()
       where workspace_id = ${ws}::uuid and id = ${runId}::uuid`.execute(tx);
    await sql`
      update public.inflow_run_pages
         set status = 'committed', rows = ${counts.inserted + counts.updated + counts.unchanged + counts.failed}::int, committed_at = now()
       where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid and page_no = ${pageNo}::int`.execute(tx);
    await this.rowEvents.publishPage(tx, plan.table, counts.rowIds, { origin: 'inflow', actorId: null, syncRunId: runId });

    if (fetched.next !== null && pageNo + 1 >= this.limits.maxPages) {
      // a cursor or Link chain that never ends (A → B → A): stop at the cap, the pages so far stay committed
      await this.alerts.failRun(tx, runId, `too_many_pages: the source returned more than ${this.limits.maxPages} pages`);
    } else if (fetched.next !== null) {
      const next: PageState = { ...fetched.next, pageNo: pageNo + 1 };
      await sql`
        insert into public.inflow_run_pages (workspace_id, run_id, page_no, cursor, status)
        values (${ws}::uuid, ${runId}::uuid, ${next.pageNo}::int, ${JSON.stringify(next)}, 'pending')
        on conflict do nothing`.execute(tx);
      await this.jobs.enqueue(tx, pageMessage(ws, syncId, runId, next.pageNo));
    } else {
      await this.jobs.enqueue(tx, {
        workspaceId: ws,
        kind: 'inflow.finish',
        jobId: '',
        idempotencyKey: `${runId}:finish`,
        depth: 0,
        rootRunId: null,
        payload: { syncId, runId },
      });
    }
    this.runNotifier.notifyRun(tx, ws, runId);
  }

  /** A page dead after the retry budget fails its run: event, alert and next_run_at included (N runs this in the finishing transaction). */
  async onDead(msg: { workspaceId: string; payload: unknown }, error: string, ctx: JobContext): Promise<void> {
    await failRunOfDeadMessage(this.alerts, msg, error, ctx);
  }

  async #connectorKey(tx: Transaction<DB>, ws: string, connectionId: string): Promise<string | null> {
    const c = await tx.selectFrom('inflow_connections').select('connector_key').where('workspace_id', '=', ws).where('id', '=', connectionId).executeTakeFirst();
    return c?.connector_key ?? null;
  }
}
