import { LateBinding } from '../../common/late-binding';
import type { AvailableTransitionDTO, CellValue, RowCheck, RowDTO, RowOrigin, RuleIssue, RunSummaryDTO, TableMeta } from '@wb/types';
import type { Transaction } from 'kysely';
import type { Actor, TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import type { RowWriteOptions } from './row-writer';

// 02-interfaces.md §3 RowsModule (Rev 5 X5, Rev 7 H10): the three engine ports RowWriter/RowDetailService read
// through, so A's `modules/rows/**` never reads the engine's run table and D's `EngineModule` can rebind each one in place
// (no-run-reads.spec.ts pins the first half of that promise; D owns the rest).

/**
 * (02 rev 5, X5) Runs after every insert (all origins, incl. bulk/Inflow creates and D's `create_row` effects),
 * before `RowEvents.publish` and `RowWriter.write`'s return. A thrown `PlatformError` (e.g. `checks_failed`)
 * propagates and aborts the caller's transaction, so the row is never created. D binds the real hook (starts the
 * table's `on_create` bound runs after evaluating their start checks); A's default is a no-op.
 */
export type RowCreateHook = (
  tx: Transaction<DB>,
  ctx: TenantContext,
  table: TableMeta,
  row: RowDTO,
  origin: RowOrigin,
  actor: Actor,
  opts: RowWriteOptions,
) => Promise<void>;

export const ROW_CREATE_HOOK = Symbol('ROW_CREATE_HOOK');

/** Default `ROW_CREATE_HOOK` (A): no-op. */
const noopRowCreateHook: RowCreateHook = async () => {};

/**
 * The one place `ROW_CREATE_HOOK` is bound from outside `RowsModule` (Task 12b, D): `RowsModule` provides `ROW_CREATE_HOOK` as
 * this object's `hook`, which runs the no-op until an implementation `bind`s itself (D's `RowCreateHookImpl`, in its
 * `onModuleInit`). A second `bind` throws: the hook is bound exactly once app-wide. `EngineModule` imports `RowsModule`, so
 * nothing needs to import the engine back (no module cycle), and a test that overrides the `ROW_CREATE_HOOK` token still wins.
 */
export class RowCreateHookBinding extends LateBinding<RowCreateHook> {
  constructor() {
    super('ROW_CREATE_HOOK');
  }

  readonly hook: RowCreateHook = (...args) => this.get(noopRowCreateHook)(...args);
}

/**
 * (Rev 7 H10) Run data for status panels and row events — depth/rootRunId chains — without A ever reading
 * the engine's run table. `latestByRows` keys its result by row id, then by the row's status column id (a table may bind
 * more than one workflow, one status column each). D binds the real implementation; A's default, `NullRunSummary`
 * (`run-summary.ts`), reports no runs, depth 0, rootRunId null.
 */
/**
 * (CE-L1, for the related views) One entry of the state path of a row's runs: a move into `toState` (a start, transition, timer,
 * signal or an imported one), newest first across all runs of the row for one status column. Never carries the entry's note,
 * input, changes or steps: those can hold row data the reader may not see.
 */
export interface RunStepEntry {
  id: string;
  runId: string;
  runNo: number;
  kind: string;
  fromState: { key: string; name: string } | null;
  toState: { key: string; name: string };
  transitionKey: string | null;
  actorKind: string | null;
  actorId: string | null;
  at: string;
}

export interface RunStepHistoryPage {
  items: RunStepEntry[];
  /** Opaque; pass back as `cursor` for the next (older) page. `null` at the end. */
  nextCursor: string | null;
}

export interface RunSummaryPort {
  latestByRows(ctx: TenantContext, tableId: string, rowIds: string[]): Promise<Record<string, Record<string, RunSummaryDTO[]>>>;
  chain(ctx: TenantContext, runId: string): Promise<{ depth: number; rootRunId: string | null }>;
  /**
   * The state path of this row for one status column, newest first, keyset-paged on (created_at, id) (`limit` 1-200). Only the
   * runs the caller may read (the rule of the runs endpoints) contribute; a malformed `cursor` is `validation_failed`.
   */
  history(ctx: TenantContext, tableId: string, rowId: string, statusColumnId: string, page: { cursor?: string; limit: number }): Promise<RunStepHistoryPage>;
}

export const RUN_SUMMARY = Symbol('RUN_SUMMARY');

/**
 * (Task 18b, D) How D rebinds `RUN_SUMMARY`: `RowsModule` provides the token as this object, which runs `NullRunSummary` until
 * an implementation `bind`s itself (D's `EngineModule`, in `onModuleInit`; bound exactly once). Same pattern as
 * `RowCreateHookBinding`: A's module never imports the engine, and a test that overrides the token still wins.
 */
export class RunSummaryBinding extends LateBinding<RunSummaryPort> implements RunSummaryPort {
  constructor(private readonly fallback: RunSummaryPort) {
    super('RUN_SUMMARY');
  }

  latestByRows(ctx: TenantContext, tableId: string, rowIds: string[]): Promise<Record<string, Record<string, RunSummaryDTO[]>>> {
    return this.get(this.fallback).latestByRows(ctx, tableId, rowIds);
  }

  chain(ctx: TenantContext, runId: string): Promise<{ depth: number; rootRunId: string | null }> {
    return this.get(this.fallback).chain(ctx, runId);
  }

  history(ctx: TenantContext, tableId: string, rowId: string, statusColumnId: string, page: { cursor?: string; limit: number }): Promise<RunStepHistoryPage> {
    return this.get(this.fallback).history(ctx, tableId, rowId, statusColumnId, page);
  }
}

/** `RowDetailService`'s `StatusPanelDTO.available`, keyed by run id. D binds the real provider; A's default is `{}`. */
export type AvailableTransitionsProvider = (ctx: TenantContext, runIds: string[]) => Promise<Record<string, AvailableTransitionDTO[]>>;

export const AVAILABLE_TRANSITIONS = Symbol('AVAILABLE_TRANSITIONS');

/** Default `AVAILABLE_TRANSITIONS` (A): no transitions for any run. */
const noopAvailableTransitions: AvailableTransitionsProvider = async () => ({});

/** (Task 18b, D) The late binding of `AVAILABLE_TRANSITIONS`, the same pattern as `RowCreateHookBinding`: `provider` runs the no-op until D's `EngineModule` `bind`s the real one (exactly once). */
export class AvailableTransitionsBinding extends LateBinding<AvailableTransitionsProvider> {
  constructor() {
    super('AVAILABLE_TRANSITIONS');
  }

  readonly provider: AvailableTransitionsProvider = (ctx, runIds) => this.get(noopAvailableTransitions)(ctx, runIds);
}

/**
 * (Track R Task 47) What `RowWriter` asks of the calculated-column step: the row as it will be after the write (`values`
 * by column key, calculated cells as stored), the keys the write changed, and the issues the row carries. It answers with
 * the calculated cells to add to the write (by key) and the new issue list (calc issues replaced, check issues kept).
 */
export interface CalcStepPort {
  run(
    tx: Transaction<DB>,
    table: TableMeta,
    row: { values: Record<string, CellValue>; createdAt: string; issues: RuleIssue[] },
    changed: ReadonlySet<string>,
    ctx: TenantContext,
    opts: { all: boolean; keepOnError?: boolean; only?: string },
  ): Promise<{ cells: Record<string, unknown>; issues: RuleIssue[]; refs?: Record<string, { key: string; versionNo: number }> }>;
  /**
   * (Task 48) The table's row checks on the row after the calc step (`values` includes the calculated cells). `block` lists the
   * failed block checks, `issues` every failed check as a `check` issue. Throws when the evaluation machinery fails.
   * `row.previous` is the row before this write (null on an insert), read by a check's `{previous}` inputs; `skip` names checks that
   * are not run (no block, no issue) but whose reads are still returned.
   */
  checks(
    tx: Transaction<DB>,
    table: TableMeta,
    row: { values: Record<string, CellValue>; createdAt: string; previous?: Record<string, CellValue> | null },
    ctx: TenantContext,
    skip?: ReadonlySet<string>,
  ): Promise<{ block: { check: RowCheck; message: string; reads: readonly string[] }[]; issues: RuleIssue[]; reads?: Record<string, readonly string[]> }>;
}

/**
 * The late binding of the calc step, the same pattern as `RowCreateHookBinding`: `RowsModule` cannot import the rules
 * module (it imports `RowsModule`), so `RulesModule` binds `CalcStep` here in `onModuleInit`, exactly once. A table with calculated columns or row checks is
 * not written while it is unbound (`RowWriter` fails closed with `not_ready`).
 */
export class CalcStepBinding extends LateBinding<CalcStepPort> {
  constructor() {
    super('CALC_STEP');
  }
}
