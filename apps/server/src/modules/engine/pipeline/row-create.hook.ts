import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { RunDTO } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { afterCommit } from '../../../db/after-commit';
import type { DB } from '../../../db/schema.generated';
import { type RowCreateHook, RowCreateHookBinding } from '../../rows/ports';
import { activeEffectChain } from './effects/commit-effects';
import { RunMove } from './run-move';
import { onCreateSuppressed, StartRunService } from './start-run.service';

interface Pending {
  ctx: TenantContext;
  run: RunDTO;
  fired: string[];
}

interface OnCreateBinding {
  workflow_id: string;
  published_version_id: string | null;
  archived_at: Date | string | null;
}
// per transaction and table: bindings and workflow publication do not change inside one insert transaction
const BINDINGS = new WeakMap<object, Map<string, OnCreateBinding[]>>();

/**
 * (Task 12b, X5) A's `ROW_CREATE_HOOK`: after every insert (all origins), in the insert's transaction, every `on_create`
 * binding of the table starts its workflow on the new row: `StartRunService.startInTx` evaluates the binding's start checks
 * with `row` = the values just inserted, writes the initial status (reentrant `RowWriter.write`), runs the start effects and
 * `applyMove(kind 'start')`. A blocking failure throws (`422 checks_failed`, or the effect's code): the caller's
 * transaction rolls back, so the row, the run and the events are never written. Sequence values already taken stay taken (gaps
 * are allowed). The runs' automatic transitions run after the OUTER commit.
 *
 * Not started here: a workflow that is archived or has no published version (nothing can start it); the workflow whose own
 * `StartRunService` is creating this very row (`createRow`: that start is the start; `onCreateSuppressed`).
 *
 * The start has no manual input: a workflow with a required input or start form cannot be `on_create`-started and refuses
 * the row create (`type_mismatch` / `invalid_form`), which is a definition fault the designer sees at the first create.
 */
@Injectable()
export class RowCreateHookImpl implements OnModuleInit {
  readonly #logger = new Logger(RowCreateHookImpl.name);

  constructor(
    private readonly binding: RowCreateHookBinding,
    private readonly starts: StartRunService,
    private readonly move: RunMove,
  ) {}

  onModuleInit(): void {
    this.binding.bind(this.hook);
  }

  readonly hook: RowCreateHook = async (tx, ctx, table, row, _origin, actor, opts) => {
    const ws = ctx.workspaceId;
    const bindings = await this.#bindingsOf(tx, ws, table.table.id);
    for (const b of bindings) {
      if (b.archived_at !== null || b.published_version_id === null) continue;
      if (onCreateSuppressed(tx, b.workflow_id)) continue;
      const parent = opts.runId !== undefined ? { runId: opts.runId, rootRunId: opts.rootRunId ?? opts.runId, depth: opts.depth ?? 0 } : undefined;
      const out = await this.starts.startInTx(tx, { ...ctx, actor }, {
        workflowId: b.workflow_id,
        input: {},
        rowRef: { tableId: table.table.id, rowId: row.id },
        startedBy: actor.userId,
        automatic: true,
        rowCreatedInTx: true,
        ...(activeEffectChain(tx) ? { parentChain: activeEffectChain(tx) } : {}),
        onChecksFailed: 'throw',
        ...(parent ? { parent } : opts.depth !== undefined ? { depth: opts.depth } : {}),
      });
      if (out.refused) throw new PlatformError('internal', 'An on_create start was refused without an error');
      this.#defer(tx, { ctx: { ...ctx, actor }, run: out.run, fired: out.fired });
    }
  };

  /** The table's `on_create` bindings, read once per transaction and table (a create_row effect loop inserts many rows into one table). */
  async #bindingsOf(tx: Transaction<DB>, ws: string, tableId: string): Promise<OnCreateBinding[]> {
    const cache = BINDINGS.get(tx) ?? new Map<string, OnCreateBinding[]>();
    BINDINGS.set(tx, cache);
    const hit = cache.get(tableId);
    if (hit) return hit;
    const found = await tx
      .selectFrom('table_workflows as tw')
      .innerJoin('workflows as w', (j) => j.onRef('w.workspace_id', '=', 'tw.workspace_id').onRef('w.id', '=', 'tw.workflow_id'))
      .select(['tw.workflow_id', 'w.published_version_id', 'w.archived_at'])
      .where('tw.workspace_id', '=', ws)
      .where('tw.table_id', '=', tableId)
      .where('tw.start_policy', '=', 'on_create')
      .orderBy('tw.created_at')
      .orderBy('tw.id')
      .execute();
    cache.set(tableId, found);
    return found;
  }

  /**
   * One after-commit callback per started run (like `NotificationsService.create`): the runs' automatic transitions follow the OUTER
   * commit, in start order. A run whose start sits in a savepoint that rolls back (`wb_start`, an event listener's) loses its
   * callback with it (`afterCommitRollbackTo`), so a run that no longer exists is never driven.
   */
  #defer(tx: Transaction<DB>, p: Pending): void {
    const registered = afterCommit(tx, async () => {
      await this.move.notifyAfterCommit(p.ctx.workspaceId, p.run.id);
      // the run is started and committed: a failing automatic transition must not turn the row create into an error
      await this.starts.runAutomaticTransitions(p.ctx, p.run, p.fired).catch((e: unknown) => this.#logger.warn(`automatic transitions of run ${p.run.id} failed: ${e instanceof Error ? e.message : String(e)}`));
    });
    if (!registered) this.#logger.warn('on_create started a run inside a transaction without after-commit support: its automatic transitions are not driven');
  }
}
