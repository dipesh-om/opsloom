import { Injectable } from '@nestjs/common';
import { type MigrationBulkRunsRequest, type MigrationBulkRunsResult, type MigrationRunItem, type MigrationRunsRequest, type MigrationRunsResult, uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { assertMigrationToken, type MigrationWriteToken } from '../../rows/migration-token';
import { tableRef } from '../../tables/ddl/physical';
import { TableCatalog } from '../../tables/table-catalog';
import { isPgError } from '../../../db/pg-errors';
import { toRowDTO } from '../../rows/row-mapper';
import { selectRowById } from '../row-sql';
import { correlationKeyFor } from '../pipeline/start-run.service';
import { RunSequence } from '../pipeline/run-sequence';
import type { RunRow } from '../pipeline/run-move';
import { newScheduleCache, type ScheduleCache, TimersService } from '../timers/timers.service';

/** A reason an item cannot be adopted. Nothing is written when any item has one. */
export type AdoptionReason =
  | 'workflow_not_found'
  | 'workflow_not_bound'
  | 'version_not_usable'
  | 'unknown_state'
  | 'error_state'
  | 'future_started_at'
  | 'bad_state_entered_at'
  | 'row_not_found'
  | 'not_migrated_row'
  | 'has_prior_run'
  | 'live_run'
  | 'adoption_conflict'
  | 'user_modified'
  | 'prior_actor_required'
  | 'prior_actor_unknown_key'
  | 'prior_actor_not_applicable'
  | 'prior_actor_duplicate'
  | 'prior_actor_not_member'
  | 'assignees_required'
  | 'assignee_not_member'
  | 'context_too_large';

/** Reasons that describe the state of the data (409), not the shape of the request (422). */
const CONFLICTS = new Set<AdoptionReason>(['has_prior_run', 'live_run', 'adoption_conflict', 'not_migrated_row', 'user_modified']);
const CONTEXT_MAX_BYTES = 64 * 1024;

/** Writes the status column through `RowWriter` with the migration origin; supplied by `modules/migration`, the only caller allowed to name that origin. */
/**
 * A racing writer (another runs batch, a user start, a hand-added assignee) lost the unique key (23505), or the two transactions waited for
 * each other's row locks (40P01; the prefetch locks the batch's rows before the run inserts, a start inserts the run first): a conflict, not a
 * 500. Postgres has already rolled the whole transaction back in both cases, so the request is safe to retry.
 */
export function adoptionRace(err: unknown, index: number): PlatformError | null {
  if (!isPgError(err) || (err.code !== '23505' && err.code !== '40P01')) return null;
  return new PlatformError('conflict', 'A concurrent change conflicts with this adoption; retry', { reason: 'adoption_race', items: [{ index, reason: 'adoption_conflict' }] });
}

/** (MIG1-T2) Writes the status columns of many just-adopted runs (set-based where the table allows), one result per entry; supplied by `modules/migration`. */
export type WriteStatuses = (table: Awaited<ReturnType<TableCatalog['load']>>, entries: { rowId: string; runId: string; column: string; value: string }[]) => Promise<{ ok: boolean; reason?: string }[]>;

export type WriteStatus = (table: Awaited<ReturnType<TableCatalog['load']>>, rowId: string, values: Record<string, unknown>, runId: string) => Promise<unknown>;

interface WorkflowRow {
  id: string;
  key: string;
  archived_at: Date | null;
  published_version_id: string | null;
  correlation_path: string | null;
}

interface Plan {
  index: number;
  item: MigrationRunItem;
  workflow: { id: string; key: string; correlationPath: string | null };
  versionId: string;
  state: { id: string; key: string; kind: string };
  statusColumn: { id: string; key: string };
  startedAt: Date;
  enteredAt: Date;
  priorActors: { transitionKey: string; userId: string }[];
  assignees: string[];
  /** (MIG1-T3) Set when the row is already adopted in another state and the run may be moved to this one. */
  move?: MovePlan;
}

/** (MIG1-T3) What a move needs to know about the run it moves: where it is, which batch holds the adoption, who is on record already. */
interface MovePlan {
  runId: string;
  fromStateId: string;
  fromStateKey: string;
  batchId: string;
  /** The item names assignees: they replace the row's current ones. Without them the current assignees stay. */
  replaceAssignees: boolean;
  /** Four-eyes actors already on the run's `migrated` history, per transition key: not written twice. */
  have: Map<string, Set<string>>;
}

interface Graph {
  states: Map<string, { id: string; key: string; kind: string }>;
  transitions: { key: string; from: string | null; to: string; requireAssignee: boolean; notActorOf: string | null }[];
}

/**
 * CE-M2 (docs/architecture/design/ce-m1-m2-import-mode.md section 5): create a run at a given state for a row an import wrote, with none of
 * the effects of starting one. It creates the run row directly, writes the status column through `RowWriter` (origin
 * `migration`, with the batch token), records the history that keeps four-eyes honest, and schedules only that state's timers.
 * No `RunMove`, no outbox, no events, no start checks, no enter-emitters, no realtime. The caller (`modules/migration`) has
 * already checked the window, the key and the batch and holds the token; every write here goes through it.
 */
@Injectable()
export class AdoptRunService {
  constructor(
    private readonly catalog: TableCatalog,
    private readonly sequence: RunSequence,
    private readonly timers: TimersService,
  ) {}

  async adopt(tx: Transaction<DB>, ctx: TenantContext, token: MigrationWriteToken, batch: { id: string; tableId: string }, req: MigrationRunsRequest, writeStatus: WriteStatus): Promise<MigrationRunsResult> {
    const ws = ctx.workspaceId;
    assertMigrationToken(token, ws);
    if (token.batchId !== batch.id) throw new PlatformError('internal', 'The migration token belongs to another batch');
    const table = await this.catalog.load(tx, batch.tableId, { workspaceId: ws });
    // ---- 1. validate every item first; nothing is written unless all of them are fine
    const { errors, plans, unchanged } = await this.#validate(tx, ws, table, token, req.items);
    if (errors.length > 0) {
      const code = errors.every((e) => CONFLICTS.has(e.reason)) ? 'conflict' : 'invalid_values';
      throw new PlatformError(code, 'Some runs cannot be adopted; nothing was written', { items: errors });
    }

    // ---- 2. write
    const moves = plans.filter((p) => p.move);
    const fresh = plans.filter((p) => !p.move);
    // run numbers: one statement per workflow, handed out in plan order
    const wanted = new Map<string, number>();
    for (const p of fresh) wanted.set(p.workflow.id, (wanted.get(p.workflow.id) ?? 0) + 1);
    const numbers = new Map<string, number[]>();
    for (const [workflowId, count] of wanted) numbers.set(workflowId, await this.sequence.nextRunNos(tx, ws, workflowId, count));
    const timerCache = newScheduleCache();
    for (const p of fresh) {
      try {
        await this.#write(tx, ctx, token, table, p, numbers.get(p.workflow.id)!.shift()!, req.timerPolicy, writeStatus, timerCache);
      } catch (err) {
        const race = adoptionRace(err, p.index);
        if (race) throw race;
        throw err;
      }
    }
    if (moves.length > 0) {
      // the single route stops at the first refused status write (it throws), where the bulk route reports that item alone
      const oneByOne: WriteStatuses = async (tbl, entries) => {
        for (const e of entries) await writeStatus(tbl, e.rowId, { [e.column]: e.value }, e.runId);
        return entries.map(() => ({ ok: true }));
      };
      try {
        await this.#moveMany(tx, ctx, token, table, moves, req.timerPolicy, oneByOne, []);
      } catch (err) {
        const race = adoptionRace(err, moves[0]!.index);
        if (race) throw race;
        throw err;
      }
    }
    return { adopted: fresh.length, unchanged: unchanged.length, moved: moves.length };
  }

  /**
   * (MIG1-T2) `adopt` for up to 5000 items where an item that cannot be adopted is refused alone (the answer has one entry per item, in
   * request order) and the rest commit. The checks are `adopt`'s own (`#validate`: one read per table for the adoptions, rows, history and
   * runs; an item with several reasons reports the first). The writes are set statements: one run-number statement per workflow, one
   * insert each for `workflow_runs`, `migration_adoptions`, the `migrated` `run_history` rows and the assignees, and the status columns
   * through `writeStatuses`. A status write the row writer refuses takes its run and adoption out again (nothing else is written for it yet).
   * Timers are scheduled per running run exactly as `adopt` does (Task 4 batches them). A lost unique key or a deadlock is a whole-call
   * conflict, as in `adopt`. A row already adopted in another state is moved (`#moveMany`) when only migrations wrote its run and row, else refused `user_modified`.
   */
  async adoptMany(tx: Transaction<DB>, ctx: TenantContext, token: MigrationWriteToken, batch: { id: string; tableId: string }, req: MigrationBulkRunsRequest, writeStatuses: WriteStatuses): Promise<MigrationBulkRunsResult> {
    const ws = ctx.workspaceId;
    assertMigrationToken(token, ws);
    if (token.batchId !== batch.id) throw new PlatformError('internal', 'The migration token belongs to another batch');
    const table = await this.catalog.load(tx, batch.tableId, { workspaceId: ws });
    const { errors, plans, unchanged } = await this.#validate(tx, ws, table, token, req.items);
    const results: MigrationBulkRunsResult['results'] = req.items.map((i) => ({ rowId: i.rowId, status: 'refused', reason: 'internal' }));
    for (const index of unchanged) results[index] = { rowId: req.items[index]!.rowId, status: 'unchanged' };
    const refusedAt = new Set<number>();
    for (const e of errors) {
      if (refusedAt.has(e.index)) continue;
      refusedAt.add(e.index);
      results[e.index] = { rowId: req.items[e.index]!.rowId, status: 'refused', reason: e.reason };
    }
    let live = plans.filter((p) => !p.move);
    let moved = plans.filter((p) => p.move);
    try {
      if (live.length > 0) live = await this.#writeMany(tx, ctx, token, table, live, req.timerPolicy, writeStatuses, results);
      if (moved.length > 0) moved = await this.#moveMany(tx, ctx, token, table, moved, req.timerPolicy, writeStatuses, results);
    } catch (err) {
      const race = adoptionRace(err, 0);
      if (race) throw race;
      throw err;
    }
    for (const p of live) results[p.index] = { rowId: p.item.rowId, status: 'adopted' };
    for (const p of moved) results[p.index] = { rowId: p.item.rowId, status: 'moved' };
    const n = { adopted: 0, unchanged: 0, moved: 0, refused: 0 };
    for (const r of results) n[r.status]++;
    return { results, ...n };
  }

  /**
   * (MIG1-T3) Moves already-adopted runs to the state the item names, for `adopt` and `adoptMany`. The caller has checked that only
   * migrations wrote the run's history and the row's (`#validate`, `user_modified` otherwise). Per run: the adoption passes to this
   * batch with the new state key (the row writer lets a batch set the status column only of a run it adopted), the status column is
   * written with the migration origin, then the run takes the new version, state and status (a final state completes it, any other
   * state runs it again), a `migrated` history row carries `changes.move = { from, to }`, the actors not yet on record are added, assignees
   * the item names replace the row's current ones, and the pending timers are cancelled and the new state's scheduled by the timer policy.
   * No `RunMove`, no outbox, no event, no notification, no ledger posting. A status write the row writer refuses (bulk) hands the adoption
   * back and leaves the run as it was; the rest commit.
   */
  async #moveMany(
    tx: Transaction<DB>,
    ctx: TenantContext,
    token: MigrationWriteToken,
    table: Awaited<ReturnType<TableCatalog['load']>>,
    plans: Plan[],
    policy: MigrationRunsRequest['timerPolicy'],
    writeStatuses: WriteStatuses,
    results: MigrationBulkRunsResult['results'] | [],
  ): Promise<Plan[]> {
    const ws = ctx.workspaceId;
    await sql`
      update public.migration_adoptions a set batch_id = ${token.batchId}::uuid, state_key = x.state_key
      from jsonb_to_recordset(${JSON.stringify(plans.map((p) => ({ run_id: p.move!.runId, state_key: p.state.key })))}::jsonb) as x(run_id uuid, state_key text)
      where a.workspace_id = ${ws}::uuid and a.run_id = x.run_id`.execute(tx);
    for (const p of plans) token.memo.adopted.add(p.move!.runId);
    const written = await writeStatuses(
      table,
      plans.map((p) => ({ rowId: p.item.rowId, runId: p.move!.runId, column: p.statusColumn.key, value: p.state.key })),
    );
    const keep: Plan[] = [];
    const back: { run_id: string; batch_id: string; state_key: string }[] = [];
    plans.forEach((p, i) => {
      if (written[i]?.ok) keep.push(p);
      else {
        back.push({ run_id: p.move!.runId, batch_id: p.move!.batchId, state_key: p.move!.fromStateKey });
        (results as MigrationBulkRunsResult['results'])[p.index] = { rowId: p.item.rowId, status: 'refused', reason: written[i]?.reason ?? 'internal' };
        token.memo.adopted.delete(p.move!.runId);
      }
    });
    if (back.length > 0) {
      await sql`
        update public.migration_adoptions a set batch_id = x.batch_id, state_key = x.state_key
        from jsonb_to_recordset(${JSON.stringify(back)}::jsonb) as x(run_id uuid, batch_id uuid, state_key text)
        where a.workspace_id = ${ws}::uuid and a.run_id = x.run_id`.execute(tx);
    }
    if (keep.length === 0) return keep;

    const final = (p: Plan): boolean => p.state.kind === 'final';
    const runRows = keep.map((p) => ({
      id: p.move!.runId,
      version_id: p.versionId,
      status: final(p) ? 'completed' : 'running',
      current_state_id: p.state.id,
      started_at: p.startedAt.toISOString(),
      completed_at: final(p) ? p.startedAt.toISOString() : null,
      context: p.item.context === undefined ? null : p.item.context,
    }));
    const runs = (
      await sql<RunRow>`
        update public.workflow_runs r set version_id = x.version_id, status = x.status, current_state_id = x.current_state_id, started_at = x.started_at, completed_at = x.completed_at,
          context = coalesce(x.context, r.context), lock_version = r.lock_version + 1
        from jsonb_to_recordset(${JSON.stringify(runRows)}::jsonb) as x(id uuid, version_id uuid, status text, current_state_id uuid, started_at timestamptz, completed_at timestamptz, context jsonb)
        where r.workspace_id = ${ws}::uuid and r.id = x.id
        returning r.*`.execute(tx)
    ).rows;
    const byId = new Map(runs.map((r) => [r.id, r]));

    const hist: Record<string, unknown>[] = [];
    const assigneesNew: Record<string, unknown>[] = [];
    const replaceRows: { row_id: string; status_column_id: string }[] = [];
    for (const p of keep) {
      const m = p.move!;
      hist.push({
        n: hist.length,
        run_id: m.runId,
        from_state_id: m.fromStateId,
        to_state_id: p.state.id,
        transition_key: null,
        actor_kind: 'system',
        actor_id: token.systemUserId,
        changes: { move: { from: m.fromStateKey, to: p.state.key } },
        created_at: p.enteredAt.toISOString(),
      });
      for (const a of p.priorActors) {
        if (m.have.get(a.transitionKey)?.has(a.userId)) continue;
        hist.push({ n: hist.length, run_id: m.runId, from_state_id: null, to_state_id: null, transition_key: a.transitionKey, actor_kind: 'user', actor_id: a.userId, changes: null, created_at: null });
      }
      if (m.replaceAssignees) {
        replaceRows.push({ row_id: p.item.rowId, status_column_id: p.statusColumn.id });
        for (const userId of p.assignees) assigneesNew.push({ n: assigneesNew.length, row_id: p.item.rowId, status_column_id: p.statusColumn.id, user_id: userId });
      }
    }
    await sql`
      insert into public.run_history (workspace_id, run_id, kind, from_state_id, to_state_id, transition_key, actor_kind, actor_id, note, changes, created_at)
      select ${ws}::uuid, x.run_id, 'migrated', x.from_state_id, x.to_state_id, x.transition_key, x.actor_kind, x.actor_id, ${token.batchId}, x.changes, coalesce(x.created_at, now())
      from jsonb_to_recordset(${JSON.stringify(hist)}::jsonb) as x(n int, run_id uuid, from_state_id uuid, to_state_id uuid, transition_key text, actor_kind text, actor_id uuid, changes jsonb, created_at timestamptz)
      order by x.n`.execute(tx);
    if (replaceRows.length > 0) {
      await sql`
        delete from public.row_assignees a using jsonb_to_recordset(${JSON.stringify(replaceRows)}::jsonb) as x(row_id uuid, status_column_id uuid)
        where a.workspace_id = ${ws}::uuid and a.table_id = ${table.table.id}::uuid and a.row_id = x.row_id and a.status_column_id = x.status_column_id`.execute(tx);
    }
    if (assigneesNew.length > 0) {
      await sql`
        insert into public.row_assignees (workspace_id, table_id, row_id, status_column_id, user_id, assigned_by)
        select ${ws}::uuid, ${table.table.id}::uuid, x.row_id, x.status_column_id, x.user_id, ${token.systemUserId}::uuid
        from jsonb_to_recordset(${JSON.stringify(assigneesNew)}::jsonb) as x(n int, row_id uuid, status_column_id uuid, user_id uuid)
        order by x.n`.execute(tx);
    }
    // the old state's timers end; the new state's are scheduled as an adoption would (a final state has none to run)
    await sql`
      update public.run_timers set status = 'cancelled'
      where workspace_id = ${ws}::uuid and run_id = any(${keep.map((p) => p.move!.runId)}::uuid[]) and status in ('pending', 'enqueued')`.execute(tx);
    // MIG1-T4: a held (overdue) run that moves is no longer held; the hold rule is judged again for the new state, as an adoption would
    await sql`
      update public.migration_adoptions set migration_overdue = false, overdue_since = null
      where workspace_id = ${ws}::uuid and run_id = any(${keep.map((p) => p.move!.runId)}::uuid[]) and migration_overdue`.execute(tx);
    const timerCache = newScheduleCache();
    const held: { run_id: string; since: string }[] = [];
    for (const p of keep) {
      const run = byId.get(p.move!.runId)!;
      if (run.status === 'running') await this.#timers(tx, run, p, policy, timerCache, held);
    }
    if (held.length > 0) {
      await sql`
        update public.migration_adoptions a set migration_overdue = true, overdue_since = x.since
        from jsonb_to_recordset(${JSON.stringify(held)}::jsonb) as x(run_id uuid, since timestamptz)
        where a.workspace_id = ${ws}::uuid and a.run_id = x.run_id`.execute(tx);
    }
    return keep;
  }

  /** The set-based write of `adoptMany`; returns the plans that were adopted (a plan whose status write was refused is marked in `results`). */
  async #writeMany(
    tx: Transaction<DB>,
    ctx: TenantContext,
    token: MigrationWriteToken,
    table: Awaited<ReturnType<TableCatalog['load']>>,
    plans: Plan[],
    policy: MigrationRunsRequest['timerPolicy'],
    writeStatuses: WriteStatuses,
    results: MigrationBulkRunsResult['results'],
  ): Promise<Plan[]> {
    const ws = ctx.workspaceId;
    const wanted = new Map<string, number>();
    for (const p of plans) wanted.set(p.workflow.id, (wanted.get(p.workflow.id) ?? 0) + 1);
    const numbers = new Map<string, number[]>();
    for (const [workflowId, count] of wanted) numbers.set(workflowId, await this.sequence.nextRunNos(tx, ws, workflowId, count));
    const rows: { id: string; run_no: number; workflow_id: string; row_id: string; state_key: string; [k: string]: unknown }[] = [];
    for (const p of plans) {
      const id = uuidv7();
      const status = p.state.kind === 'final' ? 'completed' : 'running';
      const correlation = await this.#correlation(tx, token, table, p);
      rows.push({
        id,
        run_no: numbers.get(p.workflow.id)!.shift()!,
        workflow_id: p.workflow.id,
        version_id: p.versionId,
        status,
        current_state_id: p.state.id,
        context: p.item.context ?? {},
        started_at: p.startedAt.toISOString(),
        completed_at: status === 'completed' ? p.startedAt.toISOString() : null,
        correlation_key: correlation ?? id,
        row_id: p.item.rowId,
        status_column_id: p.statusColumn.id,
        state_key: p.state.key,
      });
    }
    const runs = (
      await sql<RunRow>`
        insert into public.workflow_runs (workspace_id, id, run_no, workflow_id, version_id, status, current_state_id, context, started_at, completed_at, lock_version, correlation_key, root_run_id, started_by, started_by_roles, depth, table_id, row_id, status_column_id)
        select ${ws}::uuid, x.id, x.run_no, x.workflow_id, x.version_id, x.status, x.current_state_id, x.context, x.started_at, x.completed_at, 1, x.correlation_key, x.id, ${token.systemUserId}::uuid, '{}'::text[], 0, ${table.table.id}::uuid, x.row_id, x.status_column_id
        from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as x(id uuid, run_no bigint, workflow_id uuid, version_id uuid, status text, current_state_id uuid, context jsonb, started_at timestamptz, completed_at timestamptz, correlation_key text, row_id uuid, status_column_id uuid)
        returning *`.execute(tx)
    ).rows;
    const byId = new Map(runs.map((r) => [r.id, r]));
    await sql`
      insert into public.migration_adoptions (workspace_id, workflow_id, table_id, row_id, run_id, batch_id, state_key)
      select ${ws}::uuid, x.workflow_id, ${table.table.id}::uuid, x.row_id, x.id, ${token.batchId}::uuid, x.state_key
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as x(id uuid, workflow_id uuid, row_id uuid, state_key text)`.execute(tx);
    for (const r of rows) token.memo.adopted.add(r.id);

    // the status columns; a refusal takes that run and its adoption out again
    const written = await writeStatuses(
      table,
      plans.map((p, i) => ({ rowId: p.item.rowId, runId: rows[i]!.id, column: p.statusColumn.key, value: p.state.key })),
    );
    const keep: { p: Plan; id: string }[] = [];
    const drop: string[] = [];
    plans.forEach((p, i) => {
      if (written[i]?.ok) keep.push({ p, id: rows[i]!.id });
      else {
        drop.push(rows[i]!.id);
        results[p.index] = { rowId: p.item.rowId, status: 'refused', reason: written[i]?.reason ?? 'internal' };
      }
    });
    if (drop.length > 0) {
      // the adoptions go with their runs (foreign key cascade; the app role has no delete grant on them)
      await sql`delete from public.workflow_runs where workspace_id = ${ws}::uuid and id = any(${drop}::uuid[])`.execute(tx);
    }

    // 1 + N history entries per run, then the assignees
    const hist: Record<string, unknown>[] = [];
    const assignees: Record<string, unknown>[] = [];
    for (const { p, id } of keep) {
      hist.push({ n: hist.length, run_id: id, transition_key: null, to_state_id: p.state.id, actor_kind: 'system', actor_id: token.systemUserId, created_at: p.enteredAt.toISOString() });
      for (const a of p.priorActors) hist.push({ n: hist.length, run_id: id, transition_key: a.transitionKey, to_state_id: null, actor_kind: 'user', actor_id: a.userId, created_at: null });
      for (const userId of p.assignees) assignees.push({ n: assignees.length, row_id: p.item.rowId, status_column_id: p.statusColumn.id, user_id: userId });
    }
    if (hist.length > 0) {
      await sql`
        insert into public.run_history (workspace_id, run_id, kind, from_state_id, to_state_id, transition_key, actor_kind, actor_id, note, created_at)
        select ${ws}::uuid, x.run_id, 'migrated', null, x.to_state_id, x.transition_key, x.actor_kind, x.actor_id, ${token.batchId}, coalesce(x.created_at, now())
        from jsonb_to_recordset(${JSON.stringify(hist)}::jsonb) as x(n int, run_id uuid, transition_key text, to_state_id uuid, actor_kind text, actor_id uuid, created_at timestamptz)
        order by x.n`.execute(tx);
    }
    if (assignees.length > 0) {
      await sql`
        insert into public.row_assignees (workspace_id, table_id, row_id, status_column_id, user_id, assigned_by)
        select ${ws}::uuid, ${table.table.id}::uuid, x.row_id, x.status_column_id, x.user_id, ${token.systemUserId}::uuid
        from jsonb_to_recordset(${JSON.stringify(assignees)}::jsonb) as x(n int, row_id uuid, status_column_id uuid, user_id uuid)
        order by x.n`.execute(tx);
    }
    // only that state's timers, as `adopt` does
    const timerCache = newScheduleCache();
    const held: { run_id: string; since: string }[] = [];
    for (const { p, id } of keep) {
      const run = byId.get(id)!;
      if (run.status === 'running') await this.#timers(tx, run, p, policy, timerCache, held);
    }
    if (held.length > 0) {
      // one statement for every held run (a millisecond-precision instant is what a timestamptz round-trips from JS anyway)
      await sql`
        update public.migration_adoptions a set migration_overdue = true, overdue_since = x.since
        from jsonb_to_recordset(${JSON.stringify(held)}::jsonb) as x(run_id uuid, since timestamptz)
        where a.workspace_id = ${ws}::uuid and a.run_id = x.run_id`.execute(tx);
    }
    return keep.map((k) => k.p);
  }

  /**
   * The per-item checks shared by `adopt` and `adoptMany`: every item is judged against what the batched reads found, and comes back
   * as a plan (to write), as `unchanged` (already adopted in that state) or as one or more reasons. Nothing is written.
   */
  async #validate(tx: Transaction<DB>, ws: string, table: Awaited<ReturnType<TableCatalog['load']>>, token: MigrationWriteToken, items: MigrationRunItem[]) {
    const now = (await sql<{ now: Date }>`select now() as now`.execute(tx)).rows[0]!.now;

    const errors: { index: number; reason: AdoptionReason; detail?: string }[] = [];
    const plans: Plan[] = [];
    const unchanged: number[] = [];
    const seen = new Set<string>();
    const graphs = new Map<string, Graph>();
    const known = await this.#prefetch(tx, ws, table, token, items);
    const workflows = new Map<string, Promise<{ wf: WorkflowRow; binding: { status_column_id: string } | undefined; column: { key: string } | undefined } | undefined>>();
    const versions = new Map<string, Promise<{ id: string } | undefined>>();
    const members = new Map<string, boolean>();
    for (const [index, item] of items.entries()) {
      const fail = (reason: AdoptionReason, detail?: string): void => void errors.push({ index, reason, ...(detail ? { detail } : {}) });
      const dupe = `${item.workflowId}/${item.rowId}`;
      if (seen.has(dupe)) {
        fail('adoption_conflict', 'the same workflow and row appear twice in one request');
        continue;
      }
      seen.add(dupe);
      // a workflow, its binding to this table and its status column are the same for every item of the request: read once
      let loaded = workflows.get(item.workflowId);
      if (!loaded) {
        loaded = this.#workflow(tx, ws, table.table.id, item.workflowId);
        workflows.set(item.workflowId, loaded);
      }
      const found = await loaded;
      const wf = found?.wf;
      if (!found || !wf || wf.archived_at !== null) {
        fail('workflow_not_found');
        continue;
      }
      const binding = found.binding;
      if (!binding) {
        fail('workflow_not_bound');
        continue;
      }
      const versionKey = `${wf.id}:${item.versionNo ?? ''}`;
      let pending = versions.get(versionKey);
      if (!pending) {
        pending = this.#version(tx, ws, wf, item.versionNo);
        versions.set(versionKey, pending);
      }
      const version = await pending;
      if (!version) {
        fail('version_not_usable');
        continue;
      }
      const graph = await this.#graph(tx, ws, version.id, graphs);
      const state = graph.states.get(item.stateKey);
      if (!state) {
        fail('unknown_state');
        continue;
      }
      if (state.kind === 'error') {
        fail('error_state');
        continue;
      }
      const startedAt = new Date(item.startedAt);
      const enteredAt = new Date(item.stateEnteredAt ?? item.startedAt);
      if (startedAt.getTime() > now.getTime()) {
        fail('future_started_at');
        continue;
      }
      if (enteredAt.getTime() < startedAt.getTime() || enteredAt.getTime() > now.getTime()) {
        fail('bad_state_entered_at');
        continue;
      }
      if (item.context !== undefined && Buffer.byteLength(JSON.stringify(item.context)) > CONTEXT_MAX_BYTES) {
        fail('context_too_large');
        continue;
      }

      // idempotency: an adopted row answers with its run; another state moves the run (MIG1-T3) if nobody but a migration has touched the run or the row
      const adopted = known.adoptions.get(`${wf.id}/${item.rowId}`.toLowerCase());
      let move: MovePlan | undefined;
      if (adopted) {
        if (adopted.state_key === item.stateKey) {
          unchanged.push(index);
          continue;
        }
        if (!known.rows.get(item.rowId.toLowerCase())) {
          fail('row_not_found');
          continue;
        }
        const run = known.adoptedRuns.get(adopted.run_id);
        const rowHist = known.history.get(item.rowId.toLowerCase()) ?? { total: 0, other: 0 };
        if (!run || run.touched || rowHist.other > 0 || (run.status !== 'running' && run.status !== 'completed')) {
          fail('user_modified', `adopted at "${adopted.state_key}", changed since`);
          continue;
        }
        move = {
          runId: adopted.run_id,
          fromStateId: run.stateId,
          fromStateKey: adopted.state_key,
          batchId: adopted.batch_id,
          replaceAssignees: item.assignees !== undefined,
          have: known.have.get(adopted.run_id) ?? new Map(),
        };
      } else {
        const exists = known.rows.get(item.rowId.toLowerCase());
        if (!exists) {
          fail('row_not_found');
          continue;
        }
        const hist = known.history.get(item.rowId.toLowerCase()) ?? { total: 0, other: 0 };
        if (hist.total === 0 || hist.other > 0) {
          fail('not_migrated_row');
          continue;
        }
        const runs = known.runs.get(`${wf.id}/${item.rowId}`.toLowerCase()) ?? [];
        if (runs.some((r) => r.status === 'running')) {
          fail('live_run');
          continue;
        }
        if (runs.length > 0) {
          fail('has_prior_run');
          continue;
        }
      }

      const before = errors.length;
      const priorActors = await this.#priorActors(tx, ws, token.systemUserId, graph, state.id, item, fail, members, move?.have);
      const kept = move && !move.replaceAssignees ? (known.assigneeCounts.get(`${item.rowId}/${binding.status_column_id}`.toLowerCase()) ?? 0) : 0;
      const assignees = await this.#assignees(tx, ws, graph, state.id, item, fail, members, kept);
      if (errors.length > before) continue;
      const col = found.column!;
      plans.push({ index, item, workflow: { id: wf.id, key: wf.key, correlationPath: wf.correlation_path }, versionId: version.id, state, statusColumn: { id: binding.status_column_id, key: col.key }, startedAt, enteredAt, priorActors, assignees, ...(move ? { move } : {}) });
    }
    return { errors, plans, unchanged };
  }

  /** The published version, or the numbered one if it is published or archived (never a draft, and never a retired one: it was taken out of service, so nothing new is created on it). */
  async #version(tx: Transaction<DB>, ws: string, wf: { id: string; published_version_id: string | null }, versionNo: number | undefined): Promise<{ id: string } | undefined> {
    if (versionNo === undefined) return wf.published_version_id ? { id: wf.published_version_id } : undefined;
    return (await sql<{ id: string }>`
      select id from public.workflow_versions where workspace_id = ${ws}::uuid and workflow_id = ${wf.id}::uuid and version = ${versionNo}::int and status in ('published', 'archived')`.execute(tx)).rows[0];
  }

  async #graph(tx: Transaction<DB>, ws: string, versionId: string, cache: Map<string, Graph>): Promise<Graph> {
    const hit = cache.get(versionId);
    if (hit) return hit;
    const states = (await sql<{ id: string; key: string; kind: string }>`select id, key, kind from public.states where workspace_id = ${ws}::uuid and version_id = ${versionId}::uuid`.execute(tx)).rows;
    const transitions = (
      await sql<{ key: string; from_state_id: string | null; to_state_id: string; require_assignee: boolean; four_eyes: { notActorOf?: string } | null }>`
        select key, from_state_id, to_state_id, require_assignee, four_eyes from public.transitions where workspace_id = ${ws}::uuid and version_id = ${versionId}::uuid`.execute(tx)
    ).rows.map((t) => ({ key: t.key, from: t.from_state_id, to: t.to_state_id, requireAssignee: t.require_assignee, notActorOf: typeof t.four_eyes?.notActorOf === 'string' ? t.four_eyes.notActorOf : null }));
    const g: Graph = { states: new Map(states.map((s) => [s.key, s])), transitions };
    cache.set(versionId, g);
    return g;
  }

  /** State ids reachable from `start` (itself included) by following transitions; a transition with no `from` leaves from any state. */
  #reach(g: Graph, start: string): Set<string> {
    const out = new Set([start]);
    const queue = [start];
    while (queue.length > 0) {
      const at = queue.pop()!;
      for (const t of g.transitions) {
        if ((t.from === at || t.from === null) && !out.has(t.to)) {
          out.add(t.to);
          queue.push(t.to);
        }
      }
    }
    return out;
  }

  /**
   * Four-eyes (`fourEyes.notActorOf K`) looks for K anywhere in the run's history, also after the adoption state. So every K that
   * can have happened before the target state needs the person who did it in the old system; a K that can only happen at or after
   * the target needs nothing, and is refused if given (it would forbid someone for something that never happened).
   */
  async #priorActors(
    tx: Transaction<DB>,
    ws: string,
    systemUserId: string,
    g: Graph,
    targetId: string,
    item: MigrationRunItem,
    fail: (r: AdoptionReason, d?: string) => void,
    seen: Map<string, boolean>,
    have?: Map<string, Set<string>>,
  ): Promise<{ transitionKey: string; userId: string }[]> {
    const known = new Set(g.transitions.flatMap((t) => (t.notActorOf !== null ? [t.notActorOf] : [])));
    const mayHaveHappened = new Set(g.transitions.filter((t) => this.#reach(g, t.to).has(targetId)).map((t) => t.key));
    const given = item.priorActors ?? [];
    const keys = new Set<string>();
    for (const a of given) {
      if (keys.has(a.transitionKey)) fail('prior_actor_duplicate', a.transitionKey);
      keys.add(a.transitionKey);
      if (!known.has(a.transitionKey)) fail('prior_actor_unknown_key', a.transitionKey);
      else if (!mayHaveHappened.has(a.transitionKey)) fail('prior_actor_not_applicable', a.transitionKey);
    }
    for (const k of known) if (mayHaveHappened.has(k) && !keys.has(k) && !have?.has(k)) fail('prior_actor_required', k);
    const ids = [...new Set(given.map((a) => a.userId))];
    if (ids.length > 0) {
      const members = await this.#activeMembers(tx, ws, ids, seen);
      for (const a of given) if (a.userId === systemUserId || !members.has(a.userId)) fail('prior_actor_not_member', a.transitionKey);
    }
    return given;
  }

  /** An outgoing transition with `requireAssignee` would leave an adopted run stuck without an assignee, so it needs one. */
  async #assignees(tx: Transaction<DB>, ws: string, g: Graph, targetId: string, item: MigrationRunItem, fail: (r: AdoptionReason, d?: string) => void, seen: Map<string, boolean>, kept = 0): Promise<string[]> {
    const given = [...new Set(item.assignees ?? [])];
    const needs = g.transitions.some((t) => t.requireAssignee && (t.from === targetId || t.from === null));
    // `kept`: the assignees a move leaves in place when the item names none
    if (needs && given.length === 0 && kept === 0) fail('assignees_required');
    if (given.length > 0) {
      const members = await this.#activeMembers(tx, ws, given, seen);
      if (given.some((u) => !members.has(u))) fail('assignee_not_member');
    }
    return given;
  }

  /** The active members among `userIds`; each user is looked up once per request (`seen` holds the answers; nothing changes membership meanwhile). */
  async #activeMembers(tx: Transaction<DB>, ws: string, userIds: string[], seen: Map<string, boolean>): Promise<Set<string>> {
    const missing = userIds.filter((u) => !seen.has(u));
    if (missing.length > 0) {
      const r = await sql<{ user_id: string }>`
        select user_id from public.workspace_members where workspace_id = ${ws}::uuid and status = 'active' and user_id = any(${missing}::uuid[])`.execute(tx);
      const active = new Set(r.rows.map((x) => x.user_id));
      for (const u of missing) seen.set(u, active.has(u));
    }
    return new Set(userIds.filter((u) => seen.get(u) === true));
  }

  async #workflow(tx: Transaction<DB>, ws: string, tableId: string, workflowId: string) {
    const wf = (await sql<WorkflowRow>`
      select id, key, archived_at, published_version_id, correlation_path from public.workflows where workspace_id = ${ws}::uuid and id = ${workflowId}::uuid`.execute(tx)).rows[0];
    if (!wf || wf.archived_at !== null) return { wf, binding: undefined, column: undefined };
    const binding = (await sql<{ status_column_id: string }>`
      select status_column_id from public.table_workflows where workspace_id = ${ws}::uuid and workflow_id = ${wf.id}::uuid and table_id = ${tableId}::uuid`.execute(tx)).rows[0];
    const column = binding
      ? (await sql<{ key: string }>`select key from public.data_columns where workspace_id = ${ws}::uuid and id = ${binding.status_column_id}::uuid`.execute(tx)).rows[0]
      : undefined;
    return { wf, binding, column };
  }

  /**
   * T11b: what the per-item checks read, in one statement each for the whole request instead of one per item: the adoptions already
   * there, the rows (locked, as the status write will lock them), their migration history and their runs. Nothing is written before
   * every item is checked, so these are the states the per-item reads would have seen. The rows and history are also handed to the
   * row writer through the token, which then does not read them again for the status write.
   */
  async #prefetch(tx: Transaction<DB>, ws: string, table: Awaited<ReturnType<TableCatalog['load']>>, token: MigrationWriteToken, items: MigrationRunItem[]) {
    const rowIds = [...new Set(items.map((i) => i.rowId.toLowerCase()))].sort();
    const adoptions = new Map<string, { state_key: string; run_id: string; batch_id: string }>();
    const adoptedRuns = new Map<string, { status: string; stateId: string; touched: boolean }>();
    const have = new Map<string, Map<string, Set<string>>>();
    const assigneeCounts = new Map<string, number>();
    const rows = new Map<string, Record<string, unknown>>();
    const history = new Map<string, { total: number; other: number }>();
    const runs = new Map<string, { status: string }[]>();
    const { rel, guard } = tableRef(table);
    // the table's shared lock first, as a run start and the row writer take it, then the row locks
    await sql`select pg_advisory_xact_lock_shared(hashtextextended(${table.table.id}::text, 0))`.execute(tx);
    for (const r of (await sql<Record<string, unknown> & { id: string }>`select * from ${rel} where ${guard} and id = any(${rowIds}::uuid[]) order by id for update`.execute(tx)).rows) rows.set(r.id.toLowerCase(), r);
    // read after the row locks: a concurrent move of the same row has committed by now, so this is the state it left (READ COMMITTED takes a new snapshot per statement)
    for (const a of (
      await sql<{ workflow_id: string; row_id: string; state_key: string; run_id: string; batch_id: string }>`
        select workflow_id, row_id, state_key, run_id, batch_id from public.migration_adoptions where workspace_id = ${ws}::uuid and table_id = ${table.table.id}::uuid and row_id = any(${rowIds}::uuid[])`.execute(tx)
    ).rows) {
      adoptions.set(`${a.workflow_id}/${a.row_id}`.toLowerCase(), a);
    }
    // (MIG1-T3) the runs the batch may move: locked (after the rows, as a transition locks them), with whether anything but a migration wrote their history
    const adoptedIds = [...adoptions.values()].map((a) => a.run_id).sort();
    if (adoptedIds.length > 0) {
      for (const r of (
        await sql<{ id: string; status: string; state_id: string; touched: boolean }>`
          select r.id, r.status, r.current_state_id as state_id, exists (select 1 from public.run_history h where h.workspace_id = r.workspace_id and h.run_id = r.id and h.kind <> 'migrated') as touched
          from public.workflow_runs r where r.workspace_id = ${ws}::uuid and r.id = any(${adoptedIds}::uuid[]) order by r.id for update`.execute(tx)
      ).rows) {
        adoptedRuns.set(r.id, { status: r.status, stateId: r.state_id, touched: r.touched });
      }
      for (const h of (
        await sql<{ run_id: string; transition_key: string; actor_id: string }>`
          select run_id, transition_key, actor_id from public.run_history
          where workspace_id = ${ws}::uuid and run_id = any(${adoptedIds}::uuid[]) and kind = 'migrated' and transition_key is not null and actor_id is not null`.execute(tx)
      ).rows) {
        const perRun = have.get(h.run_id) ?? new Map<string, Set<string>>();
        perRun.set(h.transition_key, (perRun.get(h.transition_key) ?? new Set<string>()).add(h.actor_id));
        have.set(h.run_id, perRun);
      }
      for (const a of (
        await sql<{ row_id: string; status_column_id: string; n: string }>`
          select row_id, status_column_id, count(*)::text as n from public.row_assignees
          where workspace_id = ${ws}::uuid and table_id = ${table.table.id}::uuid and row_id = any(${rowIds}::uuid[]) group by row_id, status_column_id`.execute(tx)
      ).rows) {
        assigneeCounts.set(`${a.row_id}/${a.status_column_id}`.toLowerCase(), Number(a.n));
      }
    }
    for (const h of (
      await sql<{ row_id: string; total: string; other: string }>`
        select row_id, count(*)::text as total, (count(*) filter (where origin <> 'migration'))::text as other from public.row_history
        where workspace_id = ${ws}::uuid and table_id = ${table.table.id}::uuid and row_id = any(${rowIds}::uuid[]) group by row_id`.execute(tx)
    ).rows) {
      history.set(h.row_id.toLowerCase(), { total: Number(h.total), other: Number(h.other) });
    }
    for (const r of (
      await sql<{ workflow_id: string; row_id: string; status: string }>`
        select workflow_id, row_id, status from public.workflow_runs where workspace_id = ${ws}::uuid and table_id = ${table.table.id}::uuid and row_id = any(${rowIds}::uuid[])`.execute(tx)
    ).rows) {
      const key = `${r.workflow_id}/${r.row_id}`.toLowerCase();
      runs.set(key, [...(runs.get(key) ?? []), r]);
    }
    token.memo.rows.set(table.table.id, rows);
    token.memo.history.set(table.table.id, history);
    return { adoptions, rows, history, runs, adoptedRuns, have, assigneeCounts };
  }

  /** The correlation key a normal start would compute (row.<col> from the imported row, else the item's context as input), so signal webhooks find the run. */
  async #correlation(tx: Transaction<DB>, token: MigrationWriteToken, table: Awaited<ReturnType<TableCatalog['load']>>, p: Plan): Promise<string | null> {
    const rec = (token.memo.rows.get(table.table.id)?.get(p.item.rowId.toLowerCase()) ?? (await selectRowById(table, p.item.rowId).execute(tx)).rows[0]!) as Record<string, unknown>;
    const columns: Record<string, 'edit'> = {};
    for (const k of table.columnsByKey.keys()) columns[k] = 'edit';
    const rowValues = toRowDTO(table, rec, { tableId: table.table.id, actions: [], columns, transitions: {}, startable: [], canManage: false }).values;
    return correlationKeyFor(p.workflow.correlationPath, rowValues, p.item.context ?? {});
  }

  async #write(
    tx: Transaction<DB>,
    ctx: TenantContext,
    token: MigrationWriteToken,
    table: Awaited<ReturnType<TableCatalog['load']>>,
    p: Plan,
    runNo: number,
    policy: MigrationRunsRequest['timerPolicy'],
    writeStatus: WriteStatus,
    timerCache: ScheduleCache,
  ): Promise<void> {
    const ws = ctx.workspaceId;
    const status = p.state.kind === 'final' ? 'completed' : 'running';
    const correlation = await this.#correlation(tx, token, table, p);
    const run: RunRow = await tx
      .insertInto('workflow_runs')
      .values({
        workspace_id: ws,
        run_no: runNo,
        workflow_id: p.workflow.id,
        version_id: p.versionId,
        status,
        current_state_id: p.state.id,
        context: JSON.stringify(p.item.context ?? {}),
        started_at: p.startedAt,
        completed_at: status === 'completed' ? p.startedAt : null,
        lock_version: 1,
        correlation_key: correlation,
        started_by: token.systemUserId,
        started_by_roles: [],
        depth: 0,
        table_id: table.table.id,
        row_id: p.item.rowId,
        status_column_id: p.statusColumn.id,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await sql`update public.workflow_runs set root_run_id = id, correlation_key = coalesce(correlation_key, id::text) where workspace_id = ${ws}::uuid and id = ${run.id}::uuid`.execute(tx);
    await sql`
      insert into public.migration_adoptions (workspace_id, workflow_id, table_id, row_id, run_id, batch_id, state_key)
      values (${ws}::uuid, ${p.workflow.id}::uuid, ${table.table.id}::uuid, ${p.item.rowId}::uuid, ${run.id}::uuid, ${token.batchId}::uuid, ${p.state.key})`.execute(tx);
    // this very call just recorded the adoption above, which is what the writer's check for the run would find
    token.memo.adopted.add(run.id);
    // the status column: the one place a non-workflow origin may set it (the writer checks the run is this batch's adoption)
    await writeStatus(table, p.item.rowId, { [p.statusColumn.key]: p.state.key }, run.id);
    // 1 + N history entries: the adoption itself (dated when the run entered its state, so imported history before it stays in order; CE-M3), then each person who did a four-eyes transition in the old system
    await sql`
      insert into public.run_history (workspace_id, run_id, kind, from_state_id, to_state_id, actor_kind, actor_id, note, created_at)
      values (${ws}::uuid, ${run.id}::uuid, 'migrated', null, ${p.state.id}::uuid, 'system', ${token.systemUserId}::uuid, ${token.batchId}, ${p.enteredAt})`.execute(tx);
    for (const a of p.priorActors) {
      await sql`
        insert into public.run_history (workspace_id, run_id, kind, transition_key, actor_kind, actor_id, note)
        values (${ws}::uuid, ${run.id}::uuid, 'migrated', ${a.transitionKey}, 'user', ${a.userId}::uuid, ${token.batchId})`.execute(tx);
    }
    for (const userId of p.assignees) {
      await sql`
        insert into public.row_assignees (workspace_id, table_id, row_id, status_column_id, user_id, assigned_by)
        values (${ws}::uuid, ${table.table.id}::uuid, ${p.item.rowId}::uuid, ${p.statusColumn.id}::uuid, ${userId}::uuid, ${token.systemUserId}::uuid)`.execute(tx);
    }
    // only that state's timers; the policy decides the clock (OC2: the original one, a past due date is due now)
    if (status === 'running') await this.#timers(tx, run, p, policy, timerCache);
  }

  /**
   * The adopted run's timers. `none` writes no timer. `from_original_start` with `overduePolicy: 'hold'` and a timer that was already due
   * writes none either and flags the adoption overdue (since the earliest due time), for a person to restart (MIG1-T4); otherwise the policy
   * decides the clock (OC2: the original one, a past due date is due now).
   */
  async #timers(tx: Transaction<DB>, run: RunRow, p: Plan, policy: MigrationRunsRequest['timerPolicy'], cache: ScheduleCache, held?: { run_id: string; since: string }[]): Promise<void> {
    if (policy === 'none') return;
    if (policy === 'from_original_start' && p.item.overduePolicy === 'hold') {
      const { now, due } = await this.timers.plan(tx, run, p.state.id, { from: p.enteredAt, cache });
      const late = due.filter((d) => d.dueAt.getTime() < now.getTime());
      if (late.length > 0) {
        const since = new Date(Math.min(...late.map((d) => d.dueAt.getTime())));
        if (held) held.push({ run_id: run.id, since: since.toISOString() });
        else {
          await sql`
            update public.migration_adoptions set migration_overdue = true, overdue_since = ${since}
            where workspace_id = ${run.workspace_id}::uuid and run_id = ${run.id}::uuid`.execute(tx);
        }
        return;
      }
    }
    await this.timers.schedule(tx, run, p.state.id, policy === 'from_original_start' ? { from: p.enteredAt, cache } : { cache });
  }

  /**
   * MIG1-T4: restart the timers of a run adopted with `overduePolicy: 'hold'`. Schedules its current state's timers from now, clears the
   * overdue flag and writes a `timers_restarted` history entry by `actorId`. 404 when the run is not in the workspace, 409 `not_overdue`
   * when it is not flagged (so a second call does nothing) or is no longer running. Nothing else happens: no event, job or notification.
   */
  async restartTimers(tx: Transaction<DB>, ctx: TenantContext, runId: string): Promise<{ runId: string; timers: number }> {
    const ws = ctx.workspaceId;
    // the engine's lock order: the run first, then the adoption row (a move holds the run lock when its hook clears the flag)
    const run = await tx.selectFrom('workflow_runs').selectAll().where('workspace_id', '=', ws).where('id', '=', runId).forUpdate().executeTakeFirst();
    if (!run) throw new PlatformError('not_found', 'Not found');
    const adoption = (
      await sql<{ migration_overdue: boolean; state_key: string }>`
        select migration_overdue, state_key from public.migration_adoptions where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid for update`.execute(tx)
    ).rows[0];
    if (!adoption) throw new PlatformError('not_found', 'Not found');
    const state = run.current_state_id
      ? (await sql<{ key: string }>`select key from public.states where workspace_id = ${ws}::uuid and id = ${run.current_state_id}::uuid`.execute(tx)).rows[0]
      : undefined;
    // flagged, still running, and still in the state it was adopted in (a move clears the flag; this is the belt to that brace)
    if (!adoption.migration_overdue || run.status !== 'running' || run.current_state_id === null || state?.key !== adoption.state_key) {
      throw new PlatformError('conflict', 'This run has no held timers to restart', { reason: 'not_overdue' });
    }
    const timers = await this.timers.schedule(tx, run, run.current_state_id);
    await sql`update public.migration_adoptions set migration_overdue = false, overdue_since = null where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid`.execute(tx);
    await sql`
      insert into public.run_history (workspace_id, run_id, kind, from_state_id, to_state_id, actor_kind, actor_id, note)
      values (${ws}::uuid, ${runId}::uuid, 'timers_restarted', null, ${run.current_state_id}::uuid, ${ctx.actor.kind}, ${ctx.actor.userId}::uuid, ${`${timers} timer(s) restarted from now`})`.execute(tx);
    return { runId, timers };
  }
}
