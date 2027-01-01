import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { type CellValue, type FormRoot, isUuid, type AvailableTransitionDTO, type NamedCheck, type RunStatus, type CommitEffect, type PipelineStepResult, type RowDTO, type RunSummaryDTO, type TableMeta, type TransitionRequest, type TransitionResult } from '@wb/types';
import type { Transaction } from 'kysely';
import { notFound, PlatformError } from '../../../common/errors';
import { isPgError } from '../../../db/pg-errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { readsUnmanagedOtherTable } from '../start-check-reads';
import { LedgerWorkflowPost } from '../../ledger/ledger-workflow-post';
import { RuleResolver } from '../../rules/rule-resolver';
import { RulesService } from '../../rules/rules.service';
import { engineRuleRefs, makeRuleEnvLoader, startEffectRuleEnv, transitionExprs, visibleTraces, type EngineRuleEnv, type RuleEnvLoader } from '../rule-support';
import { AccessService } from '../../access/access.service';
import { AuditService } from '../../workspace/audit.service';
import { RowWriter } from '../../rows/row-writer';
import { FunctionsService } from '../../functions/functions.service';
import { TableCatalog } from '../../tables/table-catalog';
import { lockedAccessFor } from '../../rows/row-lock-hidden';
import { toRowDTO } from '../../rows/row-mapper';
import { NOTIFICATIONS, type NotificationPort } from '../automation/notification.port';
import { PERMANENT_CODES } from '../automation/handlers/support';
import { GraphRepo, type GraphSnapshot } from '../graph.repo';
import { IdempotencyService } from '../../idempotency/idempotency.service';
import { EngineJobsService } from '../jobs/engine-jobs.service';
import { automaticCandidates, failLoopedRun, LOOP_NOTE, MAX_AUTOMATIC_HOPS, MAX_CALL_HOPS } from './automatic';
import { mayFire } from './may-fire';
import { availableDto, candidateTransitions, runRefOf, transitionRefOf } from './available-shared';
import { FormsService } from '../../forms/forms.service';
import { IntegrationsService } from '../../integrations/integrations.service';
import { SqlPreCallLedger } from './pre-call.port';
import type { FallbackOf, HandFire } from './pipeline-context';
import { PIPELINE_HOOKS, type PipelineHooks } from './pipeline-hooks';
import { assertTime, PIPELINE_DEADLINE_MS, type PipelineContext, type PipelineServices, type Trigger } from './pipeline-context';
import { applyPrecheckFailure, isNonInteractiveFailure, type OnPrecheckFailure } from './precheck-failure';
import { RunAccess } from './run-access';
import { RunMove, type RunRow, type TransitionRow } from './run-move';
import { AvailableMemo } from './available-memo';
import { RunsService } from './runs.service';
import { accessStage, automaticConditionHolds } from './stages/access.stage';
import { checksStage, ruleCheckBlocks } from './stages/checks.stage';
import { buildRoot } from '../roots';
import { commitStage, RowChanged, type CommitOutcome } from './stages/commit.stage';
import { inputStage } from './stages/input.stage';
import { passesChecked } from '../templates';
import { plannedPostActionSteps } from './dry-run-plan';
import { ledgerRuleExprs, plannedLedgerPostStep, plannedLedgerRoot } from './effects/ledger-post-effect';
import { preCallsStage } from './stages/pre-calls.stage';
import { resolveTrigger } from './trigger';
import { transformsStage } from './stages/transforms.stage';
import { selectRowById } from '../row-sql';

/**
 * What a non-user caller adds to `fire` (Tasks 8, 12, 12c, 16). The signature is what `SignalFireAdapter` calls:
 * `fire(ctx, runId, transitionKey, {input}, {trigger: 'signal', chain, job, grantedKey})`.
 */
export interface FireOptions {
  /** Default `'user'` for a user actor. A non-user actor must name its trigger, and a user actor may only be `'user'`. */
  trigger?: Trigger;
  /**
   * The key the trigger source is entitled to fire, from the SOURCE's own configuration (the invoker's
   * `signal_transition_key`, a timer's `fire_transition` target, the fallback named by `on_precheck_failure` or an
   * emitter's `on_failure`); see `mayFire`. Required for `signal`, `timer` and `fallback`.
   */
  grantedKey?: string | null;
  /** The INBOUND chain (an invoke job's `depth` and root), passed on to `applyMove` (default: the run's own depth and root). */
  chain?: { depth: number; rootRunId: string };
  /** The job that carries the fire: the commit locks its `jobs` row, a recorded `result.runId` is a replay, and `result = {runId}` commits with the move (Rev 7b F4). */
  job?: { id: string; idempotencyKey: string };
  /** The run's `lock_version` the source was written for (a fallback job's payload): a run that has moved since is `409 conflict` (a late or redelivered fallback does nothing). */
  expectedLockVersion?: number;
  /** A fallback fire's origin (from its job payload, data only): the move shows it as the system's configured fallback. */
  fallbackOf?: FallbackOf;
  /** The job that drives this fire is on its last attempt: only then does a RETRYABLE failure apply `on_precheck_failure` (a permanent one applies at once). */
  finalAttempt?: boolean;
  /** A user's `Idempotency-Key` (Task 12c): bound in the commit transaction. Job-driven fires use `job` instead and never this. */
  idempotencyKey?: string | null;
  /** Filled by stage 4b with the answers of the transforms by transform key (the compat route reads each one's `ok` and `code`); also when a transform refuses the fire. */
  observe?: { transforms?: Record<string, unknown> };
}

/** What stages 1-4b read, before the stages run (plain selects, no locks). */
interface Loaded {
  run: RunRow;
  graph: GraphSnapshot;
  transition: TransitionRow;
  fromStateKey: string;
  toStateKey: string;
  table: TableMeta | null;
  rec: Record<string, unknown> | null;
  summary: RunSummaryDTO;
}

/**
 * A commit that Postgres refused only because of lock order: this transaction was the deadlock victim (40P01) or its lock wait ran out
 * (55P03), seen raw, or already mapped (`conflict`, details `reason: lock_contention`, db/pg-errors.ts; an effect's failure keeps the reason).
 * The transaction rolled back whole, so running the stages and the commit once more cannot do anything twice.
 */
export function isLockContention(err: unknown): boolean {
  if (isPgError(err)) return err.code === '40P01' || err.code === '55P03';
  return err instanceof PlatformError && err.code === 'conflict' && (err.details as { reason?: unknown } | undefined)?.reason === 'lock_contention';
}

/**
 * What a forced hand-fire (`req.force`: the publish right on the run's workflow, `workflowRights.canPublish`, plus a written
 * reason) may get past, and what it never does.
 * FORCE-ABLE: only the stage-3 check failures of severity `block` (both passes: rule checks and function checks, including
 * checks that could not run); they are listed in the audit entry and the history step.
 * NEVER bypassed: the publish-right check itself, the transition's access CONDITION and its roles / assignee / four-eyes (stage 1),
 * the row view/edit scope (stage 1; the commit is the workflow's own mapped write, `skipAccess` engine_mapped), run readability,
 * input and form validation (stage 2), pre-calls (stage 4) and transforms (stage 4b), the row `expectedVersion` and the
 * commit's `seen` comparison, the run lock and `run_not_running`, and idempotency.
 */
export const HAND_FIRE_FORCEABLE = ['checks'] as const;

/** The longest written reason of a forced hand-fire, after trimming (the request schema checks it too; this is the service's own check). */
export const FORCE_REASON_MAX = 2000;

/** The trimmed force reason, 1..2000 chars, else 422 `validation_failed` (re-checked here whatever the request schema did). */
export function forceReason(raw: string): string {
  const reason = raw.trim();
  if (reason.length < 1 || reason.length > FORCE_REASON_MAX) {
    throw new PlatformError('validation_failed', `force.reason must be 1 to ${FORCE_REASON_MAX} characters`, { field: 'force.reason' });
  }
  return reason;
}

/** The access step of a fallback fire: the system, not a person, moved the run, because a failure policy said so. Facts only, never the failure's message. */
export function fallbackStep(f: FallbackOf): PipelineStepResult {
  const of = f.failedTransition ? `${f.failedTransition}${f.code ? ` (${f.code})` : ''}` : 'a failed post-action';
  return { stage: 'access', key: 'fallback', status: 'passed', message: `Fired by the system as the configured fallback of ${of}`, durationMs: 0, detail: { via: 'fallback', ...(f.failedTransition ? { failedTransition: f.failedTransition } : {}) } };
}

function handFireStep(p: PipelineContext, dryRun: boolean): PipelineStepResult {
  const h = p.handFire as HandFire;
  const a = p.ctx.actor;
  const what = h.forced ? (dryRun ? `would be forced past ${h.bypassed.length} failing item(s)` : `forced past ${h.bypassed.length} failing item(s)`) : 'fired by hand';
  return {
    stage: 'access',
    key: 'hand_fire',
    status: 'passed',
    message: `Hand-fired by ${a.userId ?? a.kind}${dryRun ? ' (dry run)' : ''}: ${what}${h.reason ? `. Reason: ${h.reason}` : ''}`,
    durationMs: 0,
    detail: { hand_fired: true, forced: h.forced, actor: { id: a.userId, kind: a.kind }, ...(h.reason ? { reason: h.reason } : {}), bypassed: h.bypassed },
  };
}

/**
 * The transition pipeline (spec §2.8.1). A pre-stage rule (`mayFire`), then stage 1 access, stage 2 input and stage 3 named
 * checks in two passes around stage 4 (pre-calls) and 4b (transforms), then stage 5, the commit (`commitStage`).
 *
 * `evaluate` is stages 1-4b (plain reads, no locks) and `commit` stage 5, so `runAutomatic` can probe an automatic
 * candidate through `evaluate` without any failure handling firing. `fire` = evaluate + commit:
 * - `dryRun` stops after 4b and answers 200 `committed: false`;
 * - a `RowChanged` from the commit (the row or run moved since `seen`) runs the stages again once (pre-calls answer from the
 *   ledger, Task 11) and commits again; a second one is `409 row_changed`; a commit that lost a deadlock (`lock_contention`, the
 *   transaction rolled back whole) gets the same single retry, and a second one is the retryable `409 conflict`;
 * - after a commit the run's automatic transitions follow (`runAutomatic`);
 * - a NON-user trigger whose checks, pre-calls or transforms fail applies `transitions.on_precheck_failure`.
 * Task 12c: stages 1-4b share a 20 s deadline (`PIPELINE_DEADLINE_MS`; `504 pipeline_timeout` `{stage, elapsedMs}`, nothing committed),
 * and a user's `Idempotency-Key` is bound in the commit transaction (`IdempotencyService.bind`).
 */
@Injectable()
export class PipelineService {
  readonly #logger = new Logger(PipelineService.name);
  #hooks: PipelineHooks | null | undefined;
  readonly #hooksAllowed = process.env.NODE_ENV !== 'production';

  constructor(
    private readonly db: DbService,
    private readonly graphs: GraphRepo,
    private readonly catalog: TableCatalog,
    private readonly access: AccessService,
    private readonly functions: FunctionsService,
    private readonly runAccess: RunAccess,
    private readonly runs: RunsService,
    private readonly rows: RowWriter,
    private readonly move: RunMove,
    private readonly jobs: EngineJobsService,
    private readonly moduleRef: ModuleRef,
    private readonly forms: FormsService,
    private readonly integrations: IntegrationsService,
    private readonly callLedger: SqlPreCallLedger,
    @Inject(NOTIFICATIONS) private readonly notifications: NotificationPort,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
    @Optional() @Inject(PIPELINE_HOOKS) hooks?: PipelineHooks,
    @Optional() ruleResolver?: RuleResolver,
    @Optional() rulesService?: RulesService,
    @Optional() private readonly ledgerPost?: LedgerWorkflowPost,
  ) {
    this.#hooks = hooks;
    this.#ruleLoader = ruleResolver && rulesService ? makeRuleEnvLoader(ruleResolver, rulesService) : undefined;
    this.#resolver = ruleResolver;
  }

  /** Resolves the rules a transition's expressions call (Track R Task 55); undefined without the rules module. */
  readonly #ruleLoader: RuleEnvLoader | undefined;
  readonly #resolver: RuleResolver | undefined;

  /**
   * One `RuleSource` per transition, as of the transition date in the workspace time zone. Reads only when an expression
   * calls a rule: any other transition (and `trace` aside) evaluates exactly as before.
   */
  async #ruleEnv(ctx: TenantContext, exprs: readonly unknown[], trace: boolean): Promise<EngineRuleEnv | undefined> {
    if (!this.#ruleLoader || engineRuleRefs(exprs).length === 0) return undefined;
    const load = this.#ruleLoader;
    const env = await this.#read(ctx, (tx) => load(tx, ctx.workspaceId, exprs, { trace }));
    const resolver = this.#resolver;
    // (Task 56) a rule transform with its own `asOf` reads the rules in force on that date, in a short transaction of its own
    if (env && resolver) env.sourceAt = (refs, asOf) => this.#read(ctx, (tx) => resolver.sourceFor(tx, ctx.workspaceId, refs.map((ref) => ({ ref, asOf }))));
    return env;
  }

  /** (Task 56) The rules a start's effects call, resolved inside the start's own transaction; undefined when none is called or without the rules module. */
  startEffectRules(tx: Transaction<DB>, ws: string, effects: readonly unknown[]): Promise<EngineRuleEnv | undefined> {
    return startEffectRuleEnv(this.#ruleLoader, tx, ws, effects);
  }

  /** The services the stages call (a start's checks and effects run through the same ones). */
  get stageServices(): PipelineServices {
    return {
      forms: this.forms,
      functions: this.functions,
      access: this.access,
      readsUnmanagedTable: (ctx, checks, boundTableId) =>
        this.db.withTenant(ctx, (tx) => readsUnmanagedOtherTable(tx, async (id) => (await this.access.effectiveAccessIn(tx, ctx.actor, id)).canManage, ctx.workspaceId, checks, boundTableId)),
      integrations: this.integrations,
      callLedger: this.callLedger,
      ...(this.ledgerPost ? { ledgerPost: this.ledgerPost } : {}),
    };
  }

  /**
   * A dry run's `effect:<key>` step of a ledger_post: its condition over the row the caller may see (false: a plain skipped step),
   * then what it would post. Nothing is written and the ledger is not read.
   */
  async #plannedLedgerPost(ctx: TenantContext, p: PipelineContext, e: CommitEffect): Promise<PipelineStepResult> {
    const env = await this.#ruleEnv(ctx, ledgerRuleExprs(e), false);
    const root = plannedLedgerRoot(p);
    if (e.condition !== undefined && e.condition !== null) {
      const c = passesChecked(e.condition, root, env);
      if (c.errored) return { stage: 'commit', key: `effect:${e.key}`, status: 'failed', message: 'the condition could not be evaluated: a rule it calls could not run', durationMs: 0 };
      if (!c.passed) return { stage: 'commit', key: `effect:${e.key}`, status: 'skipped', message: 'dry run: condition is false', durationMs: 0 };
    }
    return plannedLedgerPostStep(e, root, String(p.run.lock_version), env);
  }

  /** The test seams (`PipelineHooks`): provided by a test module only, looked up once. */
  #hookSet(): PipelineHooks | null {
    if (!this.#hooksAllowed) return null; // second guard: nothing provides a hook in production, and none is honoured if something did
    if (this.#hooks === undefined) {
      try {
        this.#hooks = this.moduleRef.get<PipelineHooks>(PIPELINE_HOOKS, { strict: false });
      } catch {
        this.#hooks = null;
      }
    }
    return this.#hooks ?? null;
  }

  async fire(ctx: TenantContext, runId: string, key: string, req: TransitionRequest, opts: FireOptions = {}): Promise<TransitionResult> {
    const trigger = this.#trigger(ctx, opts.trigger);
    const seen: { p?: PipelineContext } = {};
    try {
      return await this.#fire(ctx, runId, key, req, opts, trigger, seen);
    } catch (err) {
      // no person to show a 422 to: the transition's own `on_precheck_failure` says who hears about it (the run stays)
      // only a failure that will not go away (permanent code) or the job's last attempt: a retryable one (function_timeout, ...)
      // is retried by the job first, and notifying / queueing a fallback on every attempt would repeat both
      if (trigger !== 'user' && req.dryRun !== true && seen.p && isNonInteractiveFailure(err) && (PERMANENT_CODES.has(err.code) || opts.finalAttempt === true)) {
        try {
          await this.#onPrecheckFailure(seen.p, err, trigger);
        } catch (e) {
          // not silently lost: a job-driven fire (every non-user trigger) fails retryably, the job runs again and re-applies
          // (idempotent: the fallback job's key marks a completed application). Its transaction is rolled back as a whole.
          this.#logger.warn(`on_precheck_failure of run ${runId} failed: ${e instanceof Error ? e.message : String(e)}`);
          throw new PlatformError('internal', `on_precheck_failure could not be applied after ${err.code}; the job retries`, { cause: err.code });
        }
      }
      throw err;
    }
  }

  async #fire(ctx: TenantContext, runId: string, key: string, req: TransitionRequest, opts: FireOptions, trigger: Trigger, seen: { p?: PipelineContext }): Promise<TransitionResult> {
    // a redelivered signal whose first delivery already committed: answer it without evaluating again (the state has moved on,
    // the stages would only report a conflict). The commit re-checks this under the job's row lock.
    if (opts.job && req.dryRun !== true) {
      const prior = await this.#jobRunId(ctx, opts.job);
      if (prior !== null) return this.#replayed(ctx, prior, opts);
    }
    for (let attempt = 0; ; attempt++) {
      const { p, summary } = await this.#evaluate(ctx, runId, key, req, opts, trigger, seen);
      if (req.dryRun === true) {
        // in-commit effects (Task 12b) are listed and not run; a ledger_post also shows what it would post (CE-L1 5b), for a caller with design rights
        const canDesign = (await this.access.workflowRights(ctx, p.run.workflow_id)).canDesign;
        for (const e of (Array.isArray(p.transition.commit_effects) ? p.transition.commit_effects : []) as unknown as CommitEffect[]) {
          p.steps.push(e.kind === 'ledger_post' && canDesign ? await this.#plannedLedgerPost(ctx, p, e) : { stage: 'commit', key: `effect:${e.key}`, status: 'skipped', message: 'dry run', durationMs: 0 });
        }
        // (SP2-01) the post-actions that would be queued, one skipped step each; nothing is queued, no connector is called
        // only for a caller with design rights: `graph-redact` hides the emitters (targets, URLs, connector config) from everyone else
        if (canDesign) {
          const conditions = p.version.emitters.filter((e) => e.enabled).map((e) => e.condition).filter((c) => c !== null && c !== undefined);
          p.steps.push(...plannedPostActionSteps(p, await this.#ruleEnv(ctx, conditions, false)));
        }
        for (const stage of ['commit', 'post_actions', 'timers'] as const) p.steps.push({ stage, status: 'skipped', message: 'dry run', durationMs: 0 });
        const traces = visibleTraces(p.ruleEnv, p.row, p.rowValues);
        return { committed: false, run: summary, row: p.row, steps: p.steps, warnings: p.warnings, ...(traces ? { traces } : {}) };
      }
      await this.#hookSet()?.afterPreCommit?.(p);
      const chain = opts.chain ?? { depth: p.run.depth, rootRunId: p.run.root_run_id ?? p.run.id };
      let out: CommitOutcome;
      try {
        out = await this.commit(p, chain, opts.job, opts.idempotencyKey ?? null);
      } catch (err) {
        // one more attempt, whichever of the two refusals came first: a second one of either kind is the caller's (409 row_changed, or the retryable 409 lock_contention)
        if ((err instanceof RowChanged || isLockContention(err)) && attempt === 0) {
          if (!(err instanceof RowChanged)) this.#logger.warn('commit retried: lock_contention');
          continue;
        }
        throw err;
      }
      return this.#afterCommit(p, out, chain);
    }
  }

  /** Stage 5 (Task 12): one transaction, `seen` compared under the locks. A seam for tests; `fire` is the caller. */
  protected commit(p: PipelineContext, chain: { depth: number; rootRunId: string }, job?: { id: string; idempotencyKey: string }, idempotencyKey: string | null = null): Promise<CommitOutcome> {
    const afterPlan = this.#hookSet()?.afterPlan;
    const afterLock = this.#hookSet()?.afterLock;
    return commitStage(
      p,
      { db: this.db, rows: this.rows, move: this.move, runs: this.runs, catalog: this.catalog, graphs: this.graphs, idempotency: this.idempotency, access: this.access, audit: this.audit, ...(this.#ruleLoader ? { ruleEnv: this.#ruleLoader } : {}) },
      { chain, ...(job ? { job } : {}), ...(idempotencyKey ? { idempotencyKey } : {}), ...(afterPlan ? { afterPlan: () => afterPlan(p) } : {}), ...(afterLock ? { afterLock: () => afterLock(p) } : {}) },
    );
  }

  /** What follows a commit, outside its transaction: `run_changed`, then the run's automatic transitions (never fail the fire). */
  async #afterCommit(p: PipelineContext, out: CommitOutcome, chain: { depth: number; rootRunId: string }): Promise<TransitionResult> {
    const runId = out.replayed ? out.runId : out.move.run.id;
    await this.move.notifyAfterCommit(p.ctx.workspaceId, runId);
    // the run's own automatic transitions first, then those of the runs its effects moved: ONE call, ONE budget
    await this.runAutomatic(p.ctx, runId, chain, out.replayed ? [] : out.firedRunIds).catch((e: unknown) => this.#logger.warn(`automatic transitions of run ${runId} failed: ${e instanceof Error ? e.message : String(e)}`));
    // A replayed outcome (a job's earlier delivery already committed) did not run THIS attempt's steps as a commit: report
    // none. `TransitionResult` has no `replayed` flag, so `committed: true` with empty `steps` is how a replay shows.
    if (out.replayed) return { committed: true, run: out.summary, row: await this.#rowAfter(p), steps: [], warnings: [] };
    return { committed: true, run: out.summary, row: await this.#rowAfter(p), steps: p.steps, warnings: p.warnings };
  }

  /** The result of a fire a job had already committed: the run as it is now, post-commit work re-driven (both idempotent). */
  async #replayed(ctx: TenantContext, runId: string, opts: FireOptions): Promise<TransitionResult> {
    const l = await this.#load(ctx, runId, null);
    await this.move.notifyAfterCommit(ctx.workspaceId, runId);
    await this.runAutomatic(ctx, runId, opts.chain).catch((e: unknown) => this.#logger.warn(`automatic transitions of run ${runId} failed: ${e instanceof Error ? e.message : String(e)}`));
    return { committed: true, run: l.summary, row: null, steps: [], warnings: [] };
  }

  async #jobRunId(ctx: TenantContext, job: { id: string; idempotencyKey: string }): Promise<string | null> {
    const j = await this.db.withWorker(ctx.workspaceId, ctx.requestId, (tx) =>
      tx.selectFrom('jobs').select('result').where('workspace_id', '=', ctx.workspaceId).where('id', '=', job.id).where('idempotency_key', '=', job.idempotencyKey).executeTakeFirst(),
    );
    const r = j?.result as { runId?: unknown } | null | undefined;
    return r && typeof r.runId === 'string' ? r.runId : null;
  }

  async #auditDeniedForce(ctx: TenantContext, runId: string, transition: string): Promise<void> {
    try {
      await this.db.withTenant(ctx, (tx) => this.audit.write(tx, ctx, { action: 'denied.run.hand_fire', targetType: 'run', targetId: runId, data: { transition, code: 'missing_permission' } }));
    } catch (err) {
      this.#logger.error({ err, runId }, 'failed to write the denied hand-fire audit entry'); // never replaces the refusal
    }
  }

  /**
   * Stages 1-4b for one fire: the loads, the pre-stage rules, then the stages. Plain reads, nothing locked, nothing written
   * (a pre-call's ledger row aside). `seen.p` is the context of the latest attempt, for failure handling. Throws whatever the
   * stages throw (a dry run reports stage 3-4b failures as steps instead).
   */
  async #evaluate(ctx: TenantContext, runId: string, key: string, req: TransitionRequest, opts: FireOptions, trigger: Trigger, seen: { p?: PipelineContext }): Promise<{ p: PipelineContext; summary: RunSummaryDTO }> {
    if (req.replayOf !== undefined && (req.dryRun !== true || req.force !== undefined)) {
      throw new PlatformError('validation_failed', 'replayOf applies to a dry run only, and not with force', { field: 'replayOf' });
    }
    const l = await this.#load(ctx, runId, key, req.replayOf);
    // a user who cannot read the run learns nothing about it (state, transitions, status): the same 404 as a missing run,
    // before any other check. (Every not_found here, an unknown transition included, is the same `Not found`.)
    if (trigger === 'user' && !(await this.runAccess.canRead(ctx, { id: l.run.id, workflowId: l.run.workflow_id, tableId: l.run.table_id, rowId: l.run.row_id, startedBy: l.run.started_by }))) throw notFound();

    if (l.run.status !== 'running') throw new PlatformError('run_not_running', `The run is ${l.run.status}`, { status: l.run.status });
    if (opts.expectedLockVersion !== undefined && l.run.lock_version !== opts.expectedLockVersion) {
      throw new PlatformError('conflict', `The run moved on since this ${trigger} fire of ${key} was queued`, { transition: key });
    }
    this.#assertAvailable(l, key);
    if (req.expectedVersion !== undefined && l.rec !== null && Number(l.rec.version) !== req.expectedVersion) {
      throw new PlatformError('row_changed', 'Data changed, run the checks again', { runId });
    }
    const subject = {
      key: l.transition.key,
      isAutomatic: l.transition.is_automatic,
      systemOnly: l.transition.system_only,
    };
    const allowed = mayFire(trigger, subject, opts.grantedKey);
    if (!allowed.ok) throw new PlatformError('transition_role', allowed.message);
    // defence in depth: a fallback is only ever the `fireTransition` some transition (`on_precheck_failure`) or some post-action
    // (`on_failure`, Task 13) of THIS run's version names (the job payload is data; the key is re-derived from the configuration, not trusted)
    if (
      trigger === 'fallback' &&
      !(await this.#transitionRows(ctx, l.run)).some((t) => (t.on_precheck_failure as OnPrecheckFailure | null)?.fireTransition === key) &&
      !l.graph.emitters.some((e) => e.enabled && e.onFailure?.fireTransition === key)
    ) {
      throw new PlatformError('transition_role', `No transition of this workflow names ${key} as its fallback`);
    }

    // Hand-fire (human decision 1 Oct 2026): a USER firing an `is_automatic` transition. See `HAND_FIRE_FORCEABLE`.
    let handFire: HandFire | undefined;
    if (req.force !== undefined) {
      // no silent downgrade: `force` from someone without the publish right on this workflow is refused 403 `missing_permission`,
      // never run unforced. The refusal is audited as `denied.run.hand_fire` (who, which run and transition; never the reason text).
      if (trigger !== 'user') throw new PlatformError('validation_failed', 'force applies to a user hand-fire only');
      if (!(await this.access.workflowRights(ctx, l.run.workflow_id)).canPublish) {
        await this.#auditDeniedForce(ctx, l.run.id, key);
        throw new PlatformError('missing_permission', 'You need the publish_workflows permission or publish access to this workflow to force a transition', { permission: 'publish_workflows' });
      }
      if (!l.transition.is_automatic) throw new PlatformError('validation_failed', `force applies to automatic transitions only; "${key}" is not automatic`);
      handFire = { forced: true, reason: forceReason(req.force.reason), bypassed: [] };
    } else if (trigger === 'user' && l.transition.is_automatic) {
      handFire = { forced: false, bypassed: [] };
    }
    if (handFire && Object.keys(req.input).length > 0) {
      throw new PlatformError('validation_failed', 'A hand-fired automatic transition takes no input: send {}', { field: 'input' });
    }

    const { row, rowValues } = await this.#rowViews(ctx, l);
    const p: PipelineContext = {
      ctx,
      run: l.run,
      version: l.graph,
      transition: l.transition,
      row,
      rowValues,
      table: l.table,
      trigger,
      request: req,
      interactive: trigger === 'user',
      seen: { rowVersion: l.rec === null ? null : Number(l.rec.version), lockVersion: l.run.lock_version },
      input: req.input,
      values: { columns: {}, context: {} },
      calls: {},
      steps: [],
      warnings: [],
      fromStateKey: l.fromStateKey,
      toStateKey: l.toStateKey,
      services: this.stageServices,
      ...(handFire ? { handFire } : {}),
      ...(trigger === 'fallback' ? { fallback: opts.fallbackOf ?? {} } : {}),
    };
    seen.p = p;
    if (opts.observe) p.observe = opts.observe;
    // (Track R Task 55) the rules this transition's checks, pass rules and effect conditions call, resolved once
    const ruleEnv = await this.#ruleEnv(ctx, transitionExprs(l.transition), req.dryRun === true);
    if (ruleEnv) p.ruleEnv = ruleEnv;

    // (Task 12c, H5) one budget for stages 1-4b of this attempt; the signal lets a pre-call or transform stop waiting the moment it runs out
    p.startedAt = Date.now();
    p.deadlineAt = p.startedAt + (this.#hookSet()?.deadlineMs ?? PIPELINE_DEADLINE_MS);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), Math.max(0, p.deadlineAt - Date.now()));
    timer.unref();
    p.signal = abort.signal;
    try {
      await accessStage(p);
      await inputStage(p);
      await this.stages1To4b(p, req.dryRun === true);
      if (handFire) p.steps.push(handFireStep(p, req.dryRun === true));
      if (p.fallback) p.steps.push(fallbackStep(p.fallback));
    } finally {
      clearTimeout(timer);
      p.signal = undefined; // the commit does not wait on it
    }
    return { p, summary: l.summary };
  }

  /**
   * Stages 3 (pre pass), 4, 3 (post pass), 4b. In a dry run a failure here is a result, not an error (spec dry run): a
   * blocking failure is recorded and stops the evaluation (the stages after it are `skipped`), unconfirmed warnings are
   * only reported in `warnings`. Failures of stages 1 and 2 keep their 4xx codes either way.
   */
  protected async stages1To4b(p: PipelineContext, dryRun: boolean): Promise<void> {
    const plan: [PipelineStepResult['stage'], () => Promise<void>][] = [
      ['checks', () => checksStage(p, 'pre')],
      ['pre_calls', () => preCallsStage(p)],
      ['checks', () => checksStage(p, 'post')],
      ['transforms', () => transformsStage(p)],
    ];
    let stopped = false;
    for (const [stage, run] of plan) {
      if (stopped) {
        p.steps.push({ stage, status: 'skipped', message: 'an earlier stage failed', durationMs: 0 });
        continue;
      }
      try {
        assertTime(p, stage);
        await run();
      } catch (err) {
        if (err instanceof PlatformError && err.code === 'pipeline_timeout') {
          // a timeout is the pipeline's, dry run or not: the step log shows the stage that ran out
          if (!p.steps.some((x) => x.stage === stage && x.status === 'failed')) p.steps.push({ stage, status: 'failed', message: err.message, durationMs: 0 });
          throw err;
        }
        if (!dryRun || !(err instanceof PlatformError)) throw err;
        if (err.code === 'warnings_unconfirmed') continue;
        // checks record their own failure; pre-calls and transforms record theirs per entry; anything else gets a step here
        if (stage !== 'checks' && !p.steps.some((x) => x.stage === stage && x.status === 'failed')) p.steps.push({ stage, status: 'failed', message: err.message, durationMs: 0 });
        stopped = true;
      }
    }
  }

  // ------------------------------------------------------------------------------------------------ automatic transitions

  /**
   * After a commit or a start: from the run's CURRENT state, the automatic transitions by `priority` desc then `key`; the first
   * whose stages 1-4b pass fires (actor `system`, trigger `automatic`), and so on until none passes or the run is closed. A
   * candidate that does not pass (its checks, pre-calls or input) is simply not taken: no `on_precheck_failure`, no
   * notification.
   *
   * Runs moved by `fire_transition` effects (`fired`, and those the hops of this call fire in turn) are NOT handled by
   * recursion: each is notified and gets its own automatic transitions from one work queue, under ONE budget for the whole
   * call. Three limits: a run's 26th own hop fails it (`LOOP_NOTE`; 25 hops PER RUN), a run more than
   * `workspaces.max_invoke_depth` firing generations away from the root (chain depth + generation) fails with a depth note
   * (effects + automatic transitions that fire each other can otherwise never end: every generation is a new call), and a
   * per-call safety cap (`MAX_CALL_HOPS` hops in total) fails the run whose hop would exceed it. The limits are checked
   * BEFORE the next hop's stages are evaluated (no pre-calls for a run that is failed anyway): a run that is over a limit
   * and still has an automatic transition leaving its state is failed.
   *
   * Idempotent: every hop reads the current state and commits under `seen`, so a repeat (a job replay re-drives the post-commit
   * work; two callers racing) finds the state moved or the run closed and does nothing: `row_changed`, `run_not_running` and
   * `conflict` end that run's loop quietly (whoever moved the run drives its own automatic transitions).
   */
  async runAutomatic(ctx: TenantContext, runId: string, chain?: { depth: number; rootRunId: string }, fired: string[] = []): Promise<void> {
    const sys: TenantContext = { workspaceId: ctx.workspaceId, requestId: ctx.requestId, actor: { kind: 'system', userId: null, roles: [], attributes: {} } };
    const budget = { hops: 0 }; // total hops of this call (the safety cap)
    const baseDepth = chain?.depth ?? 0;
    let maxDepth: number | null = null;
    let rootError: { e: unknown } | null = null; // the root's own failure is the caller's (after the fired runs had their turn)
    const queue: { id: string; generation: number }[] = [{ id: runId, generation: 0 }];
    const enqueue = async (ids: string[], generation: number): Promise<void> => {
      // a run already waiting is not queued twice (two sibling effects fired it): it is notified (right after the commit that
      // fired it) and driven once
      for (const id of ids) {
        if (queue.some((q) => q.id === id && q.generation > 0)) continue;
        queue.push({ id, generation });
        await this.move.notifyAfterCommit(sys.workspaceId, id).catch((e: unknown) => this.#logger.warn(`notify of fired run ${id} failed: ${e instanceof Error ? e.message : String(e)}`));
      }
    };
    await enqueue(fired, 1);
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      const generation = item.generation;
      try {
        if (generation > 0) maxDepth ??= await this.#maxInvokeDepth(sys);
        const tooDeepAt = maxDepth !== null && baseDepth + generation > maxDepth ? maxDepth : null;
        await this.#driveRun(sys, item.id, generation === 0 ? chain : undefined, budget, tooDeepAt, (ids) => enqueue(ids, generation + 1));
      } catch (e) {
        if (generation === 0) rootError = { e };
        else this.#logger.warn(`automatic transitions of fired run ${item.id} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (rootError) throw rootError.e;
  }

  async #maxInvokeDepth(sys: TenantContext): Promise<number> {
    return (await this.db.withWorker(sys.workspaceId, sys.requestId, (tx) => tx.selectFrom('workspaces').select('max_invoke_depth').where('id', '=', sys.workspaceId).executeTakeFirstOrThrow())).max_invoke_depth;
  }

  /** The hops of ONE run (see `runAutomatic`); the runs its hops fire are handed to `onFired`. */
  async #driveRun(
    sys: TenantContext,
    runId: string,
    chain: { depth: number; rootRunId: string } | undefined,
    budget: { hops: number },
    tooDeepAt: number | null,
    onFired: (ids: string[]) => Promise<void>,
  ): Promise<void> {
    let rowEdits = 0;
    let runHops = 0; // hops of THIS run (25 per run)
    for (;;) {
      const note = tooDeepAt !== null
        ? `Automatic transitions and effects fired each other more than ${tooDeepAt} levels deep (workspace limit max_invoke_depth).`
        : runHops >= MAX_AUTOMATIC_HOPS
          ? LOOP_NOTE
          : budget.hops >= MAX_CALL_HOPS
            ? `Automatic transitions exceeded the per-call limit of ${MAX_CALL_HOPS} automatic hops.`
            : null;
      // over a limit: no stage is evaluated (no pre-calls for a run that is failed anyway), only whether a hop would follow
      if (note !== null) {
        if (!(await this.#hasAutomatic(sys, runId))) return;
        const failed = await this.db.withWorker(sys.workspaceId, sys.requestId, (tx) => failLoopedRun(tx, sys.workspaceId, runId, note));
        if (failed) await this.move.notifyAfterCommit(sys.workspaceId, runId);
        return;
      }
      const next = await this.#nextAutomatic(sys, runId);
      if (next === null) return;
      const { p } = next;
      try {
        const out = await this.commit(p, chain ?? { depth: p.run.depth, rootRunId: p.run.root_run_id ?? p.run.id });
        if (!out.replayed) await onFired(out.firedRunIds);
      } catch (err) {
        if (err instanceof RowChanged) {
          // RowChanged is any move since the probe (the row's version or the run's lock_version): evaluate again from the run's
          // current state, at most 2 re-evaluations per call (then whoever moved things drives the rest)
          if (++rowEdits < 3) continue;
          return;
        }
        if (err instanceof PlatformError && (err.code === 'run_not_running' || err.code === 'conflict')) return;
        throw err;
      }
      budget.hops += 1;
      runHops += 1;
      await this.move.notifyAfterCommit(sys.workspaceId, runId);
    }
  }

  /** Whether the run is running and an automatic transition leaves its current state (nothing is evaluated). */
  async #hasAutomatic(sys: TenantContext, runId: string): Promise<boolean> {
    const l = await this.#load(sys, runId, null).catch((err: unknown) => {
      if (err instanceof PlatformError && err.code === 'not_found') return null;
      throw err;
    });
    if (l === null || l.run.status !== 'running') return false;
    const candidates = automaticCandidates(await this.#transitionRows(sys, l.run), l.run.current_state_id);
    if (candidates.length === 0) return false;
    // a candidate whose condition is false or whose own rule checks already refuse it is never taken: a run resting at the limit with only such candidates just stops
    const { rowValues } = await this.#rowViews(sys, l);
    const root = buildRoot({
      row: rowValues as Record<string, CellValue> | null,
      run: {
        id: l.run.id,
        runNo: Number(l.run.run_no),
        workflowKey: l.graph.workflow?.key ?? '',
        state: l.fromStateKey,
        status: l.run.status as RunStatus,
        context: (l.run.context ?? {}) as Record<string, unknown>,
        depth: l.run.depth,
        correlationKey: l.run.correlation_key,
        startedBy: l.run.started_by,
        startedByRoles: l.run.started_by_roles,
        parentRunId: l.run.parent_run_id,
      },
      input: {},
      actor: { id: null, kind: 'system', roles: [], attributes: {} },
    });
    for (const t of candidates) {
      // the same two refusals #nextAutomatic would meet: a false condition (#966) and then the rule checks
      if (!automaticConditionHolds(t.condition, rowValues, l.run, sys.actor)) continue;
      const env = await this.#ruleEnv(sys, transitionExprs(t), false);
      if (!ruleCheckBlocks((Array.isArray(t.checks) ? t.checks : []) as unknown as NamedCheck[], root, env)) return true;
    }
    return false;
  }

  /** The first automatic transition of the run's current state whose stages pass, evaluated; null when the run is closed or none passes. */
  async #nextAutomatic(sys: TenantContext, runId: string): Promise<{ p: PipelineContext } | null> {
    const l = await this.#load(sys, runId, null).catch((err: unknown) => {
      if (err instanceof PlatformError && err.code === 'not_found') return null;
      throw err;
    });
    if (l === null || l.run.status !== 'running') return null;
    for (const t of automaticCandidates(await this.#transitionRows(sys, l.run), l.run.current_state_id)) {
      try {
        const { p } = await this.#evaluate(sys, runId, t.key, { input: {} }, { trigger: 'automatic' }, 'automatic', {});
        return { p };
      } catch (err) {
        if (!(err instanceof PlatformError)) throw err;
        this.#logger.debug(`automatic transition ${t.key} of run ${runId} not taken: ${err.code}`);
      }
    }
    return null;
  }

  // ------------------------------------------------------------------------------------------------ non-interactive failures

  async #onPrecheckFailure(p: PipelineContext, err: Error & { code: string }, trigger: Trigger): Promise<void> {
    const cfg = p.transition.on_precheck_failure as OnPrecheckFailure | null;
    if (!cfg || ((cfg.notify ?? []).length === 0 && !cfg.fireTransition)) return;
    await this.db.withWorker(p.ctx.workspaceId, p.ctx.requestId, (tx) => applyPrecheckFailure(tx, { notifications: this.notifications, jobs: this.jobs }, p, cfg, err, trigger));
  }

  /** The row as the caller may see it, after the commit (the commit's own write returns the engine's full view). */
  async #rowAfter(p: PipelineContext): Promise<RowDTO | null> {
    if (p.table === null || p.run.row_id === null) return null;
    const tableId = p.table.table.id;
    const rowId = p.run.row_id;
    // a concurrent DDL may have moved the table's schema_version since p.table was loaded: reload the meta in the read's own withMeta
    const { table, rec, access } = await this.catalog.withMeta<{ table: TableMeta; rec: Record<string, unknown> | null; access: Awaited<ReturnType<AccessService['effectiveAccess']>> | null }>(
      (fn) => this.#read(p.ctx, fn),
      [tableId],
      async (tx, metas) => {
        const meta = metas.get(tableId) as TableMeta;
        const row = (await selectRowById(meta, rowId).execute(tx)).rows[0] ?? null;
        // the response row shows what a read shows: a `hidden` state lock hides its column on the row's state (never what feeds the engine)
        return { table: meta, rec: row, access: row ? await lockedAccessFor(tx, meta, row, await this.access.effectiveAccess(p.ctx, tableId), p.ctx.actor) : null };
      },
      { workspaceId: p.ctx.workspaceId },
    );
    if (rec === null || access === null) return null;
    return toRowDTO(table, rec, access);
  }

  /**
   * CE-O1, one shared form: before a bulk fire moves any row, the form that backs `key` on these runs is checked ONCE against
   * the shared `input` (the root holds the actor only: a bulk-capable form has no per-row field). A form that is not valid
   * refuses the whole batch (`422 invalid_form`, details `{errors}`). A run whose transition has a form but is not
   * bulk-capable is returned in the map with the reason, so the caller refuses that row alone. Each row is still fired by the
   * ordinary pipeline afterwards, which validates the form again with the row in scope.
   */
  async checkSharedForm(ctx: TenantContext, runIds: readonly string[], key: string, input: Record<string, unknown>): Promise<Map<string, string>> {
    const refused = new Map<string, string>();
    if (runIds.length === 0) return refused;
    const ws = ctx.workspaceId;
    const rows = await this.db.withTenant(ctx, (tx) =>
      tx
        .selectFrom('workflow_runs as r')
        .innerJoin('transitions as t', (j) => j.onRef('t.version_id', '=', 'r.version_id').onRef('t.workspace_id', '=', 'r.workspace_id'))
        .select(['r.id as run_id', 't.form_version_id', 't.bulk_capable'])
        .where('r.workspace_id', '=', ws)
        .where('t.key', '=', key)
        .where('r.id', 'in', [...runIds])
        .execute(),
    );
    // a form is looked at (its read-only lookups run) only when the caller may fire `key` on a run that uses it: someone who can
    // merely read the runs gets the per-row refusals, not the form check
    const forms = new Set<string>();
    const asked = new Set<string>();
    for (const r of rows) {
      if (r.form_version_id === null) continue;
      if (!r.bulk_capable) {
        refused.set(r.run_id, 'This transition has a form and is not offered for several rows at once');
        continue;
      }
      if (asked.has(r.form_version_id)) continue;
      if ((await this.available(ctx, r.run_id)).some((a) => a.key === key)) {
        forms.add(r.form_version_id);
        asked.add(r.form_version_id);
      }
    }
    const a = ctx.actor;
    const root: FormRoot = { actor: { id: a.userId, role: a.roles[0] ?? '', roles: a.roles, attributes: a.attributes } };
    for (const formVersionId of forms) {
      const { errors } = await this.forms.validateSubmission(ctx, formVersionId, input, root);
      if (Object.keys(errors).length > 0) throw new PlatformError('invalid_form', 'Some fields are invalid', { errors });
    }
    return refused;
  }

  /** `GET /v1/runs/:runId/available-transitions`: what the caller may fire from the run's current state (stage 1 for the caller). */
  async available(ctx: TenantContext, runId: string, opts: { knownReadable?: boolean; memo?: AvailableMemo } = {}): Promise<AvailableTransitionDTO[]> {
    if (!isUuid(runId)) throw notFound();
    // `knownReadable`: the caller already batch-checked `RunAccess.readable` for this run, so skip the re-check
    if (!opts.knownReadable) {
      const ref = await this.db.withTenant(ctx, async (tx) =>
        tx.selectFrom('workflow_runs').select(['id', 'workflow_id', 'table_id', 'row_id', 'started_by']).where('workspace_id', '=', ctx.workspaceId).where('id', '=', runId.toLowerCase()).executeTakeFirst(),
      );
      if (!ref) throw notFound();
      if (!(await this.runAccess.canRead(ctx, { id: ref.id, workflowId: ref.workflow_id, tableId: ref.table_id, rowId: ref.row_id, startedBy: ref.started_by }))) throw notFound();
    }

    const l = await this.#loadForAvailable(ctx, runId, opts.memo ?? new AvailableMemo());
    if (l.run.status !== 'running') return [];
    const rowValues = await this.#engineRowValues(ctx, l.table, l.rec);
    const stateKeyOf = l.stateKeys;
    const rows = l.transitions;
    const out: AvailableTransitionDTO[] = [];
    for (const t of candidateTransitions(l.run, rows)) {
      const check = await this.access.transitionAccess(ctx, runRefOf(l.run), transitionRefOf(t), rowValues);
      if (!check.ok) continue;
      out.push(availableDto(t, stateKeyOf));
    }
    return out;
  }

  #trigger(ctx: TenantContext, requested: Trigger | undefined): Trigger {
    return resolveTrigger(ctx.actor, requested);
  }

  #assertAvailable(l: Loaded, key: string): void {
    const t = l.transition;
    if (t.from_state_id !== null && t.from_state_id !== l.run.current_state_id) {
      throw new PlatformError('conflict', `${key} is not available from ${l.fromStateKey}`, { transition: key, state: l.fromStateKey });
    }
  }

  async #transitionRows(ctx: TenantContext, run: RunRow): Promise<TransitionRow[]> {
    return this.#read(ctx, (tx) =>
      tx.selectFrom('transitions').selectAll().where('workspace_id', '=', run.workspace_id).where('version_id', '=', run.version_id).orderBy('created_at').orderBy('id').execute(),
    );
  }

  #read<T>(ctx: TenantContext, fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    // primary, never the replica: availability and `seen` versions must be the latest committed ones
    return ctx.actor.kind === 'user' ? this.db.withTenant(ctx, fn) : this.db.withWorker(ctx.workspaceId, ctx.requestId, fn);
  }

  /** The plain reads of stages 1-4b: run, its version's graph, the transition (by `key`, unless null), the row. No locks. */
  async #load(ctx: TenantContext, runId: string, key: string | null, replayOf?: string): Promise<Loaded> {
    if (!isUuid(runId)) throw notFound();
    return this.#read(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const run = await tx.selectFrom('workflow_runs').selectAll().where('workspace_id', '=', ws).where('id', '=', runId.toLowerCase()).executeTakeFirst();
      if (!run) throw notFound();
      const graph = await this.graphs.load(tx, run.version_id, ws);
      const stateKeys = new Map(graph.states.map((s) => [s.id, s.key]));
      let transition: TransitionRow | undefined;
      if (key !== null) {
        transition = await tx.selectFrom('transitions').selectAll().where('workspace_id', '=', ws).where('version_id', '=', run.version_id).where('key', '=', key).executeTakeFirst();
        if (!transition) throw notFound();
      }
      // SP2-03 replay: the run is seen as it stood before that past move (running, in the entry's from-state); nothing is written
      let from: string | null = run.current_state_id;
      let seenRun: RunRow = run;
      if (replayOf !== undefined) {
        const entry = await tx
          .selectFrom('run_history')
          .select(['from_state_id'])
          .where('workspace_id', '=', ws)
          .where('run_id', '=', run.id)
          .where('id', '=', replayOf)
          .where('kind', '=', 'transition')
          .where('transition_key', '=', key)
          .executeTakeFirst();
        if (!entry) throw notFound();
        from = entry.from_state_id;
        seenRun = { ...run, status: 'running', current_state_id: from };
      }
      let table: TableMeta | null = null;
      let rec: Record<string, unknown> | null = null;
      if (run.table_id !== null && run.row_id !== null) {
        table = await this.catalog.load(tx, run.table_id, { workspaceId: ws });
        rec = (await selectRowById(table, run.row_id).execute(tx)).rows[0] ?? null;
        if (!rec) throw notFound();
      }
      const summary = (await this.runs.dto(tx, ws, run.id)) as RunSummaryDTO & { context?: unknown };
      const { context: _context, ...runSummary } = summary;
      void _context;
      return {
        run: seenRun,
        graph,
        transition: transition as TransitionRow,
        fromStateKey: from ? (stateKeys.get(from) ?? '') : '',
        toStateKey: transition ? (stateKeys.get(transition.to_state_id) ?? '') : '',
        table,
        rec,
        summary: runSummary,
      };
    });
  }

  /**
   * What `available` reads, in one transaction: the run, its version's state keys and transition rows (through `memo`, so a list that
   * checks many runs of one version reads them once), and the bound row. The same reads and the same `not_found` cases as `#load`
   * (run, version graph, row), without the run summary `available` never uses.
   */
  async #loadForAvailable(ctx: TenantContext, runId: string, memo: AvailableMemo): Promise<{ run: RunRow; stateKeys: Map<string, string>; transitions: TransitionRow[]; table: TableMeta | null; rec: Record<string, unknown> | null }> {
    return this.#read(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const run = await tx.selectFrom('workflow_runs').selectAll().where('workspace_id', '=', ws).where('id', '=', runId.toLowerCase()).executeTakeFirst();
      if (!run) throw notFound();
      const version = await memo.version(run.version_id, async () => {
        const graph = await this.graphs.load(tx, run.version_id, ws);
        const transitions = await tx.selectFrom('transitions').selectAll().where('workspace_id', '=', ws).where('version_id', '=', run.version_id).orderBy('created_at').orderBy('id').execute();
        return { stateKeys: new Map(graph.states.map((s) => [s.id, s.key])), transitions };
      });
      let table: TableMeta | null = null;
      let rec: Record<string, unknown> | null = null;
      if (run.table_id !== null && run.row_id !== null) {
        table = await this.catalog.load(tx, run.table_id, { workspaceId: ws });
        rec = (await selectRowById(table, run.row_id).execute(tx)).rows[0] ?? null;
        if (!rec) throw notFound();
      }
      return { run, ...version, table, rec };
    });
  }

  /** The row with every column (the engine's own evaluation), the `rowValues` half of `#rowViews`. */
  async #engineRowValues(ctx: TenantContext, table: TableMeta | null, rec: Record<string, unknown> | null): Promise<Record<string, unknown> | null> {
    if (table === null || rec === null) return null;
    const access = await this.access.effectiveAccess(ctx, table.table.id);
    const columns: Record<string, 'edit'> = {};
    for (const k of table.columnsByKey.keys()) columns[k] = 'edit';
    return toRowDTO(table, rec, { ...access, columns }).values;
  }

  /** The row twice: as the caller may see it, and with every column (the engine's own evaluation). Outside any transaction. */
  async #rowViews(ctx: TenantContext, l: Loaded): Promise<{ row: RowDTO | null; rowValues: Record<string, unknown> | null }> {
    if (l.table === null || l.rec === null) return { row: null, rowValues: null };
    const access = await this.access.effectiveAccess(ctx, l.table.table.id);
    const columns: Record<string, 'edit'> = {};
    for (const k of l.table.columnsByKey.keys()) columns[k] = 'edit';
    const shown = await this.#read(ctx, (tx) => lockedAccessFor(tx, l.table!, l.rec!, access, ctx.actor));
    return { row: toRowDTO(l.table, l.rec, shown), rowValues: toRowDTO(l.table, l.rec, { ...access, columns }).values };
  }
}
