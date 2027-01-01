import { Injectable } from '@nestjs/common';
import { flattenClauses, type CellValue, type FilterItem } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { isObject } from '../../../common/is-object';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import { hiddenAnywhere, lockHiddenForRows } from '../../rows/row-lock-hidden';
import { QueryService } from '../../rows/query/query.service';
import { TableCatalog } from '../../tables/table-catalog';
import { JobFailure } from '../jobs/engine-job-runner';
import { EngineJobsService, type JobSpec } from '../jobs/engine-jobs.service';
import { type FanOutConfig, FanOutConfigSchema, type FanOutState, eventPayloadValue, fanOutKey } from './fan-out';

export type { FanOutState };

export interface FanOutRequest {
  job: { id: string; idempotencyKey: string; depth: number };
  invokerId: string;
  /** The schedule invoker's `config.payload` (the base of every row's payload). */
  basePayload: Record<string, unknown>;
  /** The invoker's current `config.fanOut`; a continuation uses the snapshot in `state` instead. */
  config: unknown;
  scheduledFor: string;
  state: FanOutState | null;
  /** Set for an event-triggered fan-out: the event's id (in every row key) and `basePayload` is the event's payload. */
  eventId?: string;
  rootRunId: string | null;
}

const linkId = (v: CellValue): unknown => (isObject(v) && typeof (v as { id?: unknown }).id === 'string' && !Array.isArray(v) ? (v as { id: string }).id : v);

/**
 * CE-L3: one chunk of a scheduled fan-out. Pages `config.fanOut`'s rows and queues one `invoke` job per row (ledger idempotency key
 * from the key template: a repeat period queues nothing), then the next chunk as a continuation `invoke` job in the SAME transaction,
 * so the chain never has a gap. A failed chunk retries as a job and re-queues idempotently: that is the resume.
 */
/** Seconds between data-ready gate checks. */
const GATE_POLL_SECONDS = 300;

// TODO(CE-M1): row jobs are not gated by the workspace import mode. M1 suppresses side effects at row write, not at invoke, so rows
// loaded in migration mode are picked up by the next tick. When M1 merges, exclude rows by import origin here (or skip the fan-out
// while the workspace is importing).
@Injectable()
export class FanOutRunner {
  constructor(
    private readonly db: DbService,
    private readonly query: QueryService,
    private readonly catalog: TableCatalog,
    private readonly jobs: EngineJobsService,
  ) {}

  async run(ctx: TenantContext, r: FanOutRequest): Promise<Record<string, unknown>> {
    const parsed = FanOutConfigSchema.safeParse(r.state ? r.state.config : r.config);
    if (!parsed.success) throw new JobFailure(`The invoker's fanOut config is invalid: ${parsed.error.issues[0]?.message ?? ''}`, { permanent: true });
    const cfg: FanOutConfig = parsed.data;
    const ws = ctx.workspaceId;
    const rootKey = r.state?.rootKey ?? r.job.idempotencyKey;

    // An invoker not saved by a manager (no `copyHidden`) may not filter on a column a state hides: which rows match would reveal it. A lock added after the save is caught here.
    if (!cfg.copyHidden) await this.#assertFiltersReadable(ctx, cfg);

    // The data-ready gate holds only until the fan-out starts. It has its own deadline (`ready.waitHours`) and waits as delayed
    // continuation jobs, so a late data load never uses up the tick job's attempts.
    if (cfg.ready && (r.state === null || r.state.chunks === 0)) {
      const ready = await this.#list(ctx, cfg.ready.tableId, cfg.ready.filters ?? [], cfg.ready.minRows, undefined);
      if (ready.rows.length < cfg.ready.minRows) {
        const since = r.state?.gateSince ?? new Date().toISOString();
        const deadline = new Date(Date.parse(since) + cfg.ready.waitHours * 3_600_000);
        if (Date.now() > deadline.getTime()) {
          throw new JobFailure(`Fan-out data was not ready within ${cfg.ready.waitHours} h (since ${since}); this period's fan-out did not run.`, { permanent: true });
        }
        const waits = (r.state?.waits ?? 0) + 1;
        const state: FanOutState = { cursor: null, chunks: 0, queued: 0, existing: 0, rootKey, config: cfg, gateSince: since, waits, ...(r.eventId ?? r.state?.eventId ? { eventId: (r.eventId ?? r.state?.eventId) as string } : {}) };
        await this.db.withWorker(ws, ctx.requestId, (tx) =>
          this.jobs.queue(tx, { workspaceId: ws, kind: 'invoke', idempotencyKey: `${rootKey}:wait:${waits}`, payload: { invokerId: r.invokerId, scheduledFor: r.scheduledFor, payload: r.basePayload, fanOut: state }, rootRunId: r.rootRunId, depth: r.job.depth, delaySeconds: GATE_POLL_SECONDS }),
        );
        return { fanOut: true, waiting: true, waits, since, deadline: deadline.toISOString() };
      }
    }

    const eventId = r.eventId ?? r.state?.eventId;
    const filters = [...(cfg.filters ?? []), ...this.#eventFilters(cfg, r.basePayload, eventId)];
    const page = await this.#list(ctx, cfg.tableId, filters, cfg.chunkSize, r.state?.cursor ?? undefined);
    const chunk = (r.state?.chunks ?? 0) + 1;
    // Without `copyHidden` the copy loses, per row, the columns a workflow state hides in the row's CURRENT state (a lock added after the save included).
    const dropped = cfg.copyHidden ? new Map<string, Set<string>>() : await this.#hiddenPerRow(ctx, cfg, page.rows);
    const specs: JobSpec[] = page.rows.map((row) => {
      const values: Record<string, unknown> = {};
      const omit = dropped.get(row.id);
      // only the columns the invoker's mapping names, and that its author could read when it was saved (see InvokersService)
      for (const k of cfg.columns ?? []) if (k in row.values && !omit?.has(k)) values[k] = linkId(row.values[k]);
      return {
        workspaceId: ws,
        kind: 'invoke',
        idempotencyKey: fanOutKey(cfg, r.invokerId, { rowId: row.id, row: values, scheduledFor: r.scheduledFor, ...(eventId ? { eventId } : {}) }),
        payload: {
          invokerId: r.invokerId,
          fanOutRow: true,
          ...(eventId ? { eventId } : {}),
          // an event's own payload (it may carry a `row`) goes under `event`; `row`/`rowId` are the fanned-out row's
          payload: eventId ? { event: r.basePayload, row: values, rowId: row.id, tableId: cfg.tableId, eventId } : { ...r.basePayload, row: values, rowId: row.id, tableId: cfg.tableId, scheduledFor: r.scheduledFor },
        },
        rootRunId: r.rootRunId,
        // an event's children are one level deeper: what they raise in turn is a deeper job, and the depth limits stop a loop
        depth: eventId ? r.job.depth + 1 : r.job.depth,
      };
    });

    const state: FanOutState = { cursor: page.nextCursor, chunks: chunk, queued: 0, existing: 0, rootKey, config: cfg, ...(r.state?.gateSince ? { gateSince: r.state.gateSince } : {}), ...(eventId ? { eventId } : {}) };
    const out = await this.db.withWorker(ws, ctx.requestId, async (tx) => {
      const { created } = await this.jobs.queueMany(tx, specs);
      state.queued = (r.state?.queued ?? 0) + created;
      state.existing = (r.state?.existing ?? 0) + (specs.length - created);
      if (page.nextCursor) {
        await this.jobs.queue(tx, {
          workspaceId: ws,
          kind: 'invoke',
          idempotencyKey: `${rootKey}:chunk:${chunk + 1}`,
          payload: { invokerId: r.invokerId, scheduledFor: r.scheduledFor, payload: r.basePayload, fanOut: state },
          rootRunId: r.rootRunId,
          depth: r.job.depth,
          ...(cfg.chunkDelaySeconds > 0 ? { delaySeconds: cfg.chunkDelaySeconds } : {}),
        });
      }
      return created;
    });
    return { fanOut: true, chunk, rows: specs.length, queuedThisChunk: out, queued: state.queued, existing: state.existing, done: page.nextCursor === null };
  }

  /** The state-hidden columns of each fanned-out row, from its own status cells (a row read without them loses every column some state hides: fail closed). */
  async #hiddenPerRow(ctx: TenantContext, cfg: FanOutConfig, rows: readonly { id: string; values: Record<string, unknown> }[]): Promise<Map<string, Set<string>>> {
    if (rows.length === 0 || (cfg.columns ?? []).length === 0) return new Map();
    return this.db.withWorker(ctx.workspaceId, ctx.requestId, async (tx) => {
      const table = await this.catalog.load(tx, cfg.tableId, { workspaceId: ctx.workspaceId });
      const cols = [...table.columnsByKey.values()].filter((c) => !c.deletedAt);
      const recs = rows.map((r) => ({ id: r.id, ...Object.fromEntries(cols.filter((c) => c.key in r.values).map((c) => [c.physicalName, r.values[c.key]])) }));
      return lockHiddenForRows(tx, table, { canManage: false }, { kind: 'user' }, recs);
    });
  }

  /** Fail closed, for good: a filter column (the fan-out's own, `fromEvent.filterRowsBy`, the ready gate's) that some state hides. */
  async #assertFiltersReadable(ctx: TenantContext, cfg: FanOutConfig): Promise<void> {
    const sets: [string, string[]][] = [[cfg.tableId, [...flattenClauses(cfg.filters ?? []).map((c) => c.clause.column), ...Object.keys(cfg.fromEvent?.filterRowsBy ?? {})]]];
    if (cfg.ready) sets.push([cfg.ready.tableId, flattenClauses(cfg.ready.filters ?? []).map((c) => c.clause.column)]);
    for (const [tableId, named] of sets) {
      if (named.length === 0) continue;
      const hidden = await this.db.withWorker(ctx.workspaceId, ctx.requestId, async (tx) => hiddenAnywhere(tx, await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId })));
      const bad = named.find((k) => hidden.has(k));
      if (bad !== undefined) throw new JobFailure(`[fanout_hidden_filter] The fan-out filters on column '${bad}', which a workflow state hides from members, and the invoker was not saved by a manager of the table: nothing was started. Save it again as a manager, or filter on readable columns.`, { permanent: true });
    }
  }

  /** `fromEvent.filterRowsBy` as equality filters over the event's payload. A missing field fails closed: it never means "every row". */
  #eventFilters(cfg: FanOutConfig, payload: Record<string, unknown>, eventId: string | undefined): FilterItem[] {
    const map = cfg.fromEvent?.filterRowsBy ?? {};
    if (eventId === undefined) return [];
    return Object.entries(map).map(([column, path]) => {
      const v = eventPayloadValue(payload, path);
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
        throw new JobFailure(`The event has no value at "${path}" to filter "${column}" by, so no rows were fanned out.`, { permanent: true });
      }
      return { column, op: 'eq', value: v } as FilterItem;
    });
  }

  async #list(ctx: TenantContext, tableId: string, filters: FilterItem[], limit: number, after: string | undefined) {
    const table = await this.db.withWorker(ctx.workspaceId, ctx.requestId, (tx) => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
    try {
      return await this.query.list(ctx, table, { filters, limit, ...(after ? { after } : {}) });
    } catch (err) {
      // a column the filter names was dropped: the same every time
      if (err instanceof PlatformError && (err.code === 'unknown_column' || err.code === 'invalid_filter' || err.code === 'hidden_column')) throw new JobFailure(err.message, { permanent: true });
      throw err;
    }
  }
}
