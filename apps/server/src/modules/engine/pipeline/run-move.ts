import { type FactoryProvider, Inject, Injectable } from '@nestjs/common';
import type { PipelineStepResult } from '@wb/types';
import { sql, type Selectable, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { Actor } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB, States, Transitions, WorkflowRuns } from '../../../db/schema.generated';
import { RealtimeService } from '../../realtime/realtime.service';
import { jsonDiff } from '../json-diff';

export type RunRow = Selectable<WorkflowRuns>;
export type StateRow = Selectable<States>;
export type TransitionRow = Selectable<Transitions>;

/**
 * One state change of a run. `applyMove` is the one place a run's state changes (start, transition, signal, timer);
 * the caller has already done everything that belongs to the kind of move (the status column write of a start, the
 * pipeline of a transition) and passes its outcome here.
 */
export interface MoveSpec {
  /** The run as the caller read it: `run.lock_version` is the version the move is based on. */
  run: RunRow;
  from: StateRow | null;
  to: StateRow;
  transition: TransitionRow | null;
  kind: 'start' | 'transition' | 'signal' | 'timer';
  actor: Actor;
  input: Record<string, unknown>;
  /** Merged over `run.context` (shallow). */
  contextPatch: Record<string, unknown>;
  steps: PipelineStepResult[] | null;
  note: string | null;
  /**
   * The INBOUND chain: what caused this move (a start: the run's own depth and root; an invoke job or a signal: the job's
   * `depth` and root). The outbox writes the move's events one deeper, `chainFor(run, chain)` (Task 8).
   */
  chain: { depth: number; rootRunId: string };
}

export interface MoveResult {
  /** The run after the move (`lock_version + 1`, `status` from `to.kind`, `completed_at`). */
  run: RunRow;
  historyId: string;
  /** `jsonDiff(old context, new context)`, also stored on the history row. */
  changes: ReturnType<typeof jsonDiff>;
}

/**
 * Work that follows a move inside its transaction, run in ascending `order` (02 Track D notes, decided): timers cancel
 * 10, outbox 20, timers schedule 30. Each one is owned by a later task and plugs in through `RUN_MOVE_HOOKS`. A real hook is an `@Injectable()` class (it needs services) collected by the `RUN_MOVE_HOOKS` factory's `inject` list (Tasks 8, 16, 18b).
 */
export interface RunMoveHook {
  order: number;
  onMove(tx: Transaction<DB>, m: MoveSpec, r: MoveResult): Promise<void>;
}

export const RUN_MOVE_HOOKS = Symbol('RUN_MOVE_HOOKS');

/**
 * The multi-provider behind `RUN_MOVE_HOOKS` (Task 18b). Nest has no multi-providers, and the pipeline must not import the
 * outbox (`AutomationModule`) or the timers (`TimersModule`), so each of those modules registers its hook here through
 * `runMoveHookProvider`; `RUN_MOVE_HOOKS` is this registry's own array (the array a test may push to or replace). `applyMove`
 * sorts by `order` on every call, so the registration order does not matter.
 */
@Injectable()
export class RunMoveHookRegistry {
  readonly hooks: RunMoveHook[] = [];

  add(hook: RunMoveHook): void {
    if (this.hooks.includes(hook)) return;
    this.hooks.push(hook);
    this.hooks.sort((a, b) => a.order - b.order); // stable: the registry reads in order too
  }
}

/** A provider that adds the hook class `hook` (itself a provider of the calling module) to the `RunMoveHookRegistry`. */
export function runMoveHookProvider(hook: new (...args: never[]) => RunMoveHook): FactoryProvider<true> {
  return {
    provide: Symbol(`RUN_MOVE_HOOK:${hook.name}`),
    useFactory: (registry: RunMoveHookRegistry, h: RunMoveHook): true => {
      registry.add(h);
      return true;
    },
    inject: [RunMoveHookRegistry, hook],
  };
}

/** The timers hooks are `TimersCancelHook` / `TimersScheduleHook` (Task 16, `timers/timers.service.ts`); these no-ops are only the defaults of `defaultRunMoveHooks`. */
const timersCancelHook: RunMoveHook = { order: 10, onMove: async () => {} };
/** The outbox hook is `OutboxRunMoveHook` (Task 8, `automation/outbox.ts`); this no-op is only the default of `defaultRunMoveHooks`. */
const outboxHook: RunMoveHook = { order: 20, onMove: async () => {} };
const timersScheduleHook: RunMoveHook = { order: 30, onMove: async () => {} };

/** The hooks a module binds `RUN_MOVE_HOOKS` to: replace an entry when its task lands. */
export const defaultRunMoveHooks = (outbox: RunMoveHook = outboxHook, timersCancel: RunMoveHook = timersCancelHook, timersSchedule: RunMoveHook = timersScheduleHook): RunMoveHook[] => [timersCancel, outbox, timersSchedule];

const isEmpty = (o: Record<string, unknown>): boolean => Object.keys(o).length === 0;

/**
 * MIG1-T4: a run that moves or ends no longer has the timers an overdue adoption held back, so its overdue flag is cleared (the move's own
 * schedule hook starts the new state's timers). Under the run's lock like every move; one indexed update, nothing when not flagged.
 */
export async function clearMigrationOverdue(tx: Transaction<DB>, workspaceId: string, runId: string): Promise<void> {
  await sql`
    update public.migration_adoptions set migration_overdue = false, overdue_since = null
    where workspace_id = ${workspaceId}::uuid and run_id = ${runId}::uuid and migration_overdue`.execute(tx);
}

/** A run's `pending`/`enqueued` timers become `cancelled` (a `fired` timer stays). Returns how many changed. */
export async function cancelPendingTimers(tx: Transaction<DB>, workspaceId: string, runId: string): Promise<number> {
  await clearMigrationOverdue(tx, workspaceId, runId);
  const r = await sql<{ id: string }>`
    update public.run_timers set status = 'cancelled'
    where workspace_id = ${workspaceId}::uuid and run_id = ${runId}::uuid and status in ('pending', 'enqueued')
    returning id`.execute(tx);
  return r.rows.length;
}

@Injectable()
export class RunMove {
  constructor(
    @Inject(RUN_MOVE_HOOKS) private readonly hooks: RunMoveHook[],
    private readonly db: DbService,
    private readonly realtime: RealtimeService,
  ) {}

  /**
   * Updates the run (state, `context` merged, `lock_version + 1`, `status` from `to.kind`: `final` completes, `error`
   * fails, anything else runs; `completed_at`), inserts the `run_history` row (`changes` = `jsonDiff` of the context,
   * `input` null when empty), then runs the hooks in order. A run whose `lock_version` is no longer `m.run.lock_version`
   * is `409 row_changed`, a run that is no longer `running` (cancelled, completed, failed) is `409 run_not_running`;
   * nothing is written in either case.
   */
  async applyMove(tx: Transaction<DB>, m: MoveSpec): Promise<MoveResult> {
    const ws = m.run.workspace_id;
    const before = (m.run.context ?? {}) as Record<string, unknown>;
    const after = { ...before, ...m.contextPatch };
    const status = m.to.kind === 'final' ? 'completed' : m.to.kind === 'error' ? 'failed' : 'running';
    const run = await tx
      .updateTable('workflow_runs')
      .set({
        current_state_id: m.to.id,
        context: JSON.stringify(after),
        lock_version: sql<number>`lock_version + 1`,
        status,
        completed_at: status === 'running' ? null : sql<Date>`now()`,
      })
      .where('workspace_id', '=', ws)
      .where('id', '=', m.run.id)
      .where('lock_version', '=', m.run.lock_version)
      .where('status', '=', 'running')
      .returningAll()
      .executeTakeFirst();
    if (!run) {
      const now = await tx.selectFrom('workflow_runs').select('status').where('workspace_id', '=', ws).where('id', '=', m.run.id).executeTakeFirst();
      if (now && now.status !== 'running') throw new PlatformError('run_not_running', `The run is ${now.status}`, { status: now.status });
      throw new PlatformError('row_changed', 'The run changed since it was read', { runId: m.run.id });
    }

    const changes = jsonDiff(before, after);
    const history = await tx
      .insertInto('run_history')
      .values({
        workspace_id: ws,
        run_id: m.run.id,
        kind: m.kind,
        from_state_id: m.from?.id ?? null,
        to_state_id: m.to.id,
        transition_key: m.transition?.key ?? null,
        actor_kind: m.actor.kind,
        actor_id: m.actor.userId,
        note: m.note,
        input: isEmpty(m.input) ? null : JSON.stringify(m.input),
        changes: JSON.stringify(changes),
        steps: m.steps === null ? null : JSON.stringify(m.steps),
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const result: MoveResult = { run, historyId: history.id, changes };
    for (const hook of [...this.hooks].sort((a, b) => a.order - b.order)) await hook.onMove(tx, m, result);
    return result;
  }

  /**
   * The `notifyRun` seam: call it **after** the transaction that moved the run has committed (best effort, never
   * throws; the payload carries the commit LSN). The commit stage and the automatic transitions call it
   * for every run they move.
   */
  async notifyAfterCommit(workspaceId: string, runId: string): Promise<void> {
    await this.realtime.notifyRun(workspaceId, runId, this.db.lastCommitLsn() ?? null);
  }
}
