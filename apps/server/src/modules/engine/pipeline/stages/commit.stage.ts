import { linkStep } from '../../../../db/trace-links';
import type { CommitEffect, PipelineStepResult, RunSummaryDTO, TransitionResult } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../../common/errors';
import type { Actor } from '../../../../common/request-context';
import type { DbService } from '../../../../db/db.service';
import type { DB } from '../../../../db/schema.generated';
import type { AccessService } from '../../../access/access.service';
import type { AuditService } from '../../../workspace/audit.service';
import type { IdempotencyService } from '../../../idempotency/idempotency.service';
import { lockedAccessFor } from '../../../rows/row-lock-hidden';
import { toRowDTO } from '../../../rows/row-mapper';
import type { RowWriter } from '../../../rows/row-writer';
import type { TableCatalog } from '../../../tables/table-catalog';
import type { GraphRepo } from '../../graph.repo';
import type { RuleEnvLoader } from '../../rule-support';
import { type EffectScope, newChain, evaluateEffects, tailSteps } from '../effects/commit-effects';
import { type EffectPlan, lockRuns, lockSet, planTargets, readRow, type TargetRef, type TemplateFacts, workflowActor } from '../effects/effects-plan';
import type { PipelineContext } from '../pipeline-context';
import type { MoveResult, RunMove, RunRow, StateRow } from '../run-move';
import type { RunsService } from '../runs.service';
import { selectRowById } from '../../row-sql';
import { txNow } from '../../tx-now';
import { isObject } from '../../../../common/is-object';

/**
 * The commit found the row or the run changed since stages 1-4b read them (`seen`): the checks answered for data that is gone.
 * `409 row_changed`; `PipelineService.fire` catches it once and runs the stages again.
 */
export class RowChanged extends PlatformError {
  constructor(runId: string) {
    super('row_changed', 'Data changed, run the checks again', { runId });
  }
}

export interface CommitDeps {
  db: DbService;
  rows: RowWriter;
  move: RunMove;
  runs: RunsService;
  /** Task 12b: the effects read tables and fired runs' graphs. */
  catalog: TableCatalog;
  graphs: GraphRepo;
  /** Task 12c: `IdempotencyService.bind` in the commit transaction, and the caller's column access for the stored `TransitionResult`. */
  idempotency: Pick<IdempotencyService, 'bind'>;
  access: Pick<AccessService, 'effectiveAccess'>;
  /** A hand-fire (`p.handFire`) and a fallback fire (`p.fallback`) write their audit entry in the commit transaction. */
  audit: Pick<AuditService, 'write'>;
  /** Track R Task 55: resolves the rules a fired transition calls. */
  ruleEnv?: RuleEnvLoader;
}

/** What the caller of `fire` adds to the commit: the inbound chain and the job that carries the fire (signals). */
export interface CommitOptions {
  chain: { depth: number; rootRunId: string };
  job?: { id: string; idempotencyKey: string };
  /** The request's `Idempotency-Key` (Task 12c): bound in the commit transaction, which stores the `TransitionResult` with the move. */
  idempotencyKey?: string | null;
  /** Test seam (`PipelineHooks.afterPlan`): runs between the read-only plan and the locks. */
  afterPlan?: () => Promise<void>;
  /** Test seam (`PipelineHooks.afterLock`): runs after the row and run locks, before anything is evaluated or written. */
  afterLock?: () => Promise<void>;
}

export type CommitOutcome =
  | { replayed: false; move: MoveResult; summary: RunSummaryDTO; /** Set when `opts.idempotencyKey` is: the result stored with the commit. */ result?: TransitionResult; /** Runs moved by `fire_transition` effects (the caller notifies them and drives their automatic transitions after commit). */ firedRunIds: string[] }
  /** `opts.job` had already committed this fire (`jobs.result.runId`): nothing moved. */
  | { replayed: true; runId: string; summary: RunSummaryDTO };

/**
 * Stage 5 (spec §2.8.1): the whole move in ONE transaction (`withTenant` for a user, `withWorker` otherwise).
 *
 *  -1. `opts.idempotencyKey` (a user's `Idempotency-Key`): `IdempotencyService.bind` is the first statement, and the transaction's
 *     result is the `TransitionResult`, stored with the move (a repeat replays it; a rollback leaves no key).
 *  0. `opts.job`: `FOR UPDATE` the job's ledger row first (the only place `jobs` is ever locked before the row and the
 *     run, so no lock cycle); a recorded `result.runId` is a replay, answered without moving anything (Rev 7b F4).
 *  `statement_timeout` 5 s and `lock_timeout` 4.5 s, both transaction-local (`setCommitTimeouts`): a lock wait that runs out is 55P03,
 *  the retryable `lock_contention` the fire retries once; a slow statement is still `statement_timeout`. Then (Task 12b, Rev 7 H5/H10):
 *  1. PLAN (`planTargets`): the rows and runs the transition's effects touch, resolved read-only; no condition is evaluated
 *     and no value rendered (only a `lookup.value`, which names its row).
 *  2. LOCK: every row (own row plus the planned targets) in ONE `RowWriter.lockRows` call (table advisory locks sorted by table
 *     id, then rows by (table id, row id); the commit stage issues no `for update` of its own on data rows), then the runs (own
 *     and fired) by id.
 *  3. a run that is no longer `running` is `run_not_running`; the row `version` or the run's `lock_version` not equal to
 *     `seen` is `RowChanged` (`409 row_changed`); the plan resolved again under the locks that differs from the first is
 *     `RowChanged` too (the single retry re-plans).
 *  4. bound: `RowWriter.write(... {...values.columns, [statusKey]: to.key}, 'workflow', ...)`. The engine's own write:
 *     `skipAccess: 'engine_mapped'` (`values.columns` only holds contract-declared writable columns, Task 10 B1), and the
 *     status column is written here and nowhere else after the start.
 *  5. EFFECTS in declared order (`evaluateEffects`): conditions, values and lookup values are evaluated only now, over locked
 *     data. Any failure aborts the whole transaction.
 *  6. `RunMove.applyMove(kind 'transition' | 'signal' | 'timer')`: state, context, history with the step log, then the
 *     hooks (outbox of the post-actions, timers). The job's `result = {runId}` commits with it.
 * Nothing is written before step 4, so a `RowChanged` or a refusal leaves no trace.
 */
/** The commit's `statement_timeout`: every statement of the move answers within it. */
export const COMMIT_STATEMENT_TIMEOUT = '5s';
/**
 * The commit's `lock_timeout`, just under the statement timeout: a row lock another move holds (a for_each at its cap holds its rows for 7 to 11 s, #906) ends the
 * wait as `55P03`, which answers the retryable `409 lock_contention` ("another write holds a lock this one needs; try again", pg-errors.ts) after the one retry the
 * fire makes, instead of `57014` (`statement_timeout`, "the query took too long"). It sits under 5 s so the lock error wins the race the statement timeout would end,
 * and it is transaction-local, so only this commit's lock waits (rows, advisory locks) are bounded; nothing that finished within 5 s before is cut short by more than 0.5 s.
 */
export const COMMIT_LOCK_TIMEOUT = '4500ms';

/** `set local` both timeouts for the commit transaction (a `set_config` with `true` is transaction-local). */
export async function setCommitTimeouts(tx: Transaction<DB>): Promise<void> {
  await sql`select set_config('statement_timeout', ${COMMIT_STATEMENT_TIMEOUT}, true), set_config('lock_timeout', ${COMMIT_LOCK_TIMEOUT}, true)`.execute(tx);
}

export async function commitStage(p: PipelineContext, deps: CommitDeps, opts: CommitOptions): Promise<CommitOutcome> {
  const ws = p.ctx.workspaceId;
  // the caller's view of the row (hidden columns absent) for the stored result; read before the transaction opens
  const access = opts.idempotencyKey && p.table ? await deps.access.effectiveAccess(p.ctx, p.table.table.id) : null;
  let outcome: CommitOutcome | undefined;
  // with a key the transaction's result IS the `TransitionResult`: `bind`'s pre-commit hook stores it in `request_idempotency`
  const body = async (tx: Transaction<DB>): Promise<unknown> => {
    outcome = await commitIn(tx, p, deps, opts, access);
    return !outcome.replayed && outcome.result ? outcome.result : outcome;
  };
  await (p.ctx.actor.kind === 'user' ? deps.db.withTenant(p.ctx, body) : deps.db.withWorker(ws, p.ctx.requestId, body));
  return outcome as CommitOutcome;
}

async function commitIn(tx: Transaction<DB>, p: PipelineContext, deps: CommitDeps, opts: CommitOptions, access: Awaited<ReturnType<AccessService['effectiveAccess']>> | null): Promise<CommitOutcome> {
  const t0 = Date.now();
  const ws = p.ctx.workspaceId;
  // (Task 12c, Rev 7 H6) first statement: the key's row is written in the transaction that commits the move
  if (opts.idempotencyKey) await deps.idempotency.bind(tx, p.ctx, opts.idempotencyKey);
  const summaryOf = async (runId: string): Promise<RunSummaryDTO> => {
    const { context: _context, ...summary } = (await deps.runs.dto(tx, ws, runId)) as RunSummaryDTO & { context?: unknown };
    void _context;
    return summary;
  };

  if (opts.job) {
    // NOTE: `jobs` is locked BEFORE `lockRows` on purpose (the Task 12 order, kept so a redelivered job replays without
    // touching data locks); this deviates from the 12c text, which puts the row locks first. Safe: nothing else locks a
    // job row while holding a data-row lock.
    const job = await tx
      .selectFrom('jobs')
      .select(['id', 'result'])
      .where('workspace_id', '=', ws)
      .where('idempotency_key', '=', opts.job.idempotencyKey)
      .where('id', '=', opts.job.id)
      .forUpdate()
      .executeTakeFirst();
    if (!job) throw new PlatformError('internal', 'The job of this fire is not in the ledger');
    const prior = isObject(job.result) && typeof job.result.runId === 'string' ? job.result.runId : null;
    if (prior !== null) return { replayed: true, runId: prior, summary: await summaryOf(prior) };
  }

  // (tracing) a transition fired by a person is a step of that action: the root edge action -> run
  if (p.trigger === 'user') await linkStep(tx, ws, { kind: 'run', id: p.run.id }, 'transition');

  // the commit and everything it runs (effects included) answers within 5 s per statement, and a lock wait ends sooner than that as a lock error
  await setCommitTimeouts(tx);

  // ---- (1) plan: the rows and runs the effects touch, resolved read-only (no condition, no value rendered)
  const effects = (Array.isArray(p.transition.commit_effects) ? p.transition.commit_effects : []) as unknown as CommitEffect[];
  const effectDeps = { rows: deps.rows, move: deps.move, catalog: deps.catalog, graphs: deps.graphs, ...(deps.ruleEnv ? { ruleEnv: deps.ruleEnv } : {}) };
  const ownRef: TargetRef | null = p.table && p.run.row_id ? { tableId: p.table.table.id, rowId: p.run.row_id } : null;
  const statusKey = p.table ? ([...p.table.columnsByKey.values()].find((c) => c.id === p.run.status_column_id)?.key ?? null) : null;
  /**
   * `planned`: the row AS IT WILL BE WRITTEN (current cells, the transition's mapped columns and the new status), the view
   * the plan resolves `linkColumn` and `lookup` targets against, so a target that depends on a column this very transition sets
   * is planned and locked up front. A target that depends on `effects.*` results (an earlier effect's output) cannot be known
   * before those effects run: `RowWriter.write` locks it lazily, out of order (known gap, 03 Track D notes, for 12c). The exception is a step fired on a
   * row an earlier `create_row` makes: its targets are planned from the values the create renders (`planFiredOnCreated`).
   */
  const factsFor = async (runRow: RunRow, planned = false): Promise<TemplateFacts> => {
    const read = p.table && ownRef ? await readRow(tx, p.table, ownRef.rowId) : null;
    // with the row's own id, as the commit hands it to effects, so a target that reads `{{row.id}}` is planned against the real value
    const row = read && planned ? { ...read.values, ...(p.values.columns as Record<string, never>), ...(statusKey !== null ? { [statusKey]: p.toStateKey } : {}), ...(ownRef ? { id: ownRef.rowId } : {}) } : (read?.values ?? null);
    return {
      ws,
      run: runRow,
      workflowKey: p.version.workflow.key,
      transition: { key: p.transition.key, name: p.transition.name },
      fromKey: p.fromStateKey,
      toKey: p.toStateKey,
      table: p.table,
      rowId: ownRef?.rowId ?? null,
      row,
      input: p.input,
      calls: p.calls,
      now: await txNow(tx),
      ...(p.transformOutputs ? { transforms: p.transformOutputs } : {}),
      actor: p.ctx.actor,
    };
  };
  const NO_PLAN: EffectPlan = { rows: [], runIds: [], signature: '' };
  const plan = effects.length > 0 ? await planTargets(tx, effectDeps, await factsFor(p.run, true), effects) : NO_PLAN;
  await opts.afterPlan?.();

  // ---- (2) every row lock in ONE call (table advisory locks, then rows by (table id, row id): the only row-locking path), (3) then the runs by id
  const refs = lockSet(ownRef, plan);
  if (refs.length > 0) await deps.rows.lockRows(tx, refs);
  let rowVersion: number | null = null;
  if (p.table && ownRef) {
    const rec = (await selectRowById<{ version: string | number }>(p.table, ownRef.rowId, { columns: sql`version` }).execute(tx)).rows[0];
    if (!rec) throw new RowChanged(p.run.id);
    rowVersion = Number(rec.version);
  }
  if (plan.runIds.length > 0) await lockRuns(tx, ws, p.run.id, plan);
  const run = await tx
    .selectFrom('workflow_runs')
    .selectAll()
    .where('workspace_id', '=', ws)
    .where('id', '=', p.run.id)
    .$call((q) => (plan.runIds.length > 0 ? q : q.forNoKeyUpdate()))
    .executeTakeFirst();
  if (!run) throw new PlatformError('not_found', 'Not found');

  await opts.afterLock?.();

  // ---- (4) what the stages saw must still be true, and the effects must still touch what was locked
  if (run.status !== 'running') throw new PlatformError('run_not_running', `The run is ${run.status}`, { status: run.status });
  if (run.lock_version !== p.seen.lockVersion || rowVersion !== p.seen.rowVersion) throw new RowChanged(p.run.id);
  if (effects.length > 0 && (await planTargets(tx, effectDeps, await factsFor(run, true), effects)).signature !== plan.signature) throw new RowChanged(p.run.id);

  const states = await tx.selectFrom('states').selectAll().where('workspace_id', '=', ws).where('id', 'in', [run.current_state_id ?? p.transition.to_state_id, p.transition.to_state_id]).execute();
  const from = states.find((s) => s.id === run.current_state_id) ?? null;
  const to = states.find((s) => s.id === p.transition.to_state_id);
  if (!to) throw new PlatformError('internal', 'The target state of the transition is gone');

  // ---- (5) the row: mapped columns and the status column, as the workflow
  const actor: Actor = workflowActor(run.workflow_id, p.ctx.actor.userId);
  let rowAfter: Record<string, unknown> | null = null;
  if (p.table && p.run.row_id) {
    if (statusKey === null) throw new PlatformError('internal', 'The status column of the binding is gone');
    const written = await deps.rows.write(tx, p.table, p.run.row_id, { ...p.values.columns, [statusKey]: to.key }, 'workflow', actor, {
      expectedVersion: p.seen.rowVersion ?? undefined,
      runId: run.id,
      skipAccess: 'engine_mapped',
      depth: opts.chain.depth,
      rootRunId: opts.chain.rootRunId,
    });
    // the row's own id too, as checks and start effects see it: an effect can link a row it creates back to this one (`{{row.id}}`)
    rowAfter = { ...written.values, id: p.run.row_id };
  }

  // ---- (6) effects in declared order, over the locked data (conditions, values and lookup values are evaluated only now)
  const fired: string[] = [];
  let effectSteps: PipelineStepResult[] = [];
  if (effects.length > 0) {
    const scope: EffectScope = { ...(await factsFor(run)), row: rowAfter as EffectScope['row'], ctx: p.ctx, services: p.services, ...(p.ruleEnv ? { rules: p.ruleEnv } : {}) };
    effectSteps = await evaluateEffects(tx, effectDeps, scope, effects, newChain(opts.chain, { workflowId: run.workflow_id, transitionKey: p.transition.key, runId: run.id }), fired);
  }

  // ---- (7) the move
  const steps: PipelineStepResult[] = [
    ...p.steps,
    ...effectSteps,
    { stage: 'commit', status: 'passed', durationMs: Date.now() - t0 },
    ...(await tailSteps(tx, ws, run, from as StateRow | null, p.transition, to as StateRow)),
  ];
  p.steps = steps;
  const move = await deps.move.applyMove(tx, {
    run,
    from: from as StateRow | null,
    to: to as StateRow,
    transition: p.transition,
    kind: p.trigger === 'signal' ? 'signal' : p.trigger === 'timer' ? 'timer' : 'transition',
    actor: p.ctx.actor,
    input: p.input,
    contextPatch: p.values.context,
    steps,
    note: p.handFire ? `Hand-fired by ${p.ctx.actor.userId ?? p.ctx.actor.kind}${p.handFire.forced ? ` (forced): ${p.handFire.reason}` : ''}` : null,
    chain: opts.chain,
  });
  if (p.handFire) {
    // (human decision 1 Oct 2026) audited with the run_history row (the `hand_fire` step has the same facts), same transaction
    await deps.audit.write(tx, p.ctx, {
      action: 'run.hand_fire',
      targetType: 'run',
      targetId: run.id,
      data: {
        transition: p.transition.key,
        from: p.fromStateKey,
        to: p.toStateKey,
        hand_fired: true,
        forced: p.handFire.forced,
        ...(p.handFire.reason ? { reason: p.handFire.reason } : {}),
        bypassed: p.handFire.bypassed,
        historyId: move.historyId,
      },
    });
  }
  if (p.fallback) {
    // the move is the system's own, answering a failure policy (it bypasses allowedRoles by design): audited with the run_history row, in this transaction,
    // so it records a move that happened. Facts only: the failure's message is never written.
    await deps.audit.write(tx, p.ctx, {
      action: 'run.fallback_fire',
      targetType: 'run',
      targetId: run.id,
      data: {
        transition: p.transition.key,
        from: p.fromStateKey,
        to: p.toStateKey,
        via: 'fallback',
        ...(p.fallback.failedTransition ? { failedTransition: p.fallback.failedTransition } : {}),
        ...(p.fallback.code ? { failureCode: p.fallback.code } : {}),
        historyId: move.historyId,
      },
    });
  }
  if (opts.job) {
    await tx
      .updateTable('jobs')
      .set({ result: sql<string>`cast(${JSON.stringify({ runId: run.id })} as jsonb)` })
      .where('workspace_id', '=', ws)
      .where('id', '=', opts.job.id)
      .execute();
  }
  const summary = await summaryOf(run.id);
  let result: TransitionResult | undefined;
  if (opts.idempotencyKey) {
    const rec = p.table && p.run.row_id ? (await selectRowById(p.table, p.run.row_id).execute(tx)).rows[0] : undefined;
    result = { committed: true, run: summary, row: rec && p.table && access ? toRowDTO(p.table, rec, await lockedAccessFor(tx, p.table, rec, access, p.ctx.actor)) : null, steps, warnings: p.warnings };
  }
  return { replayed: false, move, summary, ...(result ? { result } : {}), firedRunIds: fired };
}
