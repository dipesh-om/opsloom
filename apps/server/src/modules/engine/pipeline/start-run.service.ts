import { adoptTrace, traceOf } from '../../../db/trace-binding';
import { txNow } from '../tx-now';
import { addTraceKeys, linkStep } from '../../../db/trace-links';
import { Injectable, Logger } from '@nestjs/common';
import { OPTION_LABELS_KEY, resolvePath } from '@wb/forms/logic';
import { type CellValue, type CheckFailure, type CommitEffect, isUuid, type NamedCheck, type PipelineStepResult, type RowDTO, type RowValuesInput, type RunDTO, type TableMeta, uuidv7, validate } from '@wb/types';
import { readsUnmanagedOtherTable } from '../start-check-reads';
import { sql, type Transaction } from 'kysely';
import { notFound, PlatformError } from '../../../common/errors';
import type { Actor, TenantContext } from '../../../common/request-context';
import { DbService, inTransaction } from '../../../db/db.service';
import { afterCommitMark, afterCommitRollbackTo } from '../../../db/after-commit';
import { isPgError } from '../../../db/pg-errors';
import type { DB } from '../../../db/schema.generated';
import { AccessService } from '../../access/access.service';
import { IdempotencyService } from '../../idempotency/idempotency.service';
import { RowWriter } from '../../rows/row-writer';
import { FormsService } from '../../forms/forms.service';
import { lockDropFor, lockedAccessFor } from '../../rows/row-lock-hidden';
import { locksFor } from '../../access/workflow-access.service';
import { toRowDTO } from '../../rows/row-mapper';
import { TableCatalog } from '../../tables/table-catalog';
import { invalidDefinition } from '../graph-check';
import { PipelineService } from './pipeline.service';
import { GraphRepo } from '../graph.repo';
import { closeStartChain, enterStartChain, type EffectChain, type EffectScope, newChain, evaluateEffects } from './effects/commit-effects';
import { lockRuns, lockSet, planTargets, readRow, type TargetRef, type TemplateFacts } from './effects/effects-plan';
import { START_KEY } from './effects/effects-validate';
import { RunMove, type RunRow, type StateRow } from './run-move';
import { RunSequence } from './run-sequence';
import { RunsService } from './runs.service';
import { checksFailed, evaluateStartChecks, startCheckSteps } from './start-checks';
import { seesLess } from './stages/checks.stage';
import { selectRowById } from '../row-sql';
import { isObject } from '../../../common/is-object';

/** What a start needs (02 Track D Task 7). Task 7b adds `job` (engine starts dedupe on `jobs.idempotency_key`). */
export interface StartSpec {
  workflowId: string;
  input: Record<string, unknown>;
  rowRef?: { tableId: string; rowId: string };
  createRow?: RowValuesInput;
  /**
   * Who `createRow` is written as. Default (user starts): the caller, origin `'ui'`. `'workflow'` (Task 8, an invoker's
   * `create_row_and_start`): the workflow's service identity, origin `'workflow'` (Human Q7: full data access within
   * its own workspace, every write audited with the workflow as actor); the row event carries the chain's depth and root.
   */
  createRowAs?: 'workflow';
  startedBy: string | null;
  invokerId?: string;
  /** The run that started this one (an invoker job's chain): the new run is at `depth + 1` under the same root. */
  parent?: { runId: string; rootRunId: string; depth: number };
  /** The bound route names the status column; a workflow bound to another column of the table is `404`. */
  statusColumnId?: string;
  /**
   * (Rev 7b F4) Invoker and job starts pass their `jobs` row: a redelivered start returns the run it already started
   * (`jobs.result.runId`) instead of starting a second one. No `request_idempotency` row is written for jobs.
   * Call it from a three-phase `perform` (no transaction open) or through `startInTx`. The handler's or `finish`'s result
   * must include `runId` (N's driver overwrites `jobs.result` on success).
   */
  job?: { id: string; idempotencyKey: string };
  /** The depth of a run with no `parent` (default 0): an invoke job's chain floor (Rev 8 B1). A `parent` decides otherwise. */
  depth?: number;
  /**
   * (Task 12b) An engine-initiated start (the `on_create` hook, `on_condition`): the workflow's own configuration starts it, so
   * neither start access nor edit access on the row is asked, and a user's manual `config.defaults` do not apply.
   */
  automatic?: boolean;
  /**
   * (Task 12b) What a blocking start check does. `'throw'` (default; manual starts, the bound start endpoint, the `on_create`
   * hook): `422 checks_failed {failures}`, nothing is written. `'event'` (invoker, job and `on_condition` starts): the
   * start writes an `events` row (`type 'start_refused'`, payload `{workflowId, failures}`) and answers `{refused}` without a
   * run; a `create_row_and_start` row of the same attempt is not kept.
   */
  onChecksFailed?: 'throw' | 'event';
  /**
   * (Review S7) The `events.source` a `start_refused` event records: what started this start (`'emitter'`, `'row'`, `'inflow'`,
   * `'timer'`, `'webhook'`: the `events.source` check). Default: `'row'` when a row exists, else `'webhook'`.
   */
  eventSource?: 'emitter' | 'row' | 'inflow' | 'timer' | 'webhook';
  /** The id of the `start_refused` event a refusal writes (a redelivered caller passes the same one; the insert then adds nothing). Default: a fresh id. */
  refusedEventId?: string;
  /**
   * (Task 12b review B1) `rowRef` names a row that THIS transaction inserted and has not committed (the `on_create` hook): a
   * function start check runs on its own connection and cannot see it, so its env gets no `row` (the rule checks still read
   * the inserted values: `root.row`). A `createRow` start is the same by construction.
   */
  rowCreatedInTx?: boolean;
  /**
   * (Task 12b review B2) The effect chain of the start effect / transition effect whose `create_row` fired the `on_create` hook
   * that starts this run (set by the hook from the tx-keyed active chain): this start's effects count against the same 10
   * effects, fire depth and cycle guard.
   */
  parentChain?: EffectChain;
  /** (Rev 7 H6) The request's `Idempotency-Key` (user starts on `@Idempotent` routes): bound in the start transaction. */
  idempotencyKey?: string | null;
}

/** A start that a blocking start check turned away (`onChecksFailed: 'event'`): the `start_refused` event that says so. */
export interface StartRefusal {
  failures: CheckFailure[];
  eventId: string;
}

export type StartOutcome = { run: RunDTO; refused?: undefined } | { refused: StartRefusal; run?: undefined };

/** `startInTx`'s answer: `fired` are the runs moved by the start effects (the caller drives their automatic transitions after its commit). */
type Started = { run: RunDTO; refused?: undefined; fired: string[] } | { run?: undefined; refused: StartRefusal; fired: string[] };
export type StartResult = Started & { replayed: boolean };

// While the engine creates a row for workflow W itself (`createRow`), W's own `on_create` binding must not start W again
// from the row-create hook: the start that is creating the row is the start.
const SUPPRESSED = new WeakMap<object, Set<string>>();
export function onCreateSuppressed(tx: Transaction<DB>, workflowId: string): boolean {
  return SUPPRESSED.get(tx)?.has(workflowId) ?? false;
}

/** The row's values plus its own id (the view start effects render against), or null when the row is gone. */
async function rowWithId(tx: Parameters<typeof readRow>[0], table: Parameters<typeof readRow>[1], rowId: string): Promise<Record<string, CellValue> | null> {
  const read = await readRow(tx, table, rowId);
  return read ? { ...read.values, id: rowId } : null;
}
const invalid = (message: string): PlatformError => new PlatformError('validation_failed', message);
const RUNNING_UNIQUE = 'workflow_runs_one_running_per_status';

/**
 * `workflow_runs.correlation_key` of a value (Task 7 note 3): strings as they are, objects `JSON.stringify`, the rest
 * `String(v)`; null, undefined and '' have no key. Signal matching (Task 8) uses this same function.
 */
/** The run's correlation key from the workflow's `correlation_path` (shared with run adoption, CE-M2); `null` when nothing is there. */
export function correlationKeyFor(path: string | null, rowValues: Record<string, unknown> | null, input: Record<string, unknown>): string | null {
  if (path === null || path.trim() === '') return null;
  const p = path.trim().replace(/^\$\./, '');
  const v = p.startsWith('row.') ? resolvePath({ row: rowValues ?? {} }, p) : resolvePath({ input }, p.startsWith('input.') ? p : `input.${p}`);
  return correlationString(v);
}

export function correlationString(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  return typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v as CellValue) : String(v);
}


/**
 * Starts runs (Task 7). A user start runs in `withTenant`; an invoker or job start (`startedBy: null`, Task 8) runs the
 * same steps in `withWorker`. The run, its status column write and its start history commit together; the automatic
 * transitions (Task 12) and `run_changed` follow the commit.
 */
@Injectable()
export class StartRunService {
  readonly #logger = new Logger(StartRunService.name);

  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    private readonly access: AccessService,
    private readonly rows: RowWriter,
    private readonly move: RunMove,
    private readonly runs: RunsService,
    private readonly idempotency: IdempotencyService,
    private readonly sequence: RunSequence,
    private readonly forms: FormsService,
    private readonly pipeline: PipelineService,
    private readonly graphs: GraphRepo,
  ) {}

  async start(ctx: TenantContext, s: StartSpec): Promise<RunDTO> {
    const out = await this.startOrRefuse(ctx, s);
    // `onChecksFailed: 'event'` callers want the refusal itself (`startOrRefuse`); here it is the error a user would have got
    if (out.refused) throw checksFailed(out.refused.failures);
    return out.run;
  }

  /**
   * `start` for callers that choose `onChecksFailed: 'event'` (invoker and job starts): a run, or the refusal with the
   * `start_refused` event that records it. Any other failure still throws.
   */
  async startOrRefuse(ctx: TenantContext, s: StartSpec): Promise<StartOutcome> {
    // a job start opens its own connection and locks the job's ledger row, which a single-phase job transaction already holds:
    // that would wait on itself (Postgres cannot see it as a deadlock). Job starts belong in `perform` (no transaction) or `startInTx`.
    if (s.job && inTransaction()) throw new PlatformError('internal', 'A job start inside a transaction: call it from perform, or use startInTx');
    let replayed = false;
    let fired: string[] = [];
    // the callback returns the RunDTO itself: it is what `IdempotencyService.bind` stores (and every replay answers)
    const inTx = async (tx: Transaction<DB>): Promise<RunDTO | { refused: StartRefusal }> => {
      // (Rev 7b F4) bind first: the stored 201 RunDTO commits with the run; a rollback leaves no key behind
      if (ctx.actor.kind === 'user') await this.idempotency.bind(tx, ctx, s.idempotencyKey ?? null);
      const r = await this.#startOnce(tx, ctx, s);
      replayed = r.replayed;
      fired = r.fired;
      return r.refused ? { refused: r.refused } : r.run;
    };
    const out = await (ctx.actor.kind === 'user' ? this.db.withTenant(ctx, inTx) : this.db.withWorker(ctx.workspaceId, ctx.requestId, inTx));
    if ('refused' in out) return out;
    const run = out;
    // a job replay re-drives the post-commit work too: the first delivery may have died between its commit and here.
    // `notifyAfterCommit` is best-effort and safe to repeat; `runAutomaticTransitions` is idempotent.
    if (!replayed || s.job) {
      await this.move.notifyAfterCommit(ctx.workspaceId, run.id);
      // the run is started and committed: a failing automatic transition must not turn the start into an error
      await this.runAutomaticTransitions(ctx, run, fired).catch((e: unknown) => this.#logger.warn(`automatic transitions of run ${run.id} failed: ${e instanceof Error ? e.message : String(e)}`));
    }
    return { run };
  }

  /** The workflow bound to (table, status column) — `404` when the table has no such binding. */
  async workflowOfStatusColumn(ctx: TenantContext, tableId: string, statusColumnId: string): Promise<string> {
    if (!isUuid(statusColumnId)) throw notFound();
    const b = await this.db.withTenant(ctx, (tx) =>
      tx
        .selectFrom('table_workflows')
        .select('workflow_id')
        .where('workspace_id', '=', ctx.workspaceId)
        .where('table_id', '=', tableId.toLowerCase())
        .where('status_column_id', '=', statusColumnId.toLowerCase())
        .executeTakeFirst(),
    );
    if (!b) throw notFound();
    return b.workflow_id;
  }

  /**
   * The new run's automatic transitions (`PipelineService.runAutomatic`: after the commit, each hop in its own transaction).
   * Callers of `startInTx` (Task 12b's `on_create` hook) call it after THEIR commit, and only when `replayed` is false.
   *
   * Idempotent, because a job replay (`start` with `s.job` that finds its run already started) calls it again: every hop reads
   * the run's current state and commits under its `lock_version`, and `row_changed` / `run_not_running` mean "someone got there
   * first" and are swallowed.
   */
  async runAutomaticTransitions(ctx: TenantContext, run: RunDTO, fired: string[] = []): Promise<void> {
    // (Review S6) the run's own chain: a child run (depth > 0) counts its fired generations from its depth, not from 0
    const r = await this.db.withWorker(ctx.workspaceId, ctx.requestId, (tx) =>
      tx.selectFrom('workflow_runs').select(['depth', 'root_run_id']).where('workspace_id', '=', ctx.workspaceId).where('id', '=', run.id).executeTakeFirst(),
    );
    await this.pipeline.runAutomatic(ctx, run.id, r ? { depth: r.depth, rootRunId: r.root_run_id ?? run.id } : undefined, fired);
  }

  /**
   * The whole start in the caller's transaction (no notification, no automatic transitions). `replayed` is true when
   * `s.job` had already started this run: the caller must then skip its own post-commit work. `fired` are the runs the
   * start effects moved (the caller drives them after its commit, with the new run).
   */
  async startInTx(tx: Transaction<DB>, ctx: TenantContext, s: StartSpec): Promise<StartResult> {
    return this.#startOnce(tx, ctx, s);
  }

  /**
   * (Rev 7b F4) With `s.job`: lock the `jobs` row by `(workspace_id, idempotency_key)`; a recorded `result.runId` is the
   * replay (nothing started), a recorded `result.refused` the replay of a refusal, otherwise the run starts (or is refused)
   * and `jobs.result` commits with it.
   */
  async #startOnce(tx: Transaction<DB>, ctx: TenantContext, s: StartSpec): Promise<StartResult> {
    if (!s.job) return { ...(await this.#start(tx, ctx, s)), replayed: false };
    const job = await tx
      .selectFrom('jobs')
      .select(['id', 'result'])
      .where('workspace_id', '=', ctx.workspaceId)
      .where('idempotency_key', '=', s.job.idempotencyKey)
      .where('id', '=', s.job.id)
      .forUpdate()
      .executeTakeFirst();
    if (!job) throw new PlatformError('internal', 'The job of this start is not in the ledger');
    // (tracing) this start runs on its own connection: the run and what it writes join the job's trace (the job is their parent)
    const jobTrace = (await sql<{ trace_id: string | null }>`select trace_id from public.jobs where workspace_id = ${ctx.workspaceId}::uuid and id = ${job.id}::uuid`.execute(tx)).rows[0]?.trace_id;
    if (jobTrace && traceOf(tx)?.traceId !== jobTrace) await adoptTrace(tx, { traceId: jobTrace, causedBy: { kind: 'job', id: job.id } });
    const prior = isObject(job.result) && typeof job.result.runId === 'string' ? job.result.runId : null;
    if (prior !== null) return { run: await this.runs.dto(tx, ctx.workspaceId, prior), replayed: true, fired: [] };
    if (isObject(job.result) && job.result.refused === true) {
      return { refused: { failures: (Array.isArray(job.result.failures) ? job.result.failures : []) as CheckFailure[], eventId: String(job.result.eventId ?? '') }, replayed: true, fired: [] };
    }
    const out = await this.#start(tx, ctx, s);
    const result = out.refused ? { refused: true, eventId: out.refused.eventId, failures: out.refused.failures } : { runId: out.run.id };
    await tx
      .updateTable('jobs')
      .set({ result: sql<string>`cast(${JSON.stringify(result)} as jsonb)` })
      .where('workspace_id', '=', ctx.workspaceId)
      .where('id', '=', job.id)
      .execute();
    return { ...out, replayed: false };
  }

  async #start(tx: Transaction<DB>, ctx: TenantContext, s: StartSpec): Promise<Started> {
    const ws = ctx.workspaceId;
    if (!isUuid(s.workflowId)) throw notFound();
    // A bound start writes the row's status later, which takes the table's SHARED advisory lock (`row-writer`); the run insert before it already holds
    // a `key share` on the `data_tables` row. A column rename takes that advisory lock exclusively first and then `data_tables` `for update`, so that
    // order was a 40P01 cycle. Take the table lock here, before any row lock of the start (table advisory lock, then the `workflows` row: the order
    // of the lifecycle writers too). Re-entrant, so the row writer's own take is free.
    const bound = await tx.selectFrom('table_workflows').select('table_id').where('workspace_id', '=', ws).where('workflow_id', '=', s.workflowId.toLowerCase()).executeTakeFirst();
    if (bound) await sql`select pg_advisory_xact_lock_shared(hashtextextended(${bound.table_id}::text, 0))`.execute(tx);
    const wf = await tx
      .selectFrom('workflows')
      .select(['id', 'key', 'name', 'correlation_path', 'published_version_id', 'archived_at'])
      .where('workspace_id', '=', ws)
      .where('id', '=', s.workflowId.toLowerCase())
      // LIM-UNPUBLISH-T5 (spec §6.1): `for key share`, so publish / unpublish (`for update` on this row, taken last in their lock order) and a start
      // exclude each other: the pointer read here cannot change before the run insert, and the lifecycle writer's open-run count sees this run.
      // No advisory lock (a start must never wait for a lifecycle writer's lock), and it never conflicts with the writers' `for no key update` on versions.
      .forKeyShare()
      .executeTakeFirst();
    if (!wf) throw notFound();
    if (wf.archived_at !== null) throw new PlatformError('cannot_start', `Workflow '${wf.name}' is archived`);
    if (wf.published_version_id === null) throw new PlatformError('cannot_start', `Workflow '${wf.name}' has no published version yet`);
    const version = await tx
      .selectFrom('workflow_versions')
      .select(['id', 'input_schema', 'start_form_version_id', 'start_checks', 'start_effects'])
      .where('workspace_id', '=', ws)
      .where('id', '=', wf.published_version_id)
      .executeTakeFirstOrThrow();
    const initial = await tx
      .selectFrom('states')
      .selectAll()
      .where('workspace_id', '=', ws)
      .where('version_id', '=', version.id)
      .where('kind', '=', 'initial')
      .executeTakeFirst();
    if (!initial) throw new PlatformError('cannot_start', `Workflow '${wf.name}' has no initial state`);
    const binding = await tx
      .selectFrom('table_workflows')
      .select(['table_id', 'status_column_id', 'restart_policy', 'start_checks', 'start_effects'])
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', wf.id)
      .executeTakeFirst();

    // ---- where the run lives: a row of the bound table, or nothing
    let table: TableMeta | null = null;
    let statusKey: string | null = null;
    let rowId: string | null = null;
    let row: RowDTO | null = null;
    // every column's real value, for the engine's own purposes (start condition, correlation key); `row` is what the
    // caller may see (form root, user-facing returns)
    let engineValues: Record<string, unknown> | null = null;
    if (binding) {
      if (s.statusColumnId !== undefined && s.statusColumnId.toLowerCase() !== binding.status_column_id) throw notFound();
      if (!s.rowRef && !s.createRow) throw invalid('This workflow is bound to a table: pass rowRef or createRow');
      if (s.rowRef && s.createRow) throw invalid('Pass either rowRef or createRow, not both');
      if (s.rowRef && s.rowRef.tableId.toLowerCase() !== binding.table_id) throw invalid('rowRef is not a row of the table this workflow is bound to');
      table = await this.catalog.load(tx, binding.table_id, { workspaceId: ws });
      statusKey = [...table.columnsByKey.values()].find((c) => c.id === binding.status_column_id)?.key ?? null;
      if (statusKey === null) throw new PlatformError('internal', 'The status column of the binding is gone');
      if (s.rowRef) {
        if (!isUuid(s.rowRef.rowId)) throw notFound();
        rowId = s.rowRef.rowId.toLowerCase();
        // starting writes the row's status: edit on that row (existence stays hidden from those who cannot view it)
        if (ctx.actor.kind === 'user' && !s.automatic) await this.access.assertRow(tx, ctx, table, rowId, 'edit');
        ({ row, all: engineValues } = await this.#readRow(tx, ctx, table, rowId));
      }
    } else if (s.rowRef || s.createRow) {
      throw invalid('This workflow is not bound to a table');
    }

    // ---- the input: manual invoker defaults under it (user starts), access, then the form or the schema
    let input = s.input;
    if (ctx.actor.kind === 'user' && !s.automatic) {
      const defaults = await this.#manualDefaults(tx, ws, wf.id);
      if (defaults) input = { ...defaults, ...input };
    }
    if (!s.automatic) {
      const allowed = await this.access.startAccess(ctx, wf.id, (engineValues ?? s.createRow ?? null) as Record<string, unknown> | null, input, row?.createdBy ?? null);
      if (!allowed.ok) throw new PlatformError(allowed.code ?? 'cannot_start', allowed.message ?? 'You cannot start this workflow.');
    }
    input = await this.#validateInput(ctx, wf, version, input, row);

    // ---- bound: no other run on (row, status column)
    if (binding && table && rowId) {
      await this.#assertNoRunOnRow(tx, ws, table.table.id, rowId, binding.status_column_id, binding.restart_policy);
    }
    const startDepth = s.parent ? s.parent.depth + 1 : (s.depth ?? 0);
    const runId = uuidv7();
    // (Task 12b review B2) refused before any write: deeper than the workspace allows (`max_invoke_depth`), or a start nested in
    // an effect's chain that loops (effect_cycle) or runs too deep (effect_depth)
    if (startDepth > 0) {
      const limit = (await tx.selectFrom('workspaces').select('max_invoke_depth').where('id', '=', ws).executeTakeFirstOrThrow()).max_invoke_depth;
      if (startDepth > limit) {
        throw invalidDefinition([{ level: 'error', code: 'invoke_depth', message: `Chain depth ${startDepth} exceeds the workspace limit of ${limit} (max_invoke_depth). Check for start loops.` }]);
      }
    }
    const startRoot = s.parent?.rootRunId ?? runId;
    const chain = s.parentChain ? enterStartChain(s.parentChain, { depth: startDepth, rootRunId: startRoot }, { workflowId: wf.id, runId }) : null;
    // (Task 12b) an invoker / job start that a start check turns away must leave no row behind: the row it creates is written
    // inside a savepoint that the refusal rolls back
    const refusable = s.onChecksFailed === 'event';
    let savepointMark: number | null = null;
    if (binding && table && s.createRow) {
      if (refusable) {
        await sql`savepoint wb_start`.execute(tx);
        savepointMark = afterCommitMark(tx);
      }
      // W's own `on_create` binding must not start W from the row-create hook of the very row this start creates
      const suppressed = SUPPRESSED.get(tx) ?? new Set<string>();
      SUPPRESSED.set(tx, suppressed);
      const had = suppressed.has(wf.id);
      suppressed.add(wf.id);
      let rowRefusal: CheckFailure[] | null = null;
      let created: RowDTO | null = null;
      try {
        try {
          if (s.createRowAs === 'workflow') {
            const workflowActor: Actor = { kind: 'workflow', userId: null, workflowId: wf.id, roles: [], attributes: {} };
            created = await this.rows.write(tx, table, null, s.createRow, 'workflow', workflowActor, {
              depth: startDepth,
              rootRunId: s.parent?.rootRunId ?? null,
            });
          } else {
            created = await this.rows.write(tx, table, null, s.createRow, 'ui', ctx.actor);
          }
        } catch (err) {
          // (Review S9) ANOTHER workflow's `on_create` start checks refused this very row inside the savepoint: a refused start too
          // (event, nothing kept), not a failure of the job
          if (refusable && err instanceof PlatformError && err.code === 'checks_failed' && isObject(err.details) && Array.isArray(err.details.failures)) rowRefusal = err.details.failures as CheckFailure[];
          else throw err;
        }
      } finally {
        if (!had) suppressed.delete(wf.id);
      }
      if (rowRefusal !== null || created === null) return this.#refuse(tx, ws, wf.id, s, binding !== undefined, table, null, startDepth, rowRefusal ?? [], savepointMark);
      row = created;
      rowId = created.id;
      engineValues = (await this.#readRow(tx, ctx, table, rowId)).all;
    }

    // ---- (Task 12b) start checks, before `run_no` is taken: a bound workflow's are its binding's, a standalone one's its published version's
    const checks = (Array.isArray(binding ? binding.start_checks : version.start_checks) ? (binding ? binding.start_checks : version.start_checks) : []) as unknown as NamedCheck[];
    const effects = (Array.isArray(binding ? binding.start_effects : version.start_effects) ? (binding ? binding.start_effects : version.start_effects) : []) as unknown as CommitEffect[];
    // the starter's roles at this moment, kept on the run for automatic transitions (they run as the system with no roles)
    const startedByRoles = s.startedBy !== null && ctx.actor.kind === 'user' && ctx.actor.userId === s.startedBy ? [...ctx.actor.roles] : [];
    const tChecks = Date.now();
    const evaluated = await evaluateStartChecks(
      ctx,
      checks,
      { row: engineValues as Record<string, CellValue> | null, input, actor: ctx.actor },
      {
        functions: this.pipeline.stageServices.functions,
        ...((s.rowRef && table !== null && (await this.#startReadsPastStarter(tx, ctx, table, statusKey, initial.key, row, engineValues))) ||
        // a start check reads its Function's own tables as the workflow: a table the starter does not manage may hide a cell the function quotes
        (await readsUnmanagedOtherTable(tx, async (id) => (await this.access.effectiveAccessIn(tx, ctx.actor, id)).canManage, ctx.workspaceId, checks, table?.table.id ?? null))
          ? { staticMessage: true }
          : {}),
        workflowKey: wf.key,
        now: await txNow(tx),
        run: { id: runId, state: initial.key, depth: startDepth, startedBy: s.startedBy, startedByRoles, parentRunId: s.parent?.runId ?? null },
        // a row this transaction created cannot be read by a function check (it runs on its own connection)
        ...(s.rowRef && !s.rowCreatedInTx && !s.createRow
          ? { rowRef: { tableId: s.rowRef.tableId.toLowerCase(), rowId: s.rowRef.rowId.toLowerCase() } }
          : row
            ? { pendingRow: { id: row.id, displayId: row.displayId, version: row.version, values: row.values } }
            : {}),
      },
    );
    if (evaluated.failures.length > 0) {
      if (!refusable) throw checksFailed(evaluated.failures);
      return this.#refuse(tx, ws, wf.id, s, binding !== undefined, table, s.rowRef ? rowId : null, startDepth, evaluated.failures, savepointMark);
    }
    if (savepointMark !== null) await sql`release savepoint wb_start`.execute(tx);
    const checkSteps = startCheckSteps(checks, evaluated.warnings, Date.now() - tChecks);

    const runNo = await this.sequence.nextRunNo(tx, ws, wf.id);
    const rootRunId = s.parent?.rootRunId ?? runId;
    const depth = startDepth;
    const correlation = this.#correlationKey(wf.correlation_path, engineValues, input) ?? runId;
    let run: RunRow;
    try {
      run = await tx
        .insertInto('workflow_runs')
        .values({
          workspace_id: ws,
          id: runId,
          run_no: runNo,
          workflow_id: wf.id,
          version_id: version.id,
          status: 'running',
          current_state_id: initial.id,
          context: '{}',
          correlation_key: correlation,
          parent_run_id: s.parent?.runId ?? null,
          root_run_id: rootRunId,
          depth,
          started_by: s.startedBy,
          started_by_roles: startedByRoles,
          table_id: table?.table.id ?? null,
          row_id: rowId,
          status_column_id: binding?.status_column_id ?? null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (err) {
      if (isPgError(err) && err.code === '23505' && err.constraint === RUNNING_UNIQUE) throw new PlatformError('run_exists', 'A run is already active on this row', {});
      throw err;
    }
    // (tracing) the run joins the trace of the action that started it, and is findable by its ref, its correlation key and its record
    await linkStep(tx, ws, { kind: 'run', id: runId }, 'start');
    await addTraceKeys(tx, ws, [
      { kind: 'run', refId: runId },
      ...(correlation !== runId ? [{ kind: 'correlation' as const, localKey: correlation }] : []),
      ...(table && rowId ? [{ kind: 'record' as const, tableId: table.table.id, rowId }] : []),
    ]);

    // ---- (Task 12b, Rev 5a) start effects: plan and lock what they touch before any write of the start (as the commit stage does)
    const effectDeps = { rows: this.rows, move: this.move, catalog: this.catalog, graphs: this.graphs };
    const ownRef: TargetRef | null = table && rowId ? { tableId: table.table.id, rowId } : null;
    const factsOf = async (runRow: RunRow): Promise<TemplateFacts> => ({
      ws,
      run: runRow,
      workflowKey: wf.key,
      transition: { key: START_KEY, name: 'Start' },
      fromKey: '',
      toKey: initial.key,
      table,
      rowId,
      // with the row's own id, as commit effects get it, so a start effect's `{{row.id}}` links back to the row (validation types it so)
      row: table && rowId ? await rowWithId(tx, table, rowId) : null,
      input,
      calls: {},
      now: await txNow(tx),
      actor: ctx.actor,
    });
    if (effects.length > 0) {
      const plan = await planTargets(tx, effectDeps, await factsOf(run), effects);
      const refs = lockSet(ownRef, plan);
      if (refs.length > 0) await this.rows.lockRows(tx, refs);
      if (plan.runIds.length > 0) await lockRuns(tx, ws, runId, plan);
      if ((await planTargets(tx, effectDeps, await factsOf(run), effects)).signature !== plan.signature) {
        throw new PlatformError('row_changed', 'Data changed, try again', { runId });
      }
    }

    // ---- the row this start created was written before the run existed: name the run on its creation history in this same
    // transaction (`row_history` is append-only for `wb_app`, so a definer function does it; `opts.runId` is the engine
    // gate of `RowWriter`, which the creation must not pass)
    if (table && rowId && s.createRow && s.createRowAs === 'workflow') {
      await sql`select private.link_row_history_run(${ws}::uuid, ${rowId}::uuid, ${runId}::uuid)`.execute(tx);
    }

    // ---- the status column takes the initial state (the engine's own write: origin 'workflow', locks skipped)
    if (table && rowId && statusKey) {
      const engine: Actor = { kind: 'workflow', userId: s.startedBy, workflowId: wf.id, roles: [], attributes: {} };
      await this.rows.write(tx, table, rowId, { [statusKey]: initial.key }, 'workflow', engine, {
        runId,
        skipAccess: 'engine_mapped',
        depth,
        rootRunId,
        // (Review S3) the `on_create` hook runs BEFORE the insert's own `row.created` is published: publishing this write's
        // `row.updated` now would put it ahead of `row.created`. The outer insert re-reads the row after the hook, so its
        // `row.created` already carries the status.
        ...(s.rowCreatedInTx ? { events: 'page' as const } : {}),
      });
    }

    // ---- start effects run after the start checks and the initial status, in this transaction, counted in the same limits;
    // a failing effect fails the start (for an `on_create` start: the row create is refused)
    const fired: string[] = [];
    let effectSteps: PipelineStepResult[] = [];
    if (effects.length > 0) {
      const rules = await this.pipeline.startEffectRules(tx, ws, effects);
      const scope: EffectScope = { ...(await factsOf(run)), ctx, services: this.pipeline.stageServices, ...(rules ? { rules } : {}) };
      const own = chain ?? newChain({ depth, rootRunId }, { workflowId: wf.id, transitionKey: START_KEY, runId });
      try {
        effectSteps = await evaluateEffects(tx, effectDeps, scope, effects, own, fired);
      } finally {
        if (chain && s.parentChain) closeStartChain(s.parentChain, chain);
      }
    }

    await this.move.applyMove(tx, {
      run,
      from: null,
      to: initial as StateRow,
      transition: null,
      kind: 'start',
      actor: ctx.actor,
      input,
      contextPatch: input,
      steps: checkSteps.length + effectSteps.length > 0 ? [...checkSteps, ...effectSteps] : null,
      note: null,
      chain: { depth, rootRunId },
    });
    return { run: await this.runs.dto(tx, ws, runId), fired };
  }

  /**
   * A refused start (`onChecksFailed: 'event'`): the `createRow` savepoint rolls back (its row, its `on_create` runs and their
   * after-commit callbacks go with it), and a `start_refused` event records the failures. `rowId` is the pre-existing row of a
   * `rowRef` start, else null.
   */
  async #refuse(tx: Transaction<DB>, ws: string, workflowId: string, s: StartSpec, bound: boolean, table: TableMeta | null, rowId: string | null, startDepth: number, failures: CheckFailure[], savepointMark: number | null): Promise<Started> {
    if (savepointMark !== null) {
      await sql`rollback to savepoint wb_start`.execute(tx);
      afterCommitRollbackTo(tx, savepointMark);
    }
    const eventId = s.refusedEventId ?? uuidv7();
    await tx
      .insertInto('events')
      .values({
        workspace_id: ws,
        id: eventId,
        source: s.eventSource ?? (bound ? 'row' : 'webhook'),
        type: 'start_refused',
        run_id: s.parent?.runId ?? null,
        root_run_id: s.parent?.rootRunId ?? null,
        depth: startDepth,
        table_id: table?.table.id ?? null,
        row_id: rowId,
        payload: JSON.stringify({ workflowId, failures }),
      })
      .onConflict((oc) => oc.columns(['workspace_id', 'id']).doNothing())
      .execute();
    await linkStep(tx, ws, { kind: 'event', id: eventId }, 'start_refused');
    return { refused: { failures, eventId }, fired: [] };
  }

  /**
   * Start checks run before the run exists, so the initial state's lock is not yet on the starter's view of the row: a function check (always read as the workflow)
   * could quote a cell the starter will not see once the run starts. True when the starter sees fewer cells than the row now, or the initial state hides a column from this starter.
   */
  async #startReadsPastStarter(tx: Transaction<DB>, ctx: TenantContext, table: TableMeta, statusKey: string | null, initialKey: string, row: RowDTO | null, all: Record<string, unknown> | null): Promise<boolean> {
    if (row !== null && all !== null && seesLess(row.values as Record<string, unknown>, all)) return true;
    const access = await this.access.effectiveAccess(ctx, table.table.id);
    if (!lockDropFor(ctx.actor, access) || statusKey === null) return false;
    const locks = await locksFor(tx, table.table.workspaceId, table, { [statusKey]: initialKey });
    return Object.values(locks).some((l) => l.level === 'hidden');
  }

  /** The row twice: as the caller may see it (`row`) and with every column (`all`, for the engine's own checks). */
  async #readRow(tx: Transaction<DB>, ctx: TenantContext, table: TableMeta, rowId: string): Promise<{ row: RowDTO; all: Record<string, unknown> }> {
    const rec = (await selectRowById(table, rowId).execute(tx)).rows[0];
    if (!rec) throw notFound();
    const access = await this.access.effectiveAccess(ctx, table.table.id);
    const columns: Record<string, 'edit'> = {};
    for (const key of table.columnsByKey.keys()) columns[key] = 'edit';
    return { row: toRowDTO(table, rec, await lockedAccessFor(tx, table, rec, access, ctx.actor)), all: toRowDTO(table, rec, { ...access, columns }).values };
  }

  /** `config.defaults` of the first enabled `manual` invoker (oldest first). */
  async #manualDefaults(tx: Transaction<DB>, ws: string, workflowId: string): Promise<Record<string, unknown> | null> {
    const inv = await tx
      .selectFrom('invokers')
      .select('config')
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', workflowId)
      .where('kind', '=', 'manual')
      .where('enabled', '=', true)
      .orderBy('created_at')
      .orderBy('id')
      .executeTakeFirst();
    const defaults = isObject(inv?.config) ? (inv.config as Record<string, unknown>).defaults : undefined;
    return isObject(defaults) ? defaults : null;
  }

  /**
   * The pinned start form (`invalid_form`), else the version's `input_schema` (`type_mismatch`).
   * Runs inside the start transaction on purpose: the form needs the workflow, the invoker defaults, the start access and the
   * row read under the same tenant scope, a job replay / idempotent replay must return before any validation, and `startInTx`
   * callers already hold an outer transaction. A form with computed Functions therefore runs them with the start tx open (like
   * the start checks below it). Known limit: O validates on its own connection, so the start tx sits idle meanwhile and
   * `idle_in_transaction_session_timeout` (10 s) bounds the computed Functions' total time.
   */
  async #validateInput(
    ctx: TenantContext,
    wf: { id: string; key: string },
    version: { input_schema: unknown; start_form_version_id: string | null },
    input: Record<string, unknown>,
    row: RowDTO | null,
  ): Promise<Record<string, unknown>> {
    // `__labels` is the server's label snapshot of API-sourced options: a client never supplies it
    input = Object.fromEntries(Object.entries(input).filter(([k]) => k !== OPTION_LABELS_KEY));
    if (version.start_form_version_id) {
      const a = ctx.actor;
      const { values, errors, labels } = await this.forms.validateSubmission(ctx, version.start_form_version_id, input, {
        ...(row ? { row: { ...row.values, id: row.id } } : {}),
        run: null,
        workflow: { id: wf.id },
        actor: { id: a.userId, role: a.roles[0] ?? '', roles: a.roles, attributes: a.attributes },
      });
      if (Object.keys(errors).length > 0) throw new PlatformError('invalid_form', 'Some fields are invalid', { errors });
      return Object.keys(labels).length > 0 ? { ...values, [OPTION_LABELS_KEY]: labels } : values;
    }
    const schema = version.input_schema;
    if (isObject(schema) && Object.keys(schema).length > 0) {
      const res = validate(schema as never, input);
      if (!res.ok) {
        throw new PlatformError('type_mismatch', res.issues[0]?.message ?? 'The input does not match the input schema', { boundary: `workflow:${wf.key} input`, issues: res.issues });
      }
    }
    return input;
  }

  /** A running run on (row, status column) always refuses; `restart_policy = never` refuses any earlier run. */
  async #assertNoRunOnRow(tx: Transaction<DB>, ws: string, tableId: string, rowId: string, statusColumnId: string, restartPolicy: string): Promise<void> {
    const prev = await tx
      .selectFrom('workflow_runs')
      .select(['id', 'status'])
      .where('workspace_id', '=', ws)
      .where('table_id', '=', tableId)
      .where('row_id', '=', rowId)
      .where('status_column_id', '=', statusColumnId)
      .orderBy('started_at', 'desc')
      .orderBy('id', 'desc')
      .execute();
    const running = prev.find((r) => r.status === 'running');
    if (running) throw new PlatformError('run_exists', 'A run is already active on this row', { runId: running.id });
    if (restartPolicy === 'never' && prev.length > 0) throw new PlatformError('run_exists', 'This workflow does not restart on a row that already had a run', { runId: prev[0].id });
  }

  /** `row.<columnKey>` reads the row, any other path the input (an `input.` prefix is optional); `null` when nothing is there. */
  #correlationKey(path: string | null, rowValues: Record<string, unknown> | null, input: Record<string, unknown>): string | null {
    return correlationKeyFor(path, rowValues, input);
  }
}
