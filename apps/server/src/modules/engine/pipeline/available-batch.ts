// `PipelineService.available` for MANY runs at once, for the lists behind My tasks and Recent runs. The answer for each run is the one
// `available` gives it: the same candidate transitions (`available-shared.ts`), the same engine row, and the same rule, because the
// access decision is `decideTransition` (access/transition-decision.ts) fed by facts loaded for many runs per query instead of one.
//
// What one batch holds: ONE primary transaction (so one pool connection for the whole batch, however many runs) and a small, fixed set
// of queries: the runs; per workflow version the graph and transitions (shared across the request through `AvailableMemo`); per table its
// catalog, its access and its rows by id with the view/edit flags; the assignees only when a candidate transition requires one; the last
// four-eyes actors only when one has four-eyes; the derived lists once per request per condition; and the hub-scope "can edit the scoped
// column" answer once per table, status set and scope.
//
// Callers have already checked the runs readable (`RunAccess.readable`), as for `available(..., {knownReadable: true})`.
import { Injectable, Logger } from '@nestjs/common';
import { isUuid, type AvailableTransitionDTO, type ResolvedAccess, type TableMeta } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { Actor, TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { AccessService } from '../../access/access.service';
import { actorWithDerivedLists } from '../../access/scope';
import { decideTransition, roleRefusal, actorRules, type DecisionInput, type Facts } from '../../access/transition-decision';
import { assignedKey, editsScopedColumn, loadAssignedMany, loadLastFourEyesMany, loadRowsWithFlags, statusesOf } from '../../access/transition-facts';
import { memberAuthOf } from '../../workspace/permission.service';
import { isAdmin } from '../../workspace/rbac';
import { TableCatalog } from '../../tables/table-catalog';
import { toRowDTO } from '../../rows/row-mapper';
import { GraphRepo } from '../graph.repo';
import { AvailableMemo } from './available-memo';
import { availableDto, candidateTransitions, runRefOf, transitionRefOf } from './available-shared';
import type { RunRow, TransitionRow } from './run-move';

/** One (run, candidate transition) the batch is deciding. */
interface Pair {
  run: RunRow;
  transition: TransitionRow;
  input: DecisionInput;
  facts: Facts;
  result?: boolean;
}

@Injectable()
export class AvailableBatch {
  private readonly log = new Logger(AvailableBatch.name);

  constructor(
    private readonly db: DbService,
    private readonly graphs: GraphRepo,
    private readonly catalog: TableCatalog,
    private readonly access: AccessService,
  ) {}

  /**
   * The available transitions of each run, in `runIds` order. `null` for a run that is dropped: it (or its version, table or row) went
   * away, or its decision failed (a malformed condition); the failure is logged and only that run is dropped, as `available` + the per-run
   * catch behave. A failure of a batch query itself is thrown, never turned into empty answers: the caller decides (it falls back to the per-run path).
   */
  async many(ctx: TenantContext, runIds: readonly string[], memo: AvailableMemo): Promise<(AvailableTransitionDTO[] | null)[]> {
    if (runIds.length === 0) return [];
    // primary, never the replica: availability must be the latest committed one (as `PipelineService.#read`)
    const read = <T>(fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> => (ctx.actor.kind === 'user' ? this.db.withTenant(ctx, fn) : this.db.withWorker(ctx.workspaceId, ctx.requestId, fn));
    return read((tx) => this.#many(ctx, tx, runIds, memo));
  }

  async #many(ctx: TenantContext, tx: Transaction<DB>, runIds: readonly string[], memo: AvailableMemo): Promise<(AvailableTransitionDTO[] | null)[]> {
    const ws = ctx.workspaceId;
    const actor = ctx.actor;
    const ids = [...new Set(runIds.filter(isUuid).map((id) => id.toLowerCase()))];
    const found = ids.length === 0 ? [] : await tx.selectFrom('workflow_runs').selectAll().where('workspace_id', '=', ws).where('id', 'in', ids).execute();
    const runs = new Map(found.map((r) => [r.id, r]));

    const dropped = new Set<string>();
    const drop = (runId: string, why: unknown): void => {
      if (dropped.has(runId)) return;
      dropped.add(runId);
      if (why instanceof PlatformError && why.code === 'not_found') return; // went away or turned unreadable since the scan: quietly dropped
      this.log.warn(`skipping run ${runId}: available-transitions failed: ${why instanceof Error ? why.message : String(why)}`);
    };

    // 1. the version facts, through the request's memo
    const stateKeysOf = new Map<string, ReadonlyMap<string, string>>();
    const candidates = new Map<string, TransitionRow[]>();
    for (const run of runs.values()) {
      try {
        const version = await memo.version(run.version_id, async () => {
          const graph = await this.graphs.load(tx, run.version_id, ws);
          const transitions = await tx.selectFrom('transitions').selectAll().where('workspace_id', '=', ws).where('version_id', '=', run.version_id).orderBy('created_at').orderBy('id').execute();
          return { stateKeys: new Map(graph.states.map((s) => [s.id, s.key])), transitions };
        });
        stateKeysOf.set(run.id, version.stateKeys);
        // a run that is not running offers nothing; a candidate a non-owner's roles cannot meet is decided FIRST, before any row fact is read
        candidates.set(run.id, run.status !== 'running' ? [] : candidateTransitions(run, version.transitions).filter((t) => actor.kind !== 'user' || roleRefusal(actor, transitionRefOf(t)) === null));
      } catch (err) {
        drop(run.id, err);
      }
    }

    // 2. per table: catalog, access and the rows by id (only the tables of runs that still have a candidate)
    const needRows = [...runs.values()].filter((r) => !dropped.has(r.id) && r.table_id !== null && r.row_id !== null && (candidates.get(r.id)?.length ?? 0) > 0);
    const byTable = new Map<string, RunRow[]>();
    for (const r of needRows) byTable.set(r.table_id as string, [...(byTable.get(r.table_id as string) ?? []), r]);
    const tableOf = new Map<string, { table: TableMeta; access: ResolvedAccess; columns: Record<string, 'edit'>; rows: Awaited<ReturnType<typeof loadRowsWithFlags>> }>();
    for (const [tableId, tableRuns] of byTable) {
      try {
        const table = await this.catalog.load(tx, tableId, { workspaceId: ws });
        const access = await this.access.effectiveAccessIn(tx, actor, tableId);
        const columns: Record<string, 'edit'> = {};
        for (const k of table.columnsByKey.keys()) columns[k] = 'edit';
        tableOf.set(tableId, { table, access, columns, rows: await loadRowsWithFlags(tx, table, access, tableRuns.map((r) => r.row_id as string)) });
      } catch (err) {
        if (err instanceof PlatformError && err.code === 'not_found') {
          for (const r of tableRuns) drop(r.id, err);
        } else {
          throw err; // a failed table query is a failed batch, not "these runs have no tasks"
        }
      }
    }

    // 3. one pair per (run, candidate): the decision input, with the engine's row (every column) for a bound run
    const pairs: Pair[] = [];
    for (const run of runs.values()) {
      if (dropped.has(run.id)) continue;
      const list = candidates.get(run.id) ?? [];
      let row: Record<string, unknown> | null = null;
      if (run.table_id !== null && run.row_id !== null && list.length > 0) {
        const t = tableOf.get(run.table_id);
        const rec = t?.rows.get(run.row_id);
        if (!t || !rec) {
          drop(run.id, new PlatformError('not_found', 'Not found')); // the row went away (the single path's `rec` null)
          continue;
        }
        row = toRowDTO(t.table, rec.rec, { ...t.access, columns: t.columns }).values;
      }
      for (const t of list) pairs.push({ run, transition: t, input: { actor, admin: this.#admin(ctx), run: runRefOf(run), transition: transitionRefOf(t), row }, facts: {} });
    }

    // 4. decide in rounds: every pair asks for the facts it needs when it reaches the check that needs them; each round loads one
    // fact kind for all the pairs that asked, in one query, and asks again. At most one round per fact kind.
    let open = pairs.filter((p) => !dropped.has(p.run.id));
    const hubEdit = new Map<string, Promise<boolean>>();
    for (let round = 0; round < 8 && open.length > 0; round++) {
      const need = new Map<string, Pair[]>();
      for (const p of open) {
        if (dropped.has(p.run.id)) continue;
        try {
          const step = decideTransition(p.input, p.facts);
          if ('done' in step) p.result = step.done.ok;
          else need.set(step.need, [...(need.get(step.need) ?? []), p]);
        } catch (err) {
          drop(p.run.id, err);
        }
      }
      if (need.size === 0) break;
      for (const [kind, asking] of need) {
        switch (kind) {
          case 'row':
            for (const p of asking) {
              const t = tableOf.get(p.run.table_id as string);
              const rec = t?.rows.get(p.run.row_id as string);
              if (rec) p.facts.row = rec.facts;
              else drop(p.run.id, new PlatformError('not_found', 'Not found')); // a bound run missing here has no row: dropped
            }
            break;
          case 'actor':
            await Promise.all(
              asking.map(async (p) => {
                const rules = actorRules(p.input);
                try {
                  p.facts.actor = await memo.once(`actor|${JSON.stringify(rules)}|${actor.userId}`, () => actorWithDerivedLists(tx, ws, actor, rules));
                } catch (err) {
                  drop(p.run.id, err);
                }
              }),
            );
            break;
          case 'hubEdit':
            for (const p of asking) {
              const t = tableOf.get(p.run.table_id as string);
              if (!t) {
                drop(p.run.id, new PlatformError('not_found', 'Not found'));
                continue;
              }
              const key = `${p.run.table_id}|${JSON.stringify(statusesOf(t.table, p.input.row))}|${JSON.stringify(p.input.transition.hubScope)}`;
              let answer = hubEdit.get(key);
              if (!answer) {
                answer = editsScopedColumn(tx, ws, t.access, async () => t.table, p.input.transition.hubScope, p.input.row);
                hubEdit.set(key, answer);
              }
              try {
                p.facts.hubEdit = await answer;
              } catch (err) {
                drop(p.run.id, err);
              }
            }
            break;
          case 'assigned': {
            const bound = asking.filter((p) => p.run.table_id !== null && p.run.row_id !== null);
            const set = await loadAssignedMany(tx, ws, actor.userId as string, bound.map((p) => ({ tableId: p.run.table_id as string, rowId: p.run.row_id as string, statusColumnId: p.run.status_column_id })));
            for (const p of asking) p.facts.assigned = p.run.table_id !== null && p.run.row_id !== null && set.has(assignedKey({ tableId: p.run.table_id, rowId: p.run.row_id, statusColumnId: p.run.status_column_id }));
            break;
          }
          case 'fourEyes': {
            const step = (p: Pair): string => (p.input.transition.fourEyes as { notActorOf: string }).notActorOf;
            const last = await loadLastFourEyesMany(tx, ws, asking.map((p) => ({ runId: p.run.id, step: step(p) })));
            for (const p of asking) p.facts.lastFourEyes = last.get(`${p.run.id}|${step(p)}`) ?? null;
            break;
          }
        }
      }
      open = open.filter((p) => p.result === undefined && !dropped.has(p.run.id));
    }
    for (const p of open) if (p.result === undefined) drop(p.run.id, new Error('the access decision did not settle'));

    // 5. the answers, in the caller's order and the version's transition order
    const okKeys = new Map<string, Set<string>>();
    for (const p of pairs) if (p.result === true) okKeys.set(p.run.id, (okKeys.get(p.run.id) ?? new Set()).add(p.transition.id));
    return runIds.map((id) => {
      const run = isUuid(id) ? runs.get(id.toLowerCase()) : undefined;
      if (!run || dropped.has(run.id)) return null;
      const stateKeys = stateKeysOf.get(run.id);
      if (!stateKeys) return null;
      return (candidates.get(run.id) ?? []).filter((t) => okKeys.get(run.id)?.has(t.id)).map((t) => availableDto(t, stateKeys));
    });
  }

  #admin(ctx: TenantContext): boolean {
    const auth = memberAuthOf(ctx);
    return !!auth && isAdmin(auth);
  }
}

export type { Actor };
