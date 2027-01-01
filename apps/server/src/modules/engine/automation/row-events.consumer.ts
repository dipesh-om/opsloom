import { Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { type CellValue, isUuid, RowEventPayloadSchema, type RowEventPayload, RowsUpsertedPayloadSchema } from '@wb/types';
import { createHash } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { afterCommit, afterCommitMark, afterCommitRollbackTo } from '../../../db/after-commit';
import type { DB } from '../../../db/schema.generated';
import { setCausedBy, traceOf } from '../../../db/trace-binding';
import { linkStep, traceIdOf } from '../../../db/trace-links';
import { EventBus } from '../../jobs/event-bus';
import type { JobContext } from '../../jobs/consumer.decorator';
import { JobsService } from '../../jobs/jobs.service';
import { TableCatalog } from '../../tables/table-catalog';
import { RuleResolver } from '../../rules/rule-resolver';
import { RulesService } from '../../rules/rules.service';
import { engineRuleRefs, makeRuleEnvLoader, type EngineRuleEnv, type RuleEnvLoader } from '../rule-support';
import { passesChecked } from '../templates';
import { type JobSpec, EngineJobsService } from '../jobs/engine-jobs.service';
import { fullView } from '../pipeline/effects/effects-plan';
import { RunMove } from '../pipeline/run-move';
import { StartRunService } from '../pipeline/start-run.service';
import { selectRowById } from '../row-sql';
import { tableRef } from '../../tables/ddl/physical';
import { isObject } from '../../../common/is-object';

// Track D Tasks 15 and 15b: the row-event initiators. `EventBus` subscriber `engine.initiators` on `row.created`, `row.updated`
// (one row per message) and `rows.upserted` (a page of rows per message, Rev 7 H8). Both feed the same per-row matcher
// (`matchRowEvent`), which decides, for each enabled `row_created` / `row_updated` / `inflow_event` invoker of the table and each
// `on_condition` binding, whether this row change starts something. `on_create` is NOT handled here: it starts inside the
// insert's transaction (Task 12b, ROW_CREATE_HOOK).
//
// Idempotency: the EventBus runs a listener once per `msg.idempotencyKey` and rolls its whole savepoint back when it throws,
// and everything a listener writes is keyed on the message: the events rows have an id derived from the key, the invoke jobs
// have the plan's `<event_id>:...` idempotency keys, so even a delivery that repeats the work adds nothing.

type RowInvokerKind = 'row_created' | 'row_updated' | 'inflow_event';

interface PlanInvoker {
  id: string;
  workflowId: string;
  kind: RowInvokerKind;
  config: Record<string, unknown>;
}

interface PlanBinding {
  workflowId: string;
  statusColumnId: string;
  restartPolicy: 'never' | 'when_final';
  startCondition: unknown;
}

/** What is subscribed to a table's row changes, and how deep a chain may go. */
export interface RowMatchPlan {
  maxDepth: number;
  invokers: PlanInvoker[];
  bindings: PlanBinding[];
}

/** The `payload` of the `invoke` job an invoker match queues (what the invoker's `input_mapping` renders over). */
interface RowInvokePayload {
  row: Record<string, unknown>;
  rowId: string;
  tableId: string;
  changedColumns: string[];
  origin: string;
}

export interface InvokeMatch {
  invoker: PlanInvoker;
  event: RowEventPayload;
  payload: RowInvokePayload;
}

export interface StartMatch {
  binding: PlanBinding;
  event: RowEventPayload;
}

/**
 * What `matchRowEvent` needs from its caller. The single-row listener and the page listener implement it differently (what an
 * `events` row and a job key are, where the row values come from); the matching rules are shared.
 */
export interface RowMatchSink {
  plan(tableId: string): Promise<RowMatchPlan>;
  /** `row.created` or `row.updated`: `RowEventPayload` does not say (the message kind, or the history entry of a page row, does). */
  kindOf(p: RowEventPayload): 'row.created' | 'row.updated';
  /** The engine's full view of the row now; null when it is gone or archived. */
  row(p: RowEventPayload): Promise<Record<string, CellValue> | null>;
  /** The workflow a run belongs to (own-write guard). */
  workflowOfRun(runId: string): Promise<string | null>;
  /** The `inflow_syncs` id a sync run belongs to. */
  syncOf(syncRunId: string): Promise<string | null>;
  invoke(m: InvokeMatch): Promise<void>;
  start(m: StartMatch): Promise<void>;
  /** Logs a refusal (depth); the message is acknowledged. */
  refuse(p: RowEventPayload, reason: string): void;
  /** Track R Task 55: the rules the conditions call, resolved in the message's transaction; undefined when none calls a rule. */
  ruleEnv?(exprs: readonly unknown[]): Promise<EngineRuleEnv | undefined>;
  /** Track R Task 55: a condition's rule call failed to run and was treated as not passing (no values in `what`). */
  ruleError?(what: string): void;
}


/**
 * (Task 15, moved out unchanged by 15b) The per-row logic. Skips workflow W entirely when `p.runId` is a run of W (a run's own
 * write never re-triggers its workflow); refuses when `p.depth + 1` is over `max_invoke_depth`; then for every enabled invoker
 * and `on_condition` binding of the table decides whether this change matches.
 */
export async function matchRowEvent(_tx: Transaction<DB>, p: RowEventPayload, sink: RowMatchSink): Promise<void> {
  // (Track R) a recompute (a calculated column filled or refreshed by the platform) is not an edit anybody made: it fires nothing
  if (p.origin === 'recompute') return;
  const plan = await sink.plan(p.tableId);
  if (plan.invokers.length === 0 && plan.bindings.length === 0) return;
  if (p.depth + 1 > plan.maxDepth) {
    sink.refuse(p, `chain depth ${p.depth + 1} exceeds max_invoke_depth ${plan.maxDepth}`);
    return;
  }
  const kind = sink.kindOf(p);
  const own = p.runId !== null ? await sink.workflowOfRun(p.runId) : null;
  const invokers = plan.invokers.filter((i) => i.workflowId !== own);
  const bindings = plan.bindings.filter((b) => b.workflowId !== own);
  if (invokers.length === 0 && bindings.length === 0) return;
  const values = await sink.row(p);
  if (values === null) return;
  // the row as it was before an update: the current values with the old values of the changed columns put back
  const before: Record<string, CellValue> | null = kind === 'row.updated' ? { ...values, ...(p.previous ?? {}) } : null;
  const payload: RowInvokePayload = { row: values, rowId: p.rowId, tableId: p.tableId, changedColumns: p.changedColumns, origin: p.origin };
  // one source for every condition of this row change (nothing is read when none calls a rule)
  const env = await sink.ruleEnv?.([...invokers.map((i) => i.config.condition), ...bindings.map((b) => b.startCondition)].filter((e) => e != null));

  // a condition over `data`; a rule error counts as not passing and is logged
  const test = (condition: unknown, data: unknown, what: string): { passed: boolean; errored: boolean } => {
    const r = passesChecked(condition, data, env);
    if (r.errored) sink.ruleError?.(what);
    return r;
  };

  for (const invoker of invokers) {
    let match = false;
    if (invoker.kind === 'row_created') match = kind === 'row.created';
    else if (invoker.kind === 'row_updated') {
      if (kind === 'row.updated') {
        const columns = Array.isArray(invoker.config.columns) ? (invoker.config.columns as string[]) : [];
        const touched = columns.length === 0 || columns.some((c) => p.changedColumns.includes(c));
        const condition = invoker.config.condition;
        if (touched && condition == null) match = true;
        else if (touched) {
          // an edge: true now and not before; an errored evaluation of `before` is no edge
          const now = test(condition, { row: values }, `invoker ${invoker.id}: its condition`);
          if (now.passed) {
            const was = test(condition, { row: before }, `invoker ${invoker.id}: its condition (before the update)`);
            match = !was.passed && !was.errored;
          }
        }
      }
    } else if (p.origin === 'inflow') {
      const ops = Array.isArray(invoker.config.ops) ? (invoker.config.ops as string[]) : [];
      const opOk = ops.length === 0 || ops.includes(kind === 'row.created' ? 'inserted' : 'updated');
      const wantSync = typeof invoker.config.syncId === 'string' && invoker.config.syncId !== '' ? invoker.config.syncId : null;
      match = opOk && (wantSync === null || (p.syncRunId !== null && (await sink.syncOf(p.syncRunId)) === wantSync));
    }
    if (match) await sink.invoke({ invoker, event: p, payload });
  }

  for (const binding of bindings) {
    // a binding with no condition has nothing to become true
    if (binding.startCondition === null || binding.startCondition === undefined) continue;
    const now = test(binding.startCondition, { row: values }, `binding of workflow ${binding.workflowId}: its start condition`);
    if (!now.passed) continue;
    if (kind === 'row.updated') {
      const was = test(binding.startCondition, { row: before }, `binding of workflow ${binding.workflowId}: its start condition (before the update)`);
      if (was.passed || was.errored) continue;
    }
    await sink.start({ binding, event: p });
  }
}

/** A UUID (version 7 layout) derived from a seed: the id of an event a redelivered message writes again, so it conflicts. */
function derivedUuid(seed: string): string {
  const h = createHash('sha256').update(seed).digest();
  h[6] = (h[6] & 0x0f) | 0x70;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

interface HistoryChange {
  column: string;
  old: unknown;
  new: unknown;
}

/** The parts of the sink both listeners share: the plan, the run and sync lookups, and the `on_condition` start. */
export abstract class BaseSink {
  readonly #plans = new Map<string, Promise<RowMatchPlan>>();
  readonly #runs = new Map<string, Promise<string | null>>();
  readonly #syncs = new Map<string, Promise<string | null>>();
  #maxDepth: Promise<number> | null = null;

  constructor(
    protected readonly tx: Transaction<DB>,
    protected readonly ws: string,
    protected readonly ctx: JobContext,
    protected readonly deps: ConsumerDeps,
    /** The message's idempotency key: what a `start_refused` event id is derived from, so a redelivery writes none. */
    protected readonly messageKey: string,
  ) {}

  /** One resolution per distinct set of rules called: the rows of a batch share a table's conditions, so the zone and the source are read once. */
  readonly #ruleEnvs = new Map<string, Promise<EngineRuleEnv | undefined>>();

  ruleEnv(exprs: readonly unknown[]): Promise<EngineRuleEnv | undefined> {
    const refs = engineRuleRefs(exprs);
    if (refs.length === 0 || !this.deps.rules) return Promise.resolve(undefined);
    const key = refs.map((r) => `${r.key}|${r.version ?? ''}`).sort().join(',');
    let hit = this.#ruleEnvs.get(key);
    if (!hit) {
      hit = this.deps.rules(this.tx, this.ws, exprs);
      this.#ruleEnvs.set(key, hit);
    }
    return hit;
  }

  ruleError(what: string): void {
    this.deps.logger.warn(`${what} calls a rule that could not run; treated as not passing`);
  }

  plan(tableId: string): Promise<RowMatchPlan> {
    let hit = this.#plans.get(tableId);
    if (!hit) {
      hit = this.#loadPlan(tableId);
      this.#plans.set(tableId, hit);
    }
    return hit;
  }

  async #loadPlan(tableId: string): Promise<RowMatchPlan> {
    const { tx, ws } = this;
    this.#maxDepth ??= tx.selectFrom('workspaces').select('max_invoke_depth').where('id', '=', ws).executeTakeFirstOrThrow().then((r) => r.max_invoke_depth);
    const invokers = await sql<{ id: string; workflow_id: string; kind: RowInvokerKind; config: unknown }>`
      select i.id, i.workflow_id, i.kind, i.config
      from public.invokers i
      join public.workflows w on w.workspace_id = i.workspace_id and w.id = i.workflow_id
      where i.workspace_id = ${ws}::uuid and i.table_id = ${tableId}::uuid and i.enabled
        and i.kind in ('row_created', 'row_updated', 'inflow_event')
        and w.archived_at is null and w.published_version_id is not null
      order by i.created_at, i.id`.execute(tx);
    const bindings = await sql<{ workflow_id: string; status_column_id: string; restart_policy: 'never' | 'when_final'; start_condition: unknown }>`
      select tw.workflow_id, tw.status_column_id, tw.restart_policy, tw.start_condition
      from public.table_workflows tw
      join public.workflows w on w.workspace_id = tw.workspace_id and w.id = tw.workflow_id
      where tw.workspace_id = ${ws}::uuid and tw.table_id = ${tableId}::uuid and tw.start_policy = 'on_condition'
        and w.archived_at is null and w.published_version_id is not null
      order by tw.created_at, tw.id`.execute(tx);
    return {
      maxDepth: await this.#maxDepth,
      invokers: invokers.rows.map((r) => ({ id: r.id, workflowId: r.workflow_id, kind: r.kind, config: isObject(r.config) ? r.config : {} })),
      bindings: bindings.rows.map((r) => ({ workflowId: r.workflow_id, statusColumnId: r.status_column_id, restartPolicy: r.restart_policy, startCondition: r.start_condition })),
    };
  }

  workflowOfRun(runId: string): Promise<string | null> {
    let hit = this.#runs.get(runId);
    if (!hit) {
      hit = isUuid(runId)
        ? this.tx.selectFrom('workflow_runs').select('workflow_id').where('workspace_id', '=', this.ws).where('id', '=', runId).executeTakeFirst().then((r) => r?.workflow_id ?? null)
        : Promise.resolve(null);
      this.#runs.set(runId, hit);
    }
    return hit;
  }

  syncOf(syncRunId: string): Promise<string | null> {
    let hit = this.#syncs.get(syncRunId);
    if (!hit) {
      hit = isUuid(syncRunId)
        ? this.tx.selectFrom('inflow_runs').select('sync_id').where('workspace_id', '=', this.ws).where('id', '=', syncRunId).executeTakeFirst().then((r) => r?.sync_id ?? null)
        : Promise.resolve(null);
      this.#syncs.set(syncRunId, hit);
    }
    return hit;
  }

  refuse(p: RowEventPayload, reason: string): void {
    this.deps.logger.warn(`row event on table ${p.tableId} row ${p.rowId} not fanned out: ${reason}`);
  }

  /** The payload every invoke job of a row match carries. */
  protected invokePayload(m: InvokeMatch, eventId: string): Record<string, unknown> {
    return { invokerId: m.invoker.id, payload: m.payload, eventId };
  }

  /**
   * `on_condition`: the binding's workflow starts on the row when `restart_policy` allows (no running run on the row and status
   * column; `never` also refuses a row that ever had one). Start checks that refuse make a `start_refused` event, never an error.
   * The starter is the event's actor. The start sits in a savepoint: an expected failure (the workflow cannot start, the row
   * needs input) is logged and leaves the rest of the delivery alone.
   */
  async start(m: StartMatch): Promise<void> {
    const { tx, ws, ctx, deps } = this;
    const { binding, event: p } = m;
    const prev = await tx
      .selectFrom('workflow_runs')
      .select('status')
      .where('workspace_id', '=', ws)
      .where('table_id', '=', p.tableId)
      .where('row_id', '=', p.rowId)
      .where('status_column_id', '=', binding.statusColumnId)
      .execute();
    if (prev.some((r) => r.status === 'running')) return;
    if (binding.restartPolicy === 'never' && prev.length > 0) return;

    const tenant: TenantContext = { workspaceId: ws, requestId: ctx.requestId, actor: { kind: 'system', userId: null, roles: [], attributes: {} } };
    const parent = p.runId !== null && p.rootRunId !== null ? { runId: p.runId, rootRunId: p.rootRunId, depth: p.depth } : undefined;
    await sql`savepoint wb_on_condition`.execute(tx);
    const mark = afterCommitMark(tx);
    try {
      const out = await deps.starts.startInTx(tx, tenant, {
        workflowId: binding.workflowId,
        input: {},
        rowRef: { tableId: p.tableId, rowId: p.rowId },
        startedBy: p.actorId,
        automatic: true,
        onChecksFailed: 'event',
        eventSource: 'row',
        refusedEventId: derivedUuid(`${this.messageKey}:refused:${binding.workflowId}:${p.rowId}`),
        ...(parent ? { parent } : { depth: p.depth + 1 }),
      });
      await sql`release savepoint wb_on_condition`.execute(tx);
      if (out.run && !out.replayed) {
        const run = out.run;
        const fired = out.fired;
        afterCommit(tx, async () => {
          await deps.move.notifyAfterCommit(ws, run.id);
          await deps.starts.runAutomaticTransitions(tenant, run, fired).catch((e: unknown) => deps.logger.warn(`automatic transitions of run ${run.id} failed: ${e instanceof Error ? e.message : String(e)}`));
        });
      }
    } catch (err) {
      if (!(err instanceof PlatformError)) throw err;
      await sql`rollback to savepoint wb_on_condition`.execute(tx);
      afterCommitRollbackTo(tx, mark);
      deps.logger.warn(`on_condition start of workflow ${binding.workflowId} on row ${p.rowId} not started: ${err.code}: ${err.message}`);
    }
  }
}

interface ConsumerDeps {
  logger: Logger;
  catalog: TableCatalog;
  starts: StartRunService;
  move: RunMove;
  jobs: EngineJobsService;
  rules?: RuleEnvLoader;
}

/** `row.created` / `row.updated`: one row, one message; every match is an `events` row and an `invoke` job. */
class RowMessageSink extends BaseSink implements RowMatchSink {
  constructor(
    tx: Transaction<DB>,
    ws: string,
    ctx: JobContext,
    deps: ConsumerDeps,
    private readonly kind: 'row.created' | 'row.updated',
    private readonly idempotencyKey: string,
  ) {
    super(tx, ws, ctx, deps, idempotencyKey);
  }

  kindOf(): 'row.created' | 'row.updated' {
    return this.kind;
  }

  async row(p: RowEventPayload): Promise<Record<string, CellValue> | null> {
    const table = await this.deps.catalog.load(this.tx, p.tableId, { workspaceId: this.ws });
    const rec = (await selectRowById(table, p.rowId).execute(this.tx)).rows[0];
    if (!rec || rec.archived_at !== null) return null;
    return fullView(table, rec).values as Record<string, CellValue>;
  }

  async invoke(m: InvokeMatch): Promise<void> {
    const { tx, ws } = this;
    const p = m.event;
    const eventId = derivedUuid(`${this.idempotencyKey}:${m.invoker.id}`);
    await sql`
      insert into public.events (workspace_id, id, source, type, run_id, root_run_id, depth, table_id, row_id, origin, payload, trace_id)
      values (${ws}::uuid, ${eventId}::uuid, 'row', ${m.invoker.kind}, ${p.runId}::uuid, ${p.rootRunId}::uuid, ${p.depth + 1}, ${p.tableId}::uuid, ${p.rowId}::uuid,
              ${JSON.stringify({ invokerId: m.invoker.id, origin: p.origin, actorId: p.actorId, syncRunId: p.syncRunId })}::jsonb, ${JSON.stringify(m.payload)}::jsonb,
              ${traceIdOf(tx)}::uuid)
      on conflict (workspace_id, id) do nothing`.execute(tx);
    // the event is a step of the trace; the row that raised it is findable from there ("caused by" on the row's page)
    const parent = traceOf(tx)?.causedBy ?? null;
    await linkStep(tx, ws, { kind: 'event', id: eventId }, `invoker:${m.invoker.id}`);
    await linkStep(tx, ws, { kind: 'row', id: p.rowId, tableId: p.tableId }, `invoker:${m.invoker.id}`, { kind: 'event', id: eventId });
    setCausedBy(tx, { kind: 'event', id: eventId });
    await this.deps.jobs.queue(tx, {
      workspaceId: ws,
      kind: 'invoke',
      idempotencyKey: `${eventId}:${m.invoker.id}`,
      payload: this.invokePayload(m, eventId),
      eventId,
      ...(p.runId !== null ? { runId: p.runId } : {}),
      rootRunId: p.rootRunId,
      depth: p.depth + 1,
    });
    setCausedBy(tx, parent); // the next match is a sibling, not a child of this event
  }
}

/** `rows.upserted`: the rows and their newest history come from two queries; the page's matches are queued in one batch. */
class RowPageSink extends BaseSink implements RowMatchSink {
  readonly matches: InvokeMatch[] = [];
  started = 0;
  readonly #values = new Map<string, Record<string, CellValue>>();
  readonly #kinds = new Map<string, 'row.created' | 'row.updated'>();

  constructor(tx: Transaction<DB>, ws: string, ctx: JobContext, deps: ConsumerDeps, messageKey: string) {
    super(tx, ws, ctx, deps, messageKey);
  }

  setRow(rowId: string, kind: 'row.created' | 'row.updated', values: Record<string, CellValue>): void {
    this.#kinds.set(rowId, kind);
    this.#values.set(rowId, values);
  }

  kindOf(p: RowEventPayload): 'row.created' | 'row.updated' {
    return this.#kinds.get(p.rowId) ?? 'row.updated';
  }

  async row(p: RowEventPayload): Promise<Record<string, CellValue> | null> {
    return this.#values.get(p.rowId) ?? null;
  }

  async invoke(m: InvokeMatch): Promise<void> {
    this.matches.push(m);
  }

  override async start(m: StartMatch): Promise<void> {
    this.started++;
    await super.start(m);
  }
}

@Injectable()
export class RowEventsConsumer implements OnModuleInit {
  readonly #logger = new Logger(RowEventsConsumer.name);
  readonly #rules: RuleEnvLoader | undefined;

  constructor(
    private readonly bus: EventBus,
    private readonly catalog: TableCatalog,
    private readonly starts: StartRunService,
    private readonly move: RunMove,
    private readonly engineJobs: EngineJobsService,
    private readonly jobsService: JobsService,
    @Optional() resolver?: RuleResolver,
    @Optional() rules?: RulesService,
  ) {
    this.#rules = resolver && rules ? makeRuleEnvLoader(resolver, rules) : undefined;
  }

  onModuleInit(): void {
    for (const kind of ['row.created', 'row.updated'] as const) {
      this.bus.subscribe(kind, (msg, ctx) => this.onRow(kind, msg.workspaceId, msg.idempotencyKey, msg.payload, ctx), { subscriber: 'engine.initiators' });
    }
    this.bus.subscribe('rows.upserted', (msg, ctx) => this.onPage(msg.workspaceId, msg.idempotencyKey, msg.jobId, msg.payload, ctx), { subscriber: 'engine.initiators' });
  }

  get #deps(): ConsumerDeps {
    return { logger: this.#logger, catalog: this.catalog, starts: this.starts, move: this.move, jobs: this.engineJobs, ...(this.#rules ? { rules: this.#rules } : {}) };
  }

  /** Task 15: `row.created` and `row.updated`. */
  async onRow(kind: 'row.created' | 'row.updated', ws: string, idempotencyKey: string, payload: unknown, ctx: JobContext): Promise<void> {
    const parsed = RowEventPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      this.#logger.warn(`${kind} ${idempotencyKey}: malformed payload, dropped`);
      return;
    }
    const sink = new RowMessageSink(ctx.tx, ws, ctx, this.#deps, kind, idempotencyKey);
    await matchRowEvent(ctx.tx, parsed.data, sink);
  }

  /**
   * Task 15b (Rev 7 H8): one `rows.upserted` message. Two queries for the whole page (the rows, and each row's newest history
   * entry no later than the message), a `RowEventPayload` rebuilt per row, the shared matcher, then ONE `events` row for the
   * message and one batch of `invoke` jobs. Capacity is asserted first: a paused workspace leaves the message pending
   * (`RetryLaterError`, the EventBus keeps it), and the job keys make the retry idempotent.
   */
  async onPage(ws: string, idempotencyKey: string, _jobId: string, payload: unknown, ctx: JobContext): Promise<void> {
    const parsed = RowsUpsertedPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      this.#logger.warn(`rows.upserted ${idempotencyKey}: malformed payload, dropped`);
      return;
    }
    const page = parsed.data;
    const { tx } = ctx;
    const sink = new RowPageSink(tx, ws, ctx, this.#deps, idempotencyKey);
    const plan = await sink.plan(page.tableId);
    if (plan.invokers.length === 0 && plan.bindings.length === 0) return;
    if (page.depth + 1 > plan.maxDepth) {
      this.#logger.warn(`rows.upserted ${idempotencyKey} on table ${page.tableId} not fanned out: chain depth ${page.depth + 1} exceeds max_invoke_depth ${plan.maxDepth}`);
      return;
    }
    await this.jobsService.assertCapacity(ws, { producer: 'engine' });

    const rowIds = page.rowIds.filter(isUuid);
    if (rowIds.length === 0) return;
    const table = await this.catalog.load(tx, page.tableId, { workspaceId: ws });
    const { rel, guard } = tableRef(table);
    // the page's own write: its transaction's timestamp. `row_history.created_at` and an inserted row's `created_at` are `now()`,
    // i.e. exactly this value for everything the page's transaction wrote, and never for another transaction's edits.
    if (!page.txAt) {
      this.#logger.warn(`rows.upserted ${idempotencyKey}: no txAt, cannot tell this page's writes from others, dropped`);
      return;
    }
    const recs = (await sql<Record<string, unknown>>`select *, (created_at = ${page.txAt}::timestamptz) as wb_created_here from ${rel} where ${guard} and id = any(${rowIds}::uuid[])`.execute(tx)).rows;
    const history = (
      await sql<{ row_id: string; changes: unknown; run_id: string | null }>`
        select row_id, changes, run_id
        from public.row_history
        where workspace_id = ${ws}::uuid and table_id = ${page.tableId}::uuid and row_id = any(${rowIds}::uuid[])
          and created_at = ${page.txAt}::timestamptz
        order by created_at, id`.execute(tx)
    ).rows;
    const historyOf = new Map<string, { changes: HistoryChange[]; runId: string | null }>();
    for (const h of history) {
      const entry = historyOf.get(h.row_id) ?? { changes: [], runId: null };
      for (const c of Array.isArray(h.changes) ? (h.changes as HistoryChange[]) : []) {
        if (!isObject(c) || typeof c.column !== 'string' || c.column === '_archived') continue;
        const seen = entry.changes.find((x) => x.column === c.column);
        if (seen) seen.new = c.new; // written twice in the transaction: the first old value, the last new one
        else entry.changes.push({ column: c.column, old: c.old, new: c.new });
      }
      entry.runId = h.run_id ?? entry.runId;
      historyOf.set(h.row_id, entry);
    }

    const events: RowEventPayload[] = [];
    for (const rec of recs) {
      if (rec.archived_at !== null) continue;
      const id = String(rec.id);
      const h = historyOf.get(id);
      const changes = h?.changes ?? [];
      // created by this page's transaction (not merely "at version 1": an unchanged row at version 1 was created earlier)
      const created = rec.wb_created_here === true;
      if (!created && changes.length === 0) continue; // this page did not change the row: nothing to react to
      const values = fullView(table, rec).values as Record<string, CellValue>;
      sink.setRow(id, created ? 'row.created' : 'row.updated', values);
      events.push({
        tableId: page.tableId,
        rowId: id,
        origin: page.origin,
        actorId: page.actorId,
        runId: h?.runId ?? page.runId,
        syncRunId: page.syncRunId,
        depth: page.depth,
        rootRunId: page.rootRunId,
        changedColumns: changes.map((c) => c.column),
        ...(created ? {} : { previous: Object.fromEntries(changes.map((c) => [c.column, c.old as CellValue])) }),
      });
    }
    for (const e of events) await matchRowEvent(tx, e, sink);
    if (sink.matches.length === 0 && sink.started === 0) return;

    // one events row for the message, keyed by its idempotency key (the id is derived from it)
    const eventId = derivedUuid(idempotencyKey);
    await sql`
      insert into public.events (workspace_id, id, source, type, run_id, root_run_id, depth, table_id, origin, payload, trace_id)
      values (${ws}::uuid, ${eventId}::uuid, 'row', 'rows.upserted', ${page.runId}::uuid, ${page.rootRunId}::uuid, ${page.depth + 1}, ${page.tableId}::uuid,
              ${JSON.stringify({ origin: page.origin, actorId: page.actorId, syncRunId: page.syncRunId })}::jsonb, ${JSON.stringify({ tableId: page.tableId, count: page.rowIds.length })}::jsonb,
              ${traceIdOf(tx)}::uuid)
      on conflict (workspace_id, id) do nothing`.execute(tx);
    // per page, not per row (spec §6.5)
    await linkStep(tx, ws, { kind: 'event', id: eventId }, 'rows.upserted', page.syncRunId && isUuid(page.syncRunId) ? { kind: 'inflow_run', id: page.syncRunId } : undefined);
    setCausedBy(tx, { kind: 'event', id: eventId });
    const specs: JobSpec[] = sink.matches.map((m) => ({
      workspaceId: ws,
      kind: 'invoke',
      idempotencyKey: `${eventId}:${m.event.rowId}:${m.invoker.id}`,
      payload: { invokerId: m.invoker.id, payload: m.payload, eventId },
      eventId,
      ...(m.event.runId !== null ? { runId: m.event.runId } : {}),
      rootRunId: m.event.rootRunId,
      depth: m.event.depth + 1,
    }));
    await this.engineJobs.queueMany(tx, specs);
  }
}
