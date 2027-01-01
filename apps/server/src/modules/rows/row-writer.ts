import { Inject, Injectable, Optional } from '@nestjs/common';
import type { CellValue, ResolvedAccess, RowCheck, RowDTO, RowOrigin, RowValuesInput, RuleIssue, TableAction, TableMeta } from '@wb/types';
import { CONFIG_ROW_LIMIT, isUuid, parseSensitiveCell, sensitiveCell, sensitiveTail, uuidv7, validateCell } from '@wb/types';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import { actorCacheKey } from '../../common/access/actor-key';
import { assertWritable } from '../../common/access/column-guard';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { notFound, PlatformError } from '../../common/errors';
import type { Actor, TenantContext } from '../../common/request-context';
import { SensitiveValueService } from '../../common/secrets/sensitive-value.service';
import { StorageService } from '../../common/storage/storage.service';
import { isPgError, mapPgError } from '../../db/pg-errors';
import type { DB } from '../../db/schema.generated';
import { uniqueModeOf } from '../tables/ddl/column-types';
import { tableRef, uuidHex } from '../tables/ddl/physical';
import type { PhysicalColumnDTO } from '../tables/table-catalog';
import { TableCatalog } from '../tables/table-catalog';
import { assertMigrationToken, type MigrationWriteMemo, type MigrationWriteToken } from './migration-token';
import { CalcStepBinding, ROW_CREATE_HOOK, type RowCreateHook, RUN_SUMMARY, type RunSummaryPort } from './ports';
import { lockedAccess, lockedAccessFor, lockHiddenForRows } from './row-lock-hidden';
import { displayId, readRuleIssues, toCell, toRowDTO } from './row-mapper';
import { RowEvents, type RowEventKind } from './row-events';
import { hydrateLinkTitles as hydrateLinkTitlesShared, hydrateLinkTitlesForRows as hydrateLinkTitlesForRowsShared, rowSatisfiesPredicate } from './row-queries';
import { sameValue } from '../rules/calc-eval';
import { frozenRowIds, markLockedStale } from '../tables/calc/calc-locks';
import { isVisible } from '../../common/access/column-levels';
import { checkIssuesOf, previousColumnsOf, previousReadsOf, skippedChecks } from './check-previous';
import { validateValues } from './row-values';
import { rowStatuses } from './state-locks';
import { assertConfigWritable } from '../../db/config-lock-check';

// Task 11: the one write path for generated tables (02-interfaces.md §3 RowsModule). `write`/`setArchived`/`markSeen`
// signatures are frozen verbatim there. `lockRows` is Task 15c (below).
// Task 12 adds the access hook points inside `write` (step 4 of 02 §3's order): action, row scope before/after the
// write (WITH CHECK semantics, Review Focus 2), column levels, state column locks (`ROW_ACCESS.lockedColumns`,
// i.e. K's `AccessService`).

export interface RowWriteOptions {
  expectedVersion?: number;
  runId?: string;
  syncRunId?: string;
  /** Skips state column locks for the engine's own mapped writes (Task 12). Unused in Task 11. */
  skipAccess?: 'engine_mapped';
  /** Sets `_source_id`, `_external_key`, `_row_hash`, `_last_seen_sync_run` (Inflow, Task 11 stores the columns; E owns the semantics). */
  inflow?: { sourceId: string; externalKey: string | null; rowHash: string };
  depth?: number;
  rootRunId?: string | null;
  /** (Rev 7 H8) default 'row'; 'page': write/setArchived publish nothing per row, the caller calls `RowEvents.publishPage`. */
  events?: 'row' | 'page';
  /**
   * (Track R Task 47) 'all': compute every calculated column, not only those whose inputs this write changes. For a
   * recompute after a publish and the backfill; with no `values` the write then happens only if a calculated cell moves.
   */
  calc?: 'all';
  /** (Task 47) The rule version a recompute applies; copied to `row_history.rule_ref` through `wb.rule_ref`. */
  ruleRef?: { key: string; versionNo: number };
  /**
   * (Task 49) The physical name of the one column being filled for the first time. The history trigger (`wb.skip_history`) leaves
   * no `row_history` entry for a write whose only change is that column going from null to a value (the version still moves);
   * any other change records history as usual. Only a `recompute` may ask for it, any other origin is refused.
   */
  skipHistory?: string;
  /**
   * (Task 50 re-review) The key of the one calculated column to compute: every other calculated cell is left as it is. For the first
   * fill of a column on a row frozen by its state, where the other calculated cells must not move. Only a `recompute` may ask for it.
   */
  calcOnly?: string;
  /** (Task 49) The id must name a live row: a missing or archived one is `not_found`, never an insert under that id. */
  updateOnly?: boolean;
  /**
   * (CE-L2 17) No row event and no `on_create` start: a config apply promotes data, it is not something that happened in the business, so a workflow bound
   * to the table must not start because a package set a row. Every invariant, trigger and access check still runs. Only the config apply sets it.
   */
  silent?: boolean;
  /**
   * (CE-M1) Required for, and only valid with, origin `migration`: the batch capability minted by the migration module. Such a
   * write needs a caller-chosen `id`, updates only rows that were themselves migrated and never touched since, and publishes no
   * row event and runs no `on_create` hook.
   */
  migration?: MigrationWriteToken;
  /**
   * (CE-M4b) Origin `migration` only, and only on an insert: the row's `created_at` (the date it was created in the old system).
   * `updated_at` and `row_history` keep real time. The migration module has already refused a future or pre-1970 value.
   */
  createdAt?: Date;
}

/** (MIG1-T1) One row of `RowWriter.writeMany`: a caller-chosen id and its values. */
export interface RowWriteManyInput {
  id: string;
  values: RowValuesInput;
}

export type RowWriteManyStatus = 'inserted' | 'updated' | 'unchanged' | 'refused';

/** One entry per input row, in input order. `reason` (refused only) is a code (`details.reason` of the refusal, else its error code), never a value. */
export interface RowWriteManyResult {
  results: { id: string; status: RowWriteManyStatus; reason?: string }[];
}

export interface RowWriteManyOptions {
  migration: MigrationWriteToken;
  /** Lower-cased row id -> the row's date in the old system (insert only; a different date for an existing row is refused). */
  createdAtById?: ReadonlyMap<string, Date>;
}

/** (MIG1-T2) One adopted run's status-column write: the column's key and the state key it takes. */
export interface RowStatusWriteInput {
  rowId: string;
  runId: string;
  column: string;
  value: string;
}

/** Error codes that describe the whole call, not one row: `writeMany` rethrows them instead of refusing the row. */
const CALL_LEVEL_CODES = new Set<string>(['not_ready', 'table_archived', 'schema_changed', 'rate_limited']);

/** The physical column of the issues on a generated table (Track R Task 46). */
const RULE_ISSUES = '_rule_issues';

type RawRow = Record<string, unknown>;

/**
 * `write`'s insert/update decision (X5, this task's own reading of the plan's step order, see the Task 11 report):
 * a non-null `id` that matches an existing row is an update of that row; a null id, or a non-null id that matches no
 * row, is an insert (using that id if given, else a fresh uuidv7). `opts.expectedVersion` additionally asserts the
 * row must already exist (`not_found` otherwise) — the shape every real update caller uses (HTTP PATCH always sends
 * it; the engine's transition commit sends it; the engine's plain `update_row` effect and Inflow do not, since they
 * already resolved an existing row and tolerate the rare concurrent-delete race as an ordinary write). This lets one
 * `write()` serve both `CreateRowRequest.id` (an insert with a client-chosen id) and every update call site without a
 * separate mode flag, matches every other track's documented call (`RowWriter.write(tx, table, null, …)` for
 * `create_row`, `RowWriter.write(tx, table, targetId, …)` for `update_row`), and makes a genuine race on the same
 * client-chosen create id surface as `duplicate_key` (the primary key itself), never a silent cross-write.
 */
@Injectable()
export class RowWriter {
  constructor(
    private readonly catalog: TableCatalog,
    @Inject(ROW_ACCESS) private readonly rowAccess: RowAccessPort,
    @Inject(ROW_CREATE_HOOK) private readonly createHook: RowCreateHook,
    @Inject(RUN_SUMMARY) private readonly runSummary: RunSummaryPort,
    private readonly events: RowEvents,
    private readonly storage: StorageService,
    @Optional() private readonly calcStep?: CalcStepBinding,
    @Optional() private readonly sensitive?: SensitiveValueService,
  ) {}

  /**
   * Per-caller-transaction cache of resolved access (keyed by `tx` identity, cleared automatically once `tx` is
   * garbage-collected after the caller's transaction ends — `RowWriter` itself is a singleton, so this must never
   * be a plain `Map`). See `resolveAccess`. Widened to `ResolvedAccess` in Task 12 (was `EffectiveAccess`): step 4's
   * row-scope checks need `rowPredicate`.
   */
  private readonly accessCache = new WeakMap<Transaction<DB>, Map<string, Promise<ResolvedAccess>>>();

  /** Replaces each plain sensitive value in `cells` by its stored cell; the previous token's vault row is removed (a cleared cell too). */
  private async sealSensitive(tx: Transaction<DB>, meta: TableMeta, byPhysical: Map<string, PhysicalColumnDTO>, cells: Record<string, unknown>, currentRec: RawRow | null): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const [physical, value] of Object.entries(cells)) {
      const col = byPhysical.get(physical);
      if (col?.type !== 'sensitive') {
        out[physical] = value;
        continue;
      }
      if (!this.sensitive) throw new PlatformError('not_ready', 'Sensitive values cannot be stored right now; try again shortly');
      const ws = meta.table.workspaceId;
      const old = currentRec ? parseSensitiveCell(currentRec[physical])?.token ?? null : null;
      if (value === null || value === undefined) {
        if (old) await this.sensitive.delete(tx, ws, old);
        out[physical] = null;
        continue;
      }
      const plain = String(value);
      const token = await this.sensitive.replace(tx, ws, old, plain);
      out[physical] = sensitiveCell(token, sensitiveTail(col.mask ?? { kind: 'last', n: 4 }, plain));
    }
    return out;
  }

  /**
   * (CE-L2 17) Transactions whose access is resolved INSIDE them (`RowAccessPort.effectiveAccessIn`, no connection of its own). A config apply writes rows
   * of tables it created in the same, uncommitted transaction: the second connection `effectiveAccess` opens would not see them. The actor decides the
   * result exactly as before, so the person's (or key creator's) rights still gate every write. Only the config apply binds it.
   */
  private readonly txOwn = new WeakSet<Transaction<DB>>();

  useTransactionAccess(tx: Transaction<DB>): void {
    if (!this.rowAccess.effectiveAccessIn) throw new PlatformError('internal', 'The row access port cannot resolve access inside a transaction');
    this.txOwn.add(tx);
  }

  /** The port the link checks read access through: this transaction's own when it is bound (see `useTransactionAccess`). */
  private accessPort(tx: Transaction<DB>): RowAccessPort {
    if (!this.txOwn.has(tx)) return this.rowAccess;
    const port = this.rowAccess;
    return { ...port, effectiveAccess: (c, tableId) => port.effectiveAccessIn!(tx, c.actor, tableId), lockedColumns: (c, t, r) => port.lockedColumns(c, t, r) };
  }

  /** `accessPort`, with each target table's access answered once per call (a migration call does not change who may see what). */
  private memoAccessPort(tx: Transaction<DB>, memo: MigrationWriteMemo): RowAccessPort {
    const port = this.accessPort(tx);
    return {
      ...port,
      effectiveAccess: (c, tableId) => {
        const key = `${tableId.toLowerCase()}:${actorCacheKey(c)}`;
        let hit = memo.access.get(key) as ReturnType<RowAccessPort['effectiveAccess']> | undefined;
        if (!hit) {
          hit = port.effectiveAccess(c, tableId);
          memo.access.set(key, hit);
          const own = hit;
          own.catch(() => {
            if (memo.access.get(key) === own) memo.access.delete(key);
          });
        }
        return hit;
      },
    };
  }

  async write(
    tx: Transaction<DB>,
    table: TableMeta,
    id: string | null,
    values: RowValuesInput,
    origin: RowOrigin,
    actor: Actor,
    opts: RowWriteOptions = {},
  ): Promise<RowDTO> {
    if (opts.skipHistory !== undefined && origin !== 'recompute') throw new PlatformError('internal', 'skipHistory is only for a recompute');
    if (opts.calcOnly !== undefined && origin !== 'recompute') throw new PlatformError('internal', 'calcOnly is only for a recompute');
    if (origin === 'migration') assertMigrationToken(opts.migration, table.table.workspaceId);
    else if (opts.migration !== undefined) throw new PlatformError('internal', 'A migration token is only for the migration origin');
    if (opts.createdAt !== undefined && origin !== 'migration') throw new PlatformError('internal', 'createdAt is only for the migration origin');
    // T11b: a migration call writes many rows in one transaction; what one write established for that transaction is kept on its token
    const memo = origin === 'migration' ? opts.migration!.memo : null;
    if (origin === 'migration' && opts.runId !== undefined && !memo!.adopted.has(opts.runId)) {
      await assertAdoptedRun(tx, table.table.workspaceId, opts.runId, opts.migration!.batchId);
      memo!.adopted.add(opts.runId);
    }
    // The shared lock is held to the end of the transaction, so a table that has taken it already cannot change under this call
    // (no DDL commits), and the meta loaded after taking it is still the fresh one.
    let fresh = memo?.locked.has(table.table.id) ? memo.meta.get(table.table.id) : undefined;
    if (!fresh) {
      await takeSharedLock(tx, table.table.id);
      fresh = await this.catalog.load(tx, table.table.id, { workspaceId: table.table.workspaceId });
      if (memo) {
        memo.locked.add(table.table.id);
        memo.meta.set(table.table.id, fresh);
      }
    }
    if (fresh.table.archivedAt !== null) throw new PlatformError('table_archived', 'This table is archived');
    assertNoSchemaChange(table, fresh, Object.keys(values));
    const ctx: TenantContext = { workspaceId: fresh.table.workspaceId, actor, requestId: uuidv7() };

    // A malformed id (e.g. a `:rowId` path param) can never address a row: not_found, never a SQL cast error (500).
    if (id !== null && !isUuid(id)) throw notFound();
    // a row the batched read (taken `for update`) holds is the row `selectForUpdate` would return (an archived one is "missing" for a
    // write); it describes the row until this write, so it is used once
    const spentKey = memo && id !== null ? `${table.table.id}:${id.toLowerCase()}` : null;
    const batched = memo && id !== null && !memo.spent.has(spentKey!) ? memo.rows.get(fresh.table.id) : undefined;
    const prefetched = batched && id !== null ? batched.get(id.toLowerCase()) : undefined;
    if (batched && id !== null) {
      batched.delete(id.toLowerCase());
      memo!.spent.add(spentKey!);
    }
    const current =
      id === null ? null : batched ? (prefetched && prefetched.archived_at == null ? { rec: prefetched as RawRow, version: Number(prefetched.version) } : null) : await selectForUpdate(tx, fresh, id);
    if (opts.expectedVersion !== undefined) {
      if (!current) throw notFound();
      if (current.version !== opts.expectedVersion) {
        const access = await this.resolveAccess(tx, fresh, actor, ctx);
        // `current` carries the row's values: a row the actor cannot view is `not_found`, never a conflict payload.
        const visible = access.actions.includes('view') && (await rowSatisfiesPredicate(tx, fresh, access.rowPredicate.view ?? null, id as string));
        if (!visible) throw notFound();
        const linkTitles = await this.hydrateLinkTitles(tx, fresh, current.rec, actor, ctx);
        throw new PlatformError('version_conflict', 'This row changed since you last loaded it', {
          current: toRowDTO(fresh, current.rec, await lockedAccessFor(tx, fresh, current.rec, access, actor), linkTitles),
        });
      }
    }
    if (opts.updateOnly && id !== null && !current) throw notFound();
    if (origin === 'migration') {
      if (id === null) throw new PlatformError('invalid_values', 'Every migrated row needs an id', { errors: { id: 'required' } });
      const counts = batched ? memo!.history.get(fresh.table.id) : undefined;
      if (current) await assertMigratedAndUntouched(tx, fresh, id, counts?.get(id.toLowerCase()) ?? (counts ? { total: 0, other: 0 } : undefined));
      else await assertNoHistory(tx, fresh, id, counts ? (counts.get(id.toLowerCase())?.total ?? 0) > 0 : undefined);
    }
    const mode: 'insert' | 'update' = current ? 'update' : 'insert';
    // Task 15: the id this write actually lands on, resolved up-front (insert normally picks it only inside
    // `doInsert`) so file cell checks can validate a `FileRef.path` against the row's own folder before the row
    // exists — an insert's file paths are necessarily uploaded ahead of time, to a client-chosen uuidv7 `id`.
    const writeRowId = mode === 'update' ? (id as string) : (id ?? uuidv7());

    // (Task 47) Nobody writes a calculated column. The decision (a value equal to the stored one is dropped, as for any other
    // column; another value is `column_calculated`) is made below, once the caller is known to see and write the column and the
    // row is in their scope: before that the stored value is never compared, so the answer cannot tell a right guess from a
    // wrong one. Until then the keys are only set aside, and the rest of the write is validated without them.
    const calcKeys = origin === 'recompute' ? [] : Object.keys(values).filter((k) => fresh.columnsByKey.get(k)?.calc != null);
    const calcValues = Object.fromEntries(calcKeys.map((k) => [k, values[k]]));
    const hasCalc = [...fresh.columnsByKey.values()].some((c) => c.calc != null && c.deletedAt === null);
    const hasChecks = fresh.table.checks.length > 0;
    const step = this.calcStep?.impl ?? null;
    // fail closed: a table with calculated columns or row checks is never written without computing and checking them
    if ((hasCalc || hasChecks) && step === null) throw new PlatformError('not_ready', 'Calculated columns and row checks cannot be evaluated right now; try again shortly');
    if (origin === 'recompute') {
      const foreign = Object.keys(values).filter((k) => fresh.columnsByKey.get(k)?.calc == null);
      if (foreign.length > 0) throw new PlatformError('internal', `A recompute writes no values of its own (got: ${foreign.join(', ')})`);
    } else if (calcKeys.length > 0) {
      values = Object.fromEntries(Object.entries(values).filter(([k]) => !calcKeys.includes(k)));
    }

    // SP-CB-01: a sync re-sends a sensitive value it already stored (the row hash changed for another reason, e.g. a DEK rotation changed the
    // hash key). Only the sync's own write compares it, by opening the stored token, and an equal value leaves the cell out of the write: no
    // re-seal, no history, and no status lock on a cell that did not change. A user write never does this (the answer would be an equality oracle).
    if (mode === 'update' && opts.inflow !== undefined && this.sensitive) {
      const same: string[] = [];
      for (const [k, v] of Object.entries(values)) {
        const col = fresh.columnsByKey.get(k);
        if (col?.type !== 'sensitive' || v === null || v === undefined) continue;
        const token = parseSensitiveCell(current!.rec[col.physicalName])?.token;
        if (token && (await this.sensitive.unmask(tx, fresh.table.workspaceId, token)) === String(v)) same.push(k);
      }
      if (same.length > 0) values = Object.fromEntries(Object.entries(values).filter(([k]) => !same.includes(k)));
    }

    const validated = await validateValues(tx, fresh, values, {
      mode,
      origin,
      runId: opts.runId,
      linkAccess: { ctx, rowAccess: memo ? this.memoAccessPort(tx, memo) : this.accessPort(tx) },
      catalog: memo ? memoCatalog(this.catalog, memo) : this.catalog,
      ...(memo ? { memo } : {}),
      file: { rowId: writeRowId, storage: this.storage, currentRec: current?.rec ?? null },
    });
    if (!validated.ok) throw new PlatformError('invalid_values', 'Some values are invalid', { errors: validated.errors });

    const access = await this.resolveAccess(tx, fresh, actor, ctx);

    // --- Task 12, RowWriter step 4 (02 §3 order: … validate → access …), in the plan's exact check order ---
    const action: TableAction = mode === 'update' ? 'edit' : 'create';
    if (!access.actions.includes(action)) throw new PlatformError('forbidden', 'You cannot do that here');

    if (mode === 'update') {
      // `current` is guaranteed non-null here (a missing/archived id never reaches `mode: 'update'`, see the class
      // docstring), so `id as string` below is always the row `current` was loaded for.
      // No `view` action at all (edit granted without view) reads as not visible, like `AccessService.assertRow`.
      const visible = access.actions.includes('view') && (await rowSatisfiesPredicate(tx, fresh, access.rowPredicate.view ?? null, id as string));
      if (!visible) throw notFound();
      const editable = await rowSatisfiesPredicate(tx, fresh, access.rowPredicate.edit ?? null, id as string);
      if (!editable) throw new PlatformError('row_scope', 'This row is outside your edit scope');
    }

    // Every key the caller actually named in `values` (not server-applied defaults). Status columns are excluded:
    // `access.columns` caps them at `read` universally (02 §3, "every column edit except status/system read"), but
    // the engine's own writes (origin 'workflow' + `opts.runId`, already the sole gate `validateValues` enforces
    // above) are not exercising column-level "edit" permission at all — they are the authoritative status-transition
    // mechanism, orthogonal to it. A non-engine actor's status write never reaches here: `validateValues` already
    // rejected it ("Written only by the workflow", `invalid_values`) before `access` was even resolved.
    const writtenKeys = Object.keys(values).filter((k) => fresh.columnsByKey.get(k)?.type !== 'status');
    // a calculated column named in the write must be one the caller can see and write, in a row in their scope (all checked
    // above); only then is it compared with the stored value
    assertWritable(access, [...calcKeys, ...writtenKeys]);
    if (calcKeys.length > 0) {
      const differing = calcKeys.filter((k) => {
        const v = calcValues[k];
        if (current === null) return v !== null && v !== undefined; // an insert has no stored value: empty equals empty
        const col = fresh.columnsByKey.get(k)!;
        const r = validateCell(col, v);
        return !(r.ok && sameValue(r.value, toCell(col, current.rec[col.physicalName])));
      });
      if (differing.length > 0) throw new PlatformError('column_calculated', `Column '${differing[0]}' is calculated and cannot be written`, { columns: differing });
    }

    // Global Constraints: "state column locks apply to every origin except the engine's own mapped writes" — the
    // ONLY bypass is `opts.skipAccess === 'engine_mapped'`, or a *user* actor whose resolved access already includes
    // 'manage' (a human table manager, who could remove the lock themselves anyway). A non-user actor (`workflow`,
    // `inflow`, `system`) always carries `manage` in `AccessService`'s non-user shape (02 §3 "Non-user actors" — full
    // access, `canManage` false) purely so column levels resolve to `edit`; that is not a
    // license to skip locks on every ordinary workflow/inflow write. Only the engine's explicit `skipAccess:
    // 'engine_mapped'` write-back (a mapped column write the workflow design itself owns) may bypass a lock.
    const isManager = actor.kind === 'user' && access.actions.includes('manage');
    // --- end step 4 (before-write checks); the after-write WITH CHECK is below, once the row exists/is updated ---

    const byPhysical = physicalIndex(fresh);
    // (Task 13 review fix) `validated.cells` is every key the CALLER named, not every key whose value actually
    // differs from the row's current one — a PATCH that re-sends a field with its existing value (common: a form
    // that always submits the whole record) must not bump the version, write `row_history`, or report/publish that
    // column as changed. Filtering here, before the "nothing to do" gate just below, makes that gate cover both the
    // pre-existing case (caller sent no keys at all) and this one (caller sent keys, none of them changed) the same
    // way; `changedColumnKeys` below then only ever sees genuine changes.
    const changedCells = mode === 'update' ? changedCellsOnly(byPhysical, current!.rec, validated.cells) : validated.cells;
    // A READ state lock blocks only a value that CHANGES: matched against the keys whose cell survived the unchanged-cell reduction just
    // above (the same `cellValueChanged` equality, against the row read `for update` in this transaction), never the keys merely sent.
    // A HIDDEN lock keeps the old rule (any named key is refused): the caller cannot see the value, so "unchanged" would tell a guess apart.
    // The locks are those of the STORED row's status (`current`), never of the status this write sets.
    if (opts.skipAccess !== 'engine_mapped' && !isManager && writtenKeys.length > 0) {
      const locked = await this.rowAccess.lockedColumns(ctx, fresh, rowStatuses(fresh, current?.rec ?? null));
      const lockedKey = lockedWrittenKey(locked, writtenKeys, fresh.columnsByKey, changedCells);
      if (lockedKey) throw new PlatformError('state_locked', `Column '${lockedKey}' is locked by the current status`, { column: lockedKey });
    }
    // SP-CB-01: a sensitive value is sealed in the vault here and only its token (and a clear tail of at most four characters) is stored
    const effectiveCells = await this.sealSensitive(tx, fresh, byPhysical, changedCells, current?.rec ?? null);
    // config as code: the rows of a config-data table are configuration, read-only in a locked workspace (spec section 6); an apply (silent) writes them
    if (fresh.table.dataRole === 'config' && origin !== 'recompute' && opts.silent !== true) await assertConfigWritable(tx, fresh.table.workspaceId);
    if (fresh.table.dataRole === 'config' && origin !== 'recompute') await assertConfigRow(tx, fresh, mode, validated.cells, effectiveCells, opts.silent === true);

    // --- Track R Task 47: the calculated columns whose inputs this write changes (all of them on insert or `calc: 'all'`),
    // computed on the row as it will be, and written in the same statement: one version bump, one history row, one event ---
    const calcCells: Record<string, unknown> = {};
    const calcRefs: ({ key: string; versionNo: number } | undefined)[] = [];
    let issuesCell: Record<string, unknown> = {};
    const existingIssues = current ? readRuleIssues(current.rec) : [];
    const runCalc = step !== null && (hasCalc || hasChecks || existingIssues.length > 0) && (mode === 'insert' || opts.calc === 'all' || Object.keys(effectiveCells).length > 0);
    if (runCalc) {
      const merged: RawRow = { ...(current?.rec ?? {}), ...effectiveCells };
      const rowValues: Record<string, CellValue> = {};
      for (const col of fresh.columnsByKey.values()) {
        if (col.isSystem || col.deletedAt !== null) continue;
        try {
          rowValues[col.key] = toCell(col, merged[col.physicalName]);
        } catch {
          rowValues[col.key] = null; // a stored value the mapper cannot read is an empty input, not a failed write
        }
      }
      const changedKeys = new Set(changedColumnKeys(byPhysical, effectiveCells));
      // an insert's `created_at` is the transaction timestamp (the column default), so the date a rule version is picked by is
      // the one that gets stored, not Node's clock
      const created = current ? current.rec.created_at : await txTimestamp(tx, memo);
      const out = await step.run(
        tx,
        fresh,
        { values: rowValues, createdAt: new Date(created as string | Date).toISOString(), issues: existingIssues },
        changedKeys,
        ctx,
        { all: mode === 'insert' || opts.calc === 'all', keepOnError: mode === 'update' && origin === 'recompute', ...(opts.calcOnly !== undefined ? { only: opts.calcOnly } : {}) },
      );
      for (const [key, value] of Object.entries(out.cells)) {
        const col = fresh.columnsByKey.get(key)!;
        const stored = current?.rec[col.physicalName];
        if (mode === 'insert' ? value !== null && value !== undefined : cellValueChanged(col.type, stored, value)) {
          calcCells[col.physicalName] = value ?? null;
          calcRefs.push(out.refs?.[key]);
        }
      }
      // (Task 48) Row checks on the row as it will be, calculated cells included. A failed block check refuses the write
      // (nothing is stored: the transaction aborts), except for a recompute, which records it and writes. A warn failure is
      // an issue. The check issues of the row are replaced by this run's; the time an earlier identical issue was found stays.
      let issues = out.issues.filter((i) => i.kind !== 'check');
      if (hasChecks) {
        // A check that reads `previous` (the row as it was before THIS write; empty on an insert) is evaluated only on an insert or when a
        // column it reads that way changes (the changed cells, and the calculated cells, as column keys); a recompute never evaluates it.
        // A skipped check keeps its stored issue untouched (`check-previous.ts`).
        const prevReads = previousReadsOf(fresh.table.checks);
        const changedAll = new Set([...changedKeys, ...changedColumnKeys(byPhysical, Object.fromEntries(Object.keys(calcCells).map((k) => [k, true])))]);
        const skip = skippedChecks({ reads: prevReads, mode, origin, changed: changedAll });
        const checked = await step.checks(
          tx,
          fresh,
          {
            values: { ...rowValues, ...Object.fromEntries(Object.entries(out.cells).map(([k, v]) => [k, v as CellValue])) },
            createdAt: new Date(created as string | Date).toISOString(),
            previous: current ? previousValuesOf(fresh, current.rec, previousColumnsOf(prevReads)) : null,
          },
          ctx,
          skip,
        );
        if (checked.block.length > 0 && origin !== 'recompute') {
          // the access the read path uses: lowered by the state lock of the STORED row (an insert has no stored state, so no lock)
          throw blockedByChecks(current ? await lockedAccessFor(tx, fresh, current.rec, access, actor) : access, checked.block);
        }
        issues = [...issues, ...checkIssuesOf(fresh.table.checks, skip, existingIssues, checked.issues)];
      }
      // `_rule_issues` is written only when it changes (the time an issue was found is not a change)
      if (!sameIssueLists(existingIssues, issues)) issuesCell = { [RULE_ISSUES]: issues.length > 0 ? issues : null };
    }

    if (mode === 'update' && Object.keys(effectiveCells).length === 0 && Object.keys(calcCells).length === 0 && Object.keys(issuesCell).length === 0) {
      const linkTitles = await this.hydrateLinkTitles(tx, fresh, current!.rec, actor, ctx);
      return toRowDTO(fresh, current!.rec, await lockedAccessFor(tx, fresh, current!.rec, access, actor), linkTitles);
    }

    // Inflow's `_source_id`/`_external_key`/`_row_hash`/`_last_seen_sync_run` (02-interfaces.md §3 RowWriteOptions)
    // are fixed physical columns of every generated table, not entries of `meta.columnsByKey` — merged in here,
    // never through `validateValues`. They are never in the trigger config's `keys`, so `wb_row_before` never bumps `version`/history
    // for them (0020_readable_names.sql), which is why they can ride along on the same statement as an ordinary write.
    const cells = { ...effectiveCells, ...calcCells, ...issuesCell, ...inflowCells(opts) };
    await this.assertUniqueWhileBuilding(tx, fresh, writeRowId, effectiveCells, access);
    // a recompute that moved cells of ONE rule version names it in `row_history.rule_ref` (cells of several rules, or of an
    // inline expression, have no single rule to name)
    let ruleRef = opts.ruleRef;
    if (!ruleRef && origin === 'recompute' && calcRefs.length > 0 && Object.keys(effectiveCells).length === 0) {
      const first = calcRefs[0];
      if (first && calcRefs.every((r) => r && r.key === first.key && r.versionNo === first.versionNo)) ruleRef = first;
    }
    await setRowConfig(tx, origin, actor, { ...opts, ruleRef });
    let rec: RawRow;
    // A savepoint: a failed insert/update leaves the whole transaction aborted (Postgres refuses every further
    // statement with 25P02) until a rollback, but mapping a unique-index violation to a friendly message runs its
    // own follow-up query (the conflicting row's displayId) in the same transaction.
    await sql`savepoint wb_write`.execute(tx);
    try {
      rec = mode === 'update' ? await doUpdate(tx, fresh, writeRowId, cells, byPhysical) : await doInsert(tx, fresh, writeRowId, cells, byPhysical, opts.createdAt);
    } catch (err) {
      await sql`rollback to savepoint wb_write`.execute(tx);
      throw await this.mapWriteError(tx, fresh, err, cells, access);
    }
    // Postgres addresses `SAVEPOINT`/`ROLLBACK TO`/`RELEASE` by name, LIFO among active savepoints of that name, so
    // reentrant calls (X5) nest safely even though every call reuses the literal name `wb_write`: each call's own
    // `rollback to` above always targets the savepoint it just created, never an earlier call's. Releasing here on
    // the success path (rather than leaving it open until the caller's transaction ends) keeps a long-lived caller
    // transaction with many reentrant/bulk writes (Task 13's ≤500-row bulk `PATCH`, D's multi-effect commits) from
    // accumulating hundreds of open subtransactions it no longer needs.
    await sql`release savepoint wb_write`.execute(tx);

    // After-write WITH CHECK (Review Focus 2): the row must still satisfy `rowPredicate.edit` (update) /
    // `rowPredicate.create` (insert) once the new values are actually in it — an editor who can reassign a row's
    // scoped column (e.g. its region) away, or a creator whose create scope the submitted values fall outside of,
    // must not have that write stick. Throwing here aborts the CALLER's transaction (same as every other error in
    // `write`), which rolls back the insert/update statement just executed above.
    const newRowId = writeRowId;
    const postPred = access.rowPredicate[action] ?? null;
    if (!(await rowSatisfiesPredicate(tx, fresh, postPred, newRowId))) {
      throw new PlatformError('row_scope', 'This row is outside your edit scope');
    }

    // --- ROW_CREATE_HOOK (02 rev 5, X5) / RowEvents.publish (Task 13) ---
    let finalRec = rec;
    // T11b: a migrated row starts nothing, so the insert's own `returning *` (the AFTER trigger does not touch the row) is the final
    // row, and the link titles of a row nobody reads back are not looked up
    if (mode === 'insert' && origin !== 'migration') {
      const hookLinkTitles = await this.hydrateLinkTitles(tx, fresh, rec, actor, ctx);
      const hookRow = toRowDTO(fresh, rec, access, hookLinkTitles);
      // Runs inside this same transaction, after the insert statement and before RowEvents.publish/the return (02
      // §3 RowsModule): a thrown PlatformError (e.g. checks_failed) propagates and aborts the caller's transaction,
      // so the row is never created. D binds the real hook (on_create starts + their start checks).
      // CE-M1: an imported row starts no `on_create` run and runs no start checks
      if (!opts.silent) await this.createHook(tx, ctx, fresh, hookRow, origin, actor, opts);
      // The hook may have reentrantly written this same row (its own `RowWriter.write` call, X5 — e.g. a
      // status-column write-back): re-read so the returned RowDTO and the row.created event both reflect the row's
      // state after the hook, not just after our own insert statement. A no-op hook re-reads its own just-inserted
      // row, which is harmless (same values).
      const { rel, guard } = tableRef(fresh);
      const reread = (await sql<RawRow>`select * from ${rel} where ${guard} and id = ${newRowId}::uuid`.execute(tx)).rows[0];
      if (reread) finalRec = reread;
    }

    const finalLinkTitles = origin === 'migration' ? new Map<string, string | null>() : await this.hydrateLinkTitles(tx, fresh, finalRec, actor, ctx);
    const finalRow = toRowDTO(fresh, finalRec, access, finalLinkTitles);
    const changedColumns = changedColumnKeys(byPhysical, { ...effectiveCells, ...calcCells });

    // (Task 47) a write that only moved `_rule_issues` changes no column: no version bump, so no event
    if (origin !== 'migration' && opts.events !== 'page' && !opts.silent && (mode === 'insert' || changedColumns.length > 0)) {
      const { depth, rootRunId } = await this.resolveDepthAndRoot(ctx, opts);
      const eventOpts = { origin, actorId: actor.userId ?? null, runId: opts.runId ?? null, syncRunId: opts.syncRunId ?? null, depth, rootRunId };
      if (mode === 'insert') {
        await this.events.publish(tx, fresh, finalRow, 'row.created', changedColumns, eventOpts);
      } else {
        // No link-title hydration for `previous` (an approximation for an event payload, not the UI): a changed
        // link column's OLD id still identifies the row, just without its title.
        const previousRow = toRowDTO(fresh, current!.rec, access);
        const previous = Object.fromEntries(changedColumns.filter((k) => k in previousRow.values).map((k) => [k, previousRow.values[k]]));
        await this.events.publish(tx, fresh, finalRow, 'row.updated', changedColumns, { ...eventOpts, previous });
      }
    }

    // the caller sees the row the way a read would show it; the event above carries the whole row (automation reads it)
    return toRowDTO(fresh, finalRec, await lockedAccessFor(tx, fresh, finalRec, access, actor), finalLinkTitles);
  }

  /**
   * (MIG1-T1) Many migration rows of one table in one call, where a refused row never undoes the others. The rules are `write`'s with
   * origin `migration` (insert-only `createdAt`, only migrated and untouched rows are updated, no event, no `on_create`, history origin
   * `migration` with the batch id); only the statements differ:
   *  - one locked read of the rows and one of their history counts; the ownership refusals (`not_migrated_row`, `user_modified`) and
   *    `created_at_immutable` are decided from them;
   *  - on a table with no calculated column, row check, config role, unique index being built or row scope, each row is validated,
   *    access-checked and sealed in memory, then the inserts go in one `insert … select` and the changed rows in one `update … from`
   *    per column set, whose `not exists` re-checks that no non-migration history appeared; only rows whose values changed are updated;
   *  - every other row goes through `write` itself, each in its own savepoint: a row the in-memory pass found invalid (it may link to a
   *    row of this same call, which exists once the set statements ran), every row of a table the fast path does not cover, and all of
   *    the fast path's rows when one of its statements fails (a unique value, say), so the failing row is found and refused alone.
   * Call-level problems (`not_ready`, an archived table, a schema change, anything not a `PlatformError`) still abort the whole call.
   */
  async writeMany(tx: Transaction<DB>, table: TableMeta, rows: readonly RowWriteManyInput[], origin: RowOrigin, actor: Actor, opts: RowWriteManyOptions): Promise<RowWriteManyResult> {
    if (origin !== 'migration') throw new PlatformError('internal', 'writeMany is only for the migration origin');
    assertMigrationToken(opts.migration, table.table.workspaceId);
    const token = opts.migration;
    const memo = token.memo;
    if (rows.length === 0) return { results: [] };
    let fresh = memo.locked.has(table.table.id) ? memo.meta.get(table.table.id) : undefined;
    if (!fresh) {
      await takeSharedLock(tx, table.table.id);
      fresh = await this.catalog.load(tx, table.table.id, { workspaceId: table.table.workspaceId });
      memo.locked.add(table.table.id);
      memo.meta.set(table.table.id, fresh);
    }
    const meta = fresh;
    if (meta.table.archivedAt !== null) throw new PlatformError('table_archived', 'This table is archived');
    assertNoSchemaChange(table, meta, [...new Set(rows.flatMap((r) => Object.keys(r.values)))]);
    const ws = meta.table.workspaceId;
    const ctx: TenantContext = { workspaceId: ws, actor, requestId: uuidv7() };
    const keys = rows.map((r) => r.id.toLowerCase());
    if (keys.some((k) => !isUuid(k))) throw new PlatformError('invalid_values', 'Every migrated row needs a uuid id', { errors: { id: 'invalid' } });
    if (new Set(keys).size !== keys.length) throw new PlatformError('invalid_values', 'The same id appears twice in one request', { errors: { id: 'duplicate' } });

    // the rows already there (locked, archived ones too: those only refuse) and their history counts
    const { rel, guard } = tableRef(meta);
    const existing = new Map<string, RawRow>();
    for (const row of (await sql<RawRow & { id: string }>`select * from ${rel} where ${guard} and id = any(${keys}::uuid[]) order by id for update`.execute(tx)).rows) existing.set(row.id.toLowerCase(), row);
    const history = new Map<string, { total: number; other: number }>();
    const counts = await sql<{ row_id: string; total: string; other: string }>`
      select row_id, count(*)::text as total, (count(*) filter (where origin <> 'migration'))::text as other
      from public.row_history where workspace_id = ${ws}::uuid and table_id = ${meta.table.id}::uuid and row_id = any(${keys}::uuid[]) group by row_id`.execute(tx);
    for (const c of counts.rows) history.set(c.row_id.toLowerCase(), { total: Number(c.total), other: Number(c.other) });

    const results: (RowWriteManyResult['results'][number] | undefined)[] = new Array(rows.length);
    const refuse = (i: number, reason: string): void => void (results[i] = { id: rows[i]!.id, status: 'refused', reason });
    const access = await this.resolveAccess(tx, meta, actor, ctx);
    const fast = this.#bulkEligible(meta, access);
    const byPhysical = physicalIndex(meta);
    const lockCache = new Map<string, Promise<Record<string, 'read' | 'hidden'>>>();
    type Prepared = { i: number; id: string; current: RawRow | null; cells: Record<string, unknown>; createdAt?: Date };
    let prepared: Prepared[] = [];
    const slow: number[] = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      const key = keys[i]!;
      const prior = existing.get(key);
      const current = prior && prior.archived_at == null ? prior : null;
      const h = history.get(key) ?? { total: 0, other: 0 };
      const createdAt = opts.createdAtById?.get(key);
      if (prior && createdAt && new Date(prior.created_at as Date).getTime() !== createdAt.getTime()) {
        refuse(i, 'created_at_immutable');
        continue;
      }
      if (current ? h.total === 0 : false) {
        refuse(i, 'not_migrated_row');
        continue;
      }
      if (current ? h.other > 0 : h.total > 0) {
        refuse(i, 'user_modified');
        continue;
      }
      if (!fast || (current && readRuleIssues(current).length > 0)) {
        slow.push(i);
        continue;
      }
      const mode = current ? 'update' : 'insert';
      const validated = await validateValues(tx, meta, r.values, {
        mode,
        origin,
        linkAccess: { ctx, rowAccess: this.memoAccessPort(tx, memo) },
        catalog: memoCatalog(this.catalog, memo),
        memo,
        file: { rowId: r.id, storage: this.storage, currentRec: current },
      });
      // `write` gives the final answer for an invalid row once the set statements ran (a link to a row of this call then resolves)
      if (!validated.ok) {
        slow.push(i);
        continue;
      }
      const writtenKeys = Object.keys(r.values).filter((k) => meta.columnsByKey.get(k)?.type !== 'status');
      try {
        assertWritable(access, writtenKeys);
      } catch (err) {
        if (err instanceof PlatformError) {
          refuse(i, err.code);
          continue;
        }
        throw err;
      }
      const cells = current ? changedCellsOnly(byPhysical, current, validated.cells) : validated.cells;
      // a read lock blocks only a changed value (the cells that survived the reduction above); a hidden lock refuses any named key
      if (writtenKeys.length > 0) {
        const statuses = rowStatuses(meta, current);
        const sk = JSON.stringify(statuses);
        let locked = lockCache.get(sk);
        if (!locked) lockCache.set(sk, (locked = this.rowAccess.lockedColumns(ctx, meta, statuses)));
        const lockedMap = await locked;
        if (lockedWrittenKey(lockedMap, writtenKeys, meta.columnsByKey, cells) !== undefined) {
          refuse(i, 'state_locked');
          continue;
        }
      }
      if (current && Object.keys(cells).length === 0) {
        results[i] = { id: r.id, status: 'unchanged' };
        continue;
      }
      prepared.push({ i, id: key, current, cells, ...(createdAt && !current ? { createdAt } : {}) });
    }

    if (prepared.length > 0) {
      // the vault writes of sealing are inside the savepoint too: a failed set statement undoes them before the per-row retry
      await sql`savepoint wb_bulk`.execute(tx);
      try {
        const sealed = [];
        for (const p of prepared) sealed.push({ ...p, cells: await this.sealSensitive(tx, meta, byPhysical, p.cells, p.current) });
        await setRowConfig(tx, origin, actor, { migration: token });
        const groups = new Map<string, typeof sealed>();
        for (const p of sealed) {
          const sig = `${p.current ? 'u' : 'i'}:${p.createdAt ? 'c' : ''}:${Object.keys(p.cells).sort().join(',')}`;
          groups.set(sig, [...(groups.get(sig) ?? []), p]);
        }
        const outcome = new Map<string, RowWriteManyStatus>();
        for (const group of groups.values()) {
          const cols = Object.keys(group[0]!.cells).sort();
          const payload = JSON.stringify(group.map((p) => ({ ...p.cells, id: p.id, ...(p.createdAt ? { created_at: p.createdAt.toISOString() } : {}) })));
          if (group[0]!.current === null) {
            const names = ['id', ...(group[0]!.createdAt ? ['created_at'] : []), ...cols];
            const list = sql.join(names.map((c) => sql.id(c)));
            const ins = await sql<{ id: string }>`
              insert into ${rel} (${list}) select ${list} from jsonb_populate_recordset(null::${rel}, ${payload}::jsonb) where ${guard} returning id`.execute(tx);
            for (const row of ins.rows) outcome.set(row.id.toLowerCase(), 'inserted');
          } else {
            const sets = sql.join(cols.map((c) => sql`${sql.id(c)} = r.${sql.id(c)}`));
            const before = new Map(group.map((p) => [p.id, Number(p.current!.version)]));
            const up = await sql<{ id: string; version: number }>`
              update ${rel} as t set ${sets} from jsonb_populate_recordset(null::${rel}, ${payload}::jsonb) as r
              where ${guard} and t.id = r.id
                and not exists (select 1 from public.row_history h where h.workspace_id = ${ws}::uuid and h.table_id = ${meta.table.id}::uuid and h.row_id = t.id and h.origin <> 'migration')
              returning t.id, t.version`.execute(tx);
            for (const row of up.rows) outcome.set(row.id.toLowerCase(), Number(row.version) !== before.get(row.id.toLowerCase()) ? 'updated' : 'unchanged');
          }
        }
        await sql`release savepoint wb_bulk`.execute(tx);
        for (const p of prepared) {
          const status = outcome.get(p.id);
          // an update the `not exists` held back: someone else's history appeared since the read (it cannot under the row lock, but fail closed)
          results[p.i] = status ? { id: rows[p.i]!.id, status } : { id: rows[p.i]!.id, status: 'refused', reason: 'user_modified' };
        }
      } catch (err) {
        if (!isPgError(err)) throw err;
        await sql`rollback to savepoint wb_bulk`.execute(tx);
        await sql`release savepoint wb_bulk`.execute(tx);
        slow.push(...prepared.map((p) => p.i));
        prepared = [];
      }
    }

    // the per-row path, in request order: `write` decides, a refusal rolls back only its own savepoint
    slow.sort((a, b) => a - b);
    for (const i of slow) {
      const r = rows[i]!;
      const prior = existing.get(keys[i]!);
      const live = prior && prior.archived_at == null ? prior : null;
      const createdAt = opts.createdAtById?.get(keys[i]!);
      await sql`savepoint wb_bulk_row`.execute(tx);
      try {
        const row = await this.write(tx, meta, r.id, r.values, origin, actor, { migration: token, ...(createdAt && !prior ? { createdAt } : {}) });
        await sql`release savepoint wb_bulk_row`.execute(tx);
        results[i] = { id: r.id, status: !live ? 'inserted' : row.version !== Number(live.version) ? 'updated' : 'unchanged' };
      } catch (err) {
        if (!(err instanceof PlatformError) || err.status >= 500 || CALL_LEVEL_CODES.has(err.code)) throw err;
        await sql`rollback to savepoint wb_bulk_row`.execute(tx);
        await sql`release savepoint wb_bulk_row`.execute(tx);
        const reason = (err.details as { reason?: unknown } | undefined)?.reason;
        refuse(i, typeof reason === 'string' ? reason : err.code);
      }
    }
    return { results: results.map((x, i) => x ?? { id: rows[i]!.id, status: 'refused', reason: 'internal' }) };
  }

  /**
   * (MIG1-T2) The status-column writes of runs a migration batch has just adopted, one result per entry in order. `write` with
   * `runId` is the rule (the batch adopted the run, the row is migrated and untouched, no event, history origin `migration`); on a
   * table `writeMany` may write with set statements, one `update … from` per status column does the same, and the history rows it
   * leaves are linked to their runs. A table that is not eligible, and every entry when the set statement fails, goes through
   * `write` one entry at a time, each in its own savepoint: an entry `write` refuses is reported `ok: false` with a reason code.
   * The caller (the adoption) has already checked the rows and holds the row locks. Call-level problems still abort the call.
   */
  async writeStatusMany(tx: Transaction<DB>, table: TableMeta, entries: readonly RowStatusWriteInput[], origin: RowOrigin, actor: Actor, opts: { migration: MigrationWriteToken }): Promise<{ ok: boolean; reason?: string }[]> {
    if (origin !== 'migration') throw new PlatformError('internal', 'writeStatusMany is only for the migration origin');
    assertMigrationToken(opts.migration, table.table.workspaceId);
    const token = opts.migration;
    const memo = token.memo;
    const results: ({ ok: boolean; reason?: string } | undefined)[] = new Array(entries.length);
    if (entries.length === 0) return [];
    let fresh = memo.locked.has(table.table.id) ? memo.meta.get(table.table.id) : undefined;
    if (!fresh) {
      await takeSharedLock(tx, table.table.id);
      fresh = await this.catalog.load(tx, table.table.id, { workspaceId: table.table.workspaceId });
      memo.locked.add(table.table.id);
      memo.meta.set(table.table.id, fresh);
    }
    const meta = fresh;
    if (meta.table.archivedAt !== null) throw new PlatformError('table_archived', 'This table is archived');
    assertNoSchemaChange(table, meta, [...new Set(entries.map((e) => e.column))]);
    const ws = meta.table.workspaceId;
    const ctx: TenantContext = { workspaceId: ws, actor, requestId: uuidv7() };
    const access = await this.resolveAccess(tx, meta, actor, ctx);
    let slow = entries.map((_, i) => i);
    const byColumn = new Map<string, number[]>();
    for (const [i, e] of entries.entries()) byColumn.set(e.column, [...(byColumn.get(e.column) ?? []), i]);
    const physical = (key: string): string | undefined => meta.columnsByKey.get(key)?.physicalName;
    if (this.#bulkEligible(meta, access) && [...byColumn.keys()].every((k) => physical(k) !== undefined)) {
      await sql`savepoint wb_bulk_status`.execute(tx);
      try {
        const { rel, guard } = tableRef(meta);
        await setRowConfig(tx, origin, actor, { migration: token });
        const done = new Set<string>();
        for (const [column, idx] of byColumn) {
          const name = physical(column)!;
          const payload = JSON.stringify(idx.map((i) => ({ id: entries[i]!.rowId.toLowerCase(), [name]: entries[i]!.value })));
          const up = await sql<{ id: string }>`
            update ${rel} as t set ${sql.id(name)} = r.${sql.id(name)} from jsonb_populate_recordset(null::${rel}, ${payload}::jsonb) as r
            where ${guard} and t.id = r.id returning t.id`.execute(tx);
          for (const row of up.rows) done.add(row.id.toLowerCase());
          // `write` records the run on the history row through `wb.run_id`; a set statement has one setting, so this column's rows are linked
          // right after it: only this column's history rows are unlinked and made now (a row in two workflows has one entry per column)
          await sql`select private.link_row_history_run(${ws}::uuid, x.r, x.u) from unnest(${idx.map((i) => entries[i]!.rowId.toLowerCase())}::uuid[], ${idx.map((i) => entries[i]!.runId)}::uuid[]) as x(r, u)`.execute(tx);
        }
        const rowsDone = entries.map((e) => e.rowId.toLowerCase());
        if (rowsDone.some((r) => !done.has(r))) throw new Error('a row of the batch did not take its status');
        await sql`release savepoint wb_bulk_status`.execute(tx);
        for (const i of slow) results[i] = { ok: true };
        slow = [];
      } catch (err) {
        if (!isPgError(err) && !(err instanceof Error && err.message === 'a row of the batch did not take its status')) throw err;
        await sql`rollback to savepoint wb_bulk_status`.execute(tx);
        await sql`release savepoint wb_bulk_status`.execute(tx);
      }
    }
    for (const i of slow) {
      const e = entries[i]!;
      await sql`savepoint wb_bulk_status_row`.execute(tx);
      try {
        await this.write(tx, meta, e.rowId, { [e.column]: e.value }, origin, actor, { migration: token, runId: e.runId });
        await sql`release savepoint wb_bulk_status_row`.execute(tx);
        results[i] = { ok: true };
      } catch (err) {
        if (!(err instanceof PlatformError) || err.status >= 500 || CALL_LEVEL_CODES.has(err.code)) throw err;
        await sql`rollback to savepoint wb_bulk_status_row`.execute(tx);
        await sql`release savepoint wb_bulk_status_row`.execute(tx);
        const reason = (err.details as { reason?: unknown } | undefined)?.reason;
        results[i] = { ok: false, reason: typeof reason === 'string' ? reason : err.code };
      }
    }
    return results.map((r) => r ?? { ok: false, reason: 'internal' });
  }

  /** Whether `writeMany` may write this table's rows with set statements: nothing on it needs a per-row step `write` takes. */
  #bulkEligible(meta: TableMeta, access: ResolvedAccess): boolean {
    const cols = [...meta.columnsByKey.values()] as PhysicalColumnDTO[];
    if (cols.some((c) => c.calc != null)) return false;
    if (meta.table.checks.length > 0 || meta.table.dataRole === 'config') return false;
    if (cols.some((c) => c.unique && (c.indexStatus === 'pending' || c.indexStatus === 'building'))) return false;
    if (cols.some((c) => c.type === 'sensitive') && !this.sensitive) return false;
    if (!(['view', 'create', 'edit'] as const).every((a) => access.actions.includes(a))) return false;
    return (['view', 'create', 'edit'] as const).every((a) => (access.rowPredicate[a] ?? null) === null);
  }

  /** Bulk archive/restore (decision C8/A-2): HTTP single + bulk, Inflow `on_delete: 'mark'`. */
  async setArchived(
    tx: Transaction<DB>,
    table: TableMeta,
    rowIds: string[],
    archived: boolean,
    origin: RowOrigin,
    actor: Actor,
    opts: { runId?: string; syncRunId?: string; events?: 'row' | 'page'; silent?: boolean } = {},
  ): Promise<RowDTO[]> {
    if (origin === 'migration') throw new PlatformError('internal', 'The migration origin cannot archive or restore rows');
    if (rowIds.length === 0) return [];
    await takeSharedLock(tx, table.table.id);
    const fresh = await this.catalog.load(tx, table.table.id, { workspaceId: table.table.workspaceId });
    // Same gate as `write` (§3 step 2): a table-level archive must not accept further row mutations underneath it.
    if (fresh.table.archivedAt !== null) throw new PlatformError('table_archived', 'This table is archived');
    if (rowIds.some((rowId) => !isUuid(rowId))) throw notFound(); // same as write: a malformed id addresses no row
    const ctx: TenantContext = { workspaceId: fresh.table.workspaceId, actor, requestId: uuidv7() };
    const access = await this.resolveAccess(tx, fresh, actor, ctx);

    // (Task 12 review fix) `setArchived` had no access checks at all — any caller could archive/restore any row.
    // Non-user actors (workflow/inflow/system) get full access (02 §3), same as `write`. A user actor needs the
    // table-level `delete` action (archive/restore is the row-deletion surface, decision C8/A-2), and each row must
    // satisfy `rowPredicate.view` (else it does not exist for this actor, `not_found`, never leaking that an
    // out-of-scope row exists) and `rowPredicate.delete` — falling back to `rowPredicate.edit` only when the
    // resolved access has no `delete` entry at all (`ResolvedAccess.rowPredicate` is `Partial<...>`: a key can be
    // *absent*, meaning "no dedicated delete scope was configured", vs. present and `null`, meaning "every row" —
    // `'delete' in access.rowPredicate` distinguishes the two; `??` alone cannot).
    if (actor.kind === 'user') {
      if (!access.actions.includes('delete')) throw new PlatformError('forbidden', 'You cannot do that here');
      const deletePred = 'delete' in access.rowPredicate ? (access.rowPredicate.delete ?? null) : (access.rowPredicate.edit ?? null);
      for (const rowId of rowIds) {
        const visible = access.actions.includes('view') && (await rowSatisfiesPredicate(tx, fresh, access.rowPredicate.view ?? null, rowId));
        if (!visible) throw notFound();
        const allowed = await rowSatisfiesPredicate(tx, fresh, deletePred, rowId);
        if (!allowed) throw new PlatformError('row_scope', 'This row is outside your delete scope');
      }
    }

    if (fresh.table.dataRole === 'config' && opts.silent !== true) await assertConfigWritable(tx, fresh.table.workspaceId); // as in `write`: archive and restore are edits
    await setRowConfig(tx, origin, actor, opts);
    const { rel, guard } = tableRef(fresh);
    // A savepoint, as in `write`: a restore can collide with a unique index (a live-only key whose pair a live row now holds), and
    // mapping that error runs a follow-up query, which an aborted transaction refuses.
    await sql`savepoint wb_archive`.execute(tx);
    let recs: RawRow[];
    try {
      recs = (
        await sql<RawRow>`
          update ${rel} set archived_at = ${archived ? sql`now()` : sql`null`}
          where ${guard} and id = any(${rowIds}::uuid[])
          returning *`.execute(tx)
      ).rows;
    } catch (err) {
      await sql`rollback to savepoint wb_archive`.execute(tx);
      throw await this.mapWriteError(tx, fresh, err, {}, access);
    }
    await sql`release savepoint wb_archive`.execute(tx);
    // (Task 49) A restored row may have missed its calculated cells (a backfill skips archived rows, and an edit never touches
    // one): the calc step runs for it now, as a recompute, so a null calculated cell never reads as a real answer.
    const hasCalc = [...fresh.columnsByKey.values()].some((c) => c.calc !== null && c.deletedAt === null);
    if (!archived && hasCalc) {
      // State locks (Task 50 review, H2b): a restore is not a manager's write, so a row frozen by its state (a lock on a calculated
      // column or on a column one reads) keeps the calculated cells it has: it is left alone, marked `locked_stale` on each
      // calculated column, unless every calculated cell is empty (nothing existing can be overwritten).
      const calcCells = [...fresh.columnsByKey.values()].filter((c) => c.calc !== null && c.deletedAt === null);
      const frozen = await frozenRowIds(tx, fresh.table.workspaceId, fresh, recs as (RawRow & { id: string })[]);
      for (const rec of recs) {
        if (frozen.has(rec.id as string) && calcCells.some((c) => rec[c.physicalName] !== null && rec[c.physicalName] !== undefined)) {
          for (const c of calcCells) await markLockedStale(tx, fresh.table.workspaceId, fresh.table.id, [rec as RawRow & { id: string }], c.key, null);
          continue;
        }
        await this.write(tx, fresh, rec.id as string, {}, 'recompute', RECOMPUTE_ACTOR, { calc: 'all', events: 'page' });
      }
      await setRowConfig(tx, origin, actor, opts);
      const again = (await sql<RawRow>`select * from ${rel} where id = any(${rowIds}::uuid[])`.execute(tx)).rows;
      recs.splice(0, recs.length, ...again);
    }
    const linkTitles = await this.hydrateLinkTitlesForRows(tx, fresh, recs, actor, ctx);
    const rows = recs.map((rec) => toRowDTO(fresh, rec, access, linkTitles));

    // One row.archived|row.restored per row (02 §3 RowsModule; changedColumns `['_archived']` mirrors row_history's
    // own naming for this system-column change, 0004_tables.sql).
    const kind: RowEventKind = archived ? 'row.archived' : 'row.restored';
    const { depth, rootRunId } = await this.resolveDepthAndRoot(ctx, opts);
    const eventOpts = { origin, actorId: actor.userId ?? null, runId: opts.runId ?? null, syncRunId: opts.syncRunId ?? null, depth, rootRunId };
    // events 'page': the caller publishes the page itself (RowEvents.publishPage).
    // silent (the config rows applier, as for `write`): no row event at all, so no automation bound to the table starts from an apply.
    if (opts.events !== 'page' && !opts.silent) {
      for (const row of rows) {
        await this.events.publish(tx, fresh, row, kind, ['_archived'], eventOpts);
      }
    }
    // one lock lookup per distinct status on the batch, not per row
    const dropped = await lockHiddenForRows(tx, fresh, access, actor, recs);
    return recs.map((rec) => toRowDTO(fresh, rec, lockedAccess(access, dropped.get(String(rec.id))), linkTitles));
  }

  /** Only `_last_seen_sync_run` (an underscore column, so the row triggers never bump version/history for it). */
  async markSeen(tx: Transaction<DB>, table: TableMeta, rowIds: string[], syncRunId: string): Promise<void> {
    if (rowIds.length === 0) return;
    const { rel, guard } = tableRef(table);
    await sql`update ${rel} set _last_seen_sync_run = ${syncRunId}::uuid where ${guard} and id = any(${rowIds}::uuid[])`.execute(tx);
  }

  /**
   * (Task 15c, Rev 7 H5, 02-interfaces.md §3) The lock order every multi-row/multi-table commit (D's commit stage)
   * must take BEFORE its first write, so two commits touching the same tables in opposite orders can never deadlock:
   * every table's shared advisory lock (the same key `write`/`setArchived` take, `hashtextextended(tableId, 0)`,
   * lower-cased as `TablesService.addColumn`'s `withDdl` call does) is taken first, for EVERY table, sorted by table
   * id ascending — then, table by table in that same ascending order, `select id from <t> where id = any($ids) order
   * by id for update` locks that table's rows (row ids sorted too). A `write`/`setArchived` call later in the same
   * transaction re-takes the shared lock (Postgres advisory xact locks are re-entrant/stacking per session) and
   * finds the row already locked by its own transaction — a no-op wait.
   *
   * Dedupes `refs` (by (tableId, rowId), case-insensitively) and drops any ref whose `tableId`/`rowId` is not a
   * well-formed uuid (defensive; every real caller only ever names ids it already resolved). A table id that does not
   * resolve under the caller's own RLS (unknown, or another workspace's — `TableCatalog.load` with no `workspaceId`
   * scope, since `lockRows` has no `TenantContext`: the tenant wall alone is the visibility check here, same as any
   * other `tx`-scoped read) is skipped, exactly like a missing row — the caller's later `write` is what reports a
   * missing/invisible table or row, never `lockRows` itself. (Minor lock-probing angle: phase 1 takes the shared
   * advisory lock before visibility is known, so a user who belongs to two workspaces can briefly wait behind a DDL
   * on the other workspace's table by naming its id; it leaks only timing, never data, and the wait is bounded by
   * `withDdl`'s lock timeout.)
   *
   * Callers (D's commit stage) must pass every ref in ONE call and must not rely on any other ordering of their own:
   * `lockRows` re-sorts internally, and locking rows through a different sort elsewhere in the same transaction
   * reintroduces the deadlock this method exists to prevent.
   */
  async lockRows(tx: Transaction<DB>, refs: { tableId: string; rowId: string }[]): Promise<void> {
    const rowIdsByTable = new Map<string, Set<string>>();
    for (const ref of refs) {
      if (!isUuid(ref.tableId) || !isUuid(ref.rowId)) continue;
      const tableId = ref.tableId.toLowerCase();
      let rowIds = rowIdsByTable.get(tableId);
      if (!rowIds) {
        rowIds = new Set();
        rowIdsByTable.set(tableId, rowIds);
      }
      rowIds.add(ref.rowId.toLowerCase());
    }
    const tableIds = [...rowIdsByTable.keys()].sort();

    // Phase 1: every table's shared advisory lock, sorted table id ascending, before any row lock.
    for (const tableId of tableIds) await takeSharedLock(tx, tableId);

    // Phase 2: row locks, table by table in the same ascending order, row ids sorted within each table.
    for (const tableId of tableIds) {
      let meta: TableMeta;
      try {
        meta = await this.catalog.load(tx, tableId, {});
      } catch (err) {
        if (err instanceof PlatformError && err.code === 'not_found') continue; // unknown/invisible table: ignored
        throw err;
      }
      const rowIds = [...rowIdsByTable.get(tableId)!].sort();
      const { rel, guard } = tableRef(meta);
      // Missing row ids simply do not appear in the result; `lockRows` never reports them (the caller's `write` does).
      await sql`select id from ${rel} where ${guard} and id = any(${rowIds}::uuid[]) order by id for update`.execute(tx);
    }
  }

  /**
   * `RowAccessPort.effectiveAccess` takes a `TenantContext`, not `tx` (K's `AccessService` opens its own short
   * transaction/connection to answer it — `write`'s own signature, frozen at 02-interfaces.md §3, has no ctx param,
   * so one is synthesised here). Cross-track concern (Task 11 report): that makes every `write`/`setArchived` call
   * hold two pooled connections at once — its caller's `tx` plus this one — which is a real pool-pressure risk under
   * concurrency (this box's dev Supavisor tenant tops out around 21 simultaneous backend connections; see
   * `rows_write.int-spec.ts`'s concurrency test). The frozen port signature (`effectiveAccess(ctx, tableId)`, no
   * `tx`) means the implementation cannot avoid opening a connection, and `write`'s own frozen signature has nowhere
   * to accept a pre-resolved `EffectiveAccess` from the caller. The one safe, additive mitigation available here — caching the result per
   * caller transaction (`tx` identity) — helps exactly the case Task 11 itself documents as reentrant (X5: several
   * `write`/`setArchived` calls to the same or different tables inside one caller transaction, e.g. D's in-commit
   * effects, Task 13's bulk `PATCH`): those calls now share one resolution per (table, actor) instead of opening a
   * fresh connection per call. It does NOT help N independent, concurrently open caller transactions (e.g. N
   * simultaneous single-row HTTP writes) — each of those still needs its own second connection; that residual risk
   * needs either `AccessService` avoiding a second connection (e.g. resolving access from already-loaded
   * role/claims data) or a wider pool, and is out of Task 11's authority to decide (recorded for K/N).
   */
  private resolveAccess(tx: Transaction<DB>, meta: TableMeta, actor: Actor, ctx: TenantContext): Promise<ResolvedAccess> {
    return this.resolveAccessFor(tx, meta.table.id, actor, ctx);
  }

  /** `resolveAccess` by table id (also a link target's table, for link titles). */
  private async resolveAccessFor(tx: Transaction<DB>, tableId: string, actor: Actor, ctx: TenantContext): Promise<ResolvedAccess> {
    // Roles, workspace and attributes are part of the key: one tx can be driven with several contexts for one actor.
    const cacheKey = `${tableId.toLowerCase()}:${actorCacheKey(ctx)}`;
    let cache = this.accessCache.get(tx);
    if (!cache) {
      cache = new Map();
      this.accessCache.set(tx, cache);
    }
    let pending = cache.get(cacheKey);
    if (!pending) {
      pending = this.txOwn.has(tx) && this.rowAccess.effectiveAccessIn ? this.rowAccess.effectiveAccessIn(tx, actor, tableId) : this.rowAccess.effectiveAccess(ctx, tableId);
      cache.set(cacheKey, pending);
      // A rejected resolution (e.g. the table became unreadable mid-transaction) must not poison later calls in the
      // same transaction with a permanently-cached rejection.
      const own = pending;
      own.catch(() => {
        if (cache!.get(cacheKey) === own) cache!.delete(cacheKey);
      });
    }
    return pending;
  }

  /**
   * The row event's `depth`/`rootRunId` (02 §3 RowsModule): the caller's explicit `opts.depth`/`opts.rootRunId` when
   * either was passed (D's in-commit effects and transition commits always pass both), else `RUN_SUMMARY.chain`
   * when `opts.runId` is set (Rev 7 H10 — A never reads the engine's run table; `NullRunSummary` reports 0/null until D
   * rebinds it), else `0`/`null` (an ordinary ui/api/inflow write with no run at all).
   */
  private async resolveDepthAndRoot(ctx: TenantContext, opts: { depth?: number; rootRunId?: string | null; runId?: string }): Promise<{ depth: number; rootRunId: string | null }> {
    if (opts.depth !== undefined || opts.rootRunId !== undefined) return { depth: opts.depth ?? 0, rootRunId: opts.rootRunId ?? null };
    if (opts.runId) return this.runSummary.chain(ctx, opts.runId);
    return { depth: 0, rootRunId: null };
  }

  /**
   * `title` = the target row's title column value, else its display id, read through the ACTOR's access to the target
   * table (not visible → `null`; see `row-queries.ts`). Moved out to `row-queries.ts` (Task 13) so
   * `RowsService`/`RowDetailService` share the same hydration instead of a second copy; these two methods are thin
   * delegations kept for `write`/`setArchived`'s existing call sites.
   */
  private hydrateLinkTitles(tx: Transaction<DB>, meta: TableMeta, rec: RawRow, actor: Actor, ctx: TenantContext): Promise<Map<string, string | null>> {
    return hydrateLinkTitlesShared(tx, this.catalog, meta, rec, (tableId) => this.resolveAccessFor(tx, tableId, actor, ctx), actor);
  }

  private hydrateLinkTitlesForRows(tx: Transaction<DB>, meta: TableMeta, recs: RawRow[], actor: Actor, ctx: TenantContext): Promise<Map<string, string | null>> {
    return hydrateLinkTitlesForRowsShared(tx, this.catalog, meta, recs, (tableId) => this.resolveAccessFor(tx, tableId, actor, ctx), actor);
  }

  /**
   * Maps a failed insert/update statement to a `PlatformError`: `23505` on a column's unique index `ux_<hex>` →
   * `invalid_values` with "Already used by <displayId>" (writer can `view` the conflicting row — table action AND
   * row scope, Global Constraints §60: "when the writer can read that row") or "Already used by another record";
   * `22003` (numeric field overflow) → `invalid_values` "Number is too large" (best-effort column attribution:
   * `currency` is bounded pre-emptively in row-values.ts, so this is a defensive fallback only, e.g. for a future
   * numeric column type with a narrower Postgres type); anything else through `mapPgError` (so a genuine primary-key
   * collision on a client-chosen create id — two racing inserts with the same id — becomes `duplicate_key`).
   */
  private async mapWriteError(
    tx: Transaction<DB>,
    meta: TableMeta,
    err: unknown,
    cells: Record<string, unknown>,
    access: ResolvedAccess,
  ): Promise<PlatformError | Error> {
    if (!isPgError(err)) return err instanceof Error ? err : new PlatformError('internal', 'Internal error');
    if (err.code === '23505' && err.constraint) {
      // uq_: the index took the constraint's name on attach (Task 15a); `_n`: the temporary unique index on the shadow
      // column of a type change in flight (Task 15b), hit when the written value collides once converted
      const m = /^(?:ux|uq)_([0-9a-f]{32})(?:_n)?$/.exec(err.constraint);
      const col = m ? [...meta.columnsByKey.values()].find((c) => uuidHex(c.id) === m[1]) : undefined;
      if (col) return this.uniqueConflictError(tx, meta, col, cells[col.physicalName], access);
      // SP-CB-08: a composite / partial unique key `uk_<table hex>_<8 hex of the key id>`. No other row is named: the field is the key's first column
      const k = /^uk_([0-9a-f]{32})_([0-9a-f]{8})$/.exec(err.constraint);
      if (k && k[1] === uuidHex(meta.table.id)) {
        const rows = (await sql<{ id: string; column_ids: string[] }>`select id, column_ids from public.data_table_keys where workspace_id = ${meta.table.workspaceId}::uuid and table_id = ${meta.table.id}::uuid`.execute(tx)).rows;
        const first = rows.find((r) => uuidHex(r.id).endsWith(k[2] as string))?.column_ids[0];
        const field = [...meta.columnsByKey.values()].find((c) => c.id === first)?.key ?? '_row';
        return new PlatformError('invalid_values', 'Some values are invalid', { errors: { [field]: 'Already used by another record (this combination of values)' } });
      }
    }
    if (err.code === '22003') {
      const key = [...meta.columnsByKey.values()].find((c) => Object.hasOwn(cells, c.physicalName) && (c.type === 'number' || c.type === 'currency'))?.key;
      return new PlatformError('invalid_values', 'Some values are invalid', { errors: { [key ?? '_value']: 'Number is too large' } });
    }
    return mapPgError(err);
  }

  /**
   * (Task 15a, Rev 7 H5) While a unique column's index is still being built (`index_status` pending|building) the
   * database does not enforce it yet, so the written value is pre-checked against the other rows with the same
   * comparison as the index (`lower(btrim(c))` for a `ci_trim` type) and answers the usual "Already used by …".
   * Best effort: a duplicate that slips in between this check and the build fails the build instead (`unique_failed`).
   */
  private async assertUniqueWhileBuilding(
    tx: Transaction<DB>,
    meta: TableMeta,
    rowId: string,
    cells: Record<string, unknown>,
    access: ResolvedAccess,
  ): Promise<void> {
    for (const col of meta.columnsByKey.values() as Iterable<PhysicalColumnDTO>) {
      if (!col.unique || (col.indexStatus !== 'pending' && col.indexStatus !== 'building')) continue;
      const value = cells[col.physicalName];
      const mode = uniqueModeOf(col.type);
      if (mode === null || value === undefined || value === null) continue;
      const c = sql.id(col.physicalName) as RawBuilder<unknown>;
      // both sides through the index expression in SQL (JS trim()/toLowerCase() differ from btrim/lower)
      const pred = mode === 'ci_trim' ? sql`lower(btrim(${c})) = lower(btrim(${String(value)}::text))` : sql`${c} = ${value}`;
      const { rel, guard } = tableRef(meta);
      const taken = (await sql`select 1 from ${rel} where ${guard} and ${pred} and id <> ${rowId}::uuid limit 1`.execute(tx)).rows.length > 0;
      if (taken) throw await this.uniqueConflictError(tx, meta, col, value, access);
    }
  }

  private async uniqueConflictError(
    tx: Transaction<DB>,
    meta: TableMeta,
    col: PhysicalColumnDTO,
    writtenValue: unknown,
    access: ResolvedAccess,
  ): Promise<PlatformError> {
    // a value the database generated (a code_sequence default) collided with a stored one: nothing was written for this column to look up
    if (writtenValue === undefined) {
      return new PlatformError('conflict', 'The generated code is already in use; try again', { reason: 'code_sequence_collision', column: col.key });
    }
    const { rel, guard } = tableRef(meta);
    const c = sql.id(col.physicalName) as RawBuilder<unknown>;
    const useCi = uniqueModeOf(col.type) === 'ci_trim';
    const cmp = useCi ? sql`lower(btrim(${c}))` : c;
    const key = useCi ? String(writtenValue).trim().toLowerCase() : writtenValue;
    const row = (await sql<{ id: string; row_no: string }>`select id, row_no from ${rel} where ${guard} and ${cmp} = ${key} limit 1`.execute(tx)).rows[0];
    // Global Constraints §60: the displayId is revealed only "when the writer can read THAT ROW" — table-level
    // `view` action is necessary but not sufficient; a row-scoped `rowPredicate.view` (e.g. "created by me") must
    // also match the conflicting row itself, else this message would leak the existence and displayId of a row
    // outside the writer's own view scope (Task 12 review fix — the previous check was action-only).
    const visible = row !== undefined && access.actions.includes('view') && (await rowSatisfiesPredicate(tx, meta, access.rowPredicate.view ?? null, row.id));
    const message = visible ? `Already used by ${displayId(meta.table.recordPrefix, Number(row!.row_no))}` : 'Already used by another record';
    return new PlatformError('invalid_values', 'Some values are invalid', { errors: { [col.key]: message } });
  }
}

/** A link target's meta, loaded once per migration call (the table-ref guard refuses a stale one). */
function memoCatalog(catalog: TableCatalog, memo: MigrationWriteMemo): Pick<TableCatalog, 'load'> {
  return {
    load: async (tx, tableId, opts) => {
      const hit = memo.targetMeta.get(tableId);
      if (hit) return hit;
      const meta = await catalog.load(tx, tableId, opts);
      memo.targetMeta.set(tableId, meta);
      return meta;
    },
  };
}

/** `transaction_timestamp()` is constant within a transaction: a migration call asks once. */
async function txTimestamp(tx: Transaction<DB>, memo: MigrationWriteMemo | null): Promise<Date | string> {
  if (memo?.txTime) return memo.txTime;
  const t = (await sql<{ t: Date | string }>`select transaction_timestamp() as t`.execute(tx)).rows[0]!.t;
  if (memo) memo.txTime = t;
  return t;
}

async function takeSharedLock(tx: Transaction<DB>, tableId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock_shared(hashtextextended(${tableId}::text, 0))`.execute(tx);
}

/**
 * `opts.inflow` (RowWriteOptions, 02-interfaces.md §3) sets three columns from the sync's own row identity, plus
 * `_last_seen_sync_run` from `opts.syncRunId` (the same id `setRowConfig` puts in `wb.sync_run_id`) — "touched by
 * this sync run", so a later `reconcile` pass can tell which rows this run did not see. Without `opts.inflow` this
 * contributes nothing (an ordinary api/ui/workflow write never touches these columns).
 */
function inflowCells(opts: RowWriteOptions): RawRow {
  if (!opts.inflow) return {};
  return {
    _source_id: opts.inflow.sourceId,
    _external_key: opts.inflow.externalKey,
    _row_hash: opts.inflow.rowHash,
    _last_seen_sync_run: opts.syncRunId ?? null,
  };
}

const RECOMPUTE_ACTOR: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };

async function setRowConfig(
  tx: Transaction<DB>,
  origin: RowOrigin,
  actor: Actor,
  opts: { runId?: string; syncRunId?: string; ruleRef?: { key: string; versionNo: number }; skipHistory?: string; migration?: MigrationWriteToken },
): Promise<void> {
  await sql`
    select set_config('wb.origin', ${origin}, true), set_config('wb.actor', ${actor.userId ?? ''}, true),
           set_config('wb.run_id', ${opts.runId ?? ''}, true), set_config('wb.sync_run_id', ${opts.syncRunId ?? ''}, true),
           set_config('wb.rule_ref', '', true), set_config('wb.skip_history', ${opts.skipHistory ?? ''}, true),
           set_config('wb.migration_batch', ${origin === 'migration' ? (opts.migration?.batchId ?? '') : ''}, true)`.execute(tx);
  // after the reset above (which clears the previous write's provenance): a recompute names the rule version it applied
  if (opts.ruleRef) await sql`select set_config('wb.rule_ref', ${JSON.stringify({ key: opts.ruleRef.key, versionNo: opts.ruleRef.versionNo })}, true)`.execute(tx);
}

/** (CE-M2) A migration write may carry a run id (to set the status column) only for a run this very batch adopted. */
async function assertAdoptedRun(tx: Transaction<DB>, ws: string, runId: string, batchId: string): Promise<void> {
  const r = await sql<{ found: boolean }>`
    select exists (select 1 from public.migration_adoptions where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid and batch_id = ${batchId}::uuid) as found`.execute(tx);
  if (!r.rows[0]!.found) throw new PlatformError('internal', 'A migration write may name only a run its own batch adopted');
}

/**
 * (CE-M1) A migration write may update only a row whose whole history is origin `migration`: once anyone (a user, a workflow, a
 * sync) has changed it, or when it has no migration history at all (a row created the normal way), a re-run must never overwrite it.
 */
/** No current row but a history: the row was archived (or removed) after it was migrated; a migration never brings it back. */
async function assertNoHistory(tx: Transaction<DB>, meta: TableMeta, rowId: string, known?: boolean): Promise<void> {
  const found =
    known ??
    (await sql<{ found: boolean }>`
    select exists (select 1 from public.row_history where workspace_id = ${meta.table.workspaceId}::uuid and table_id = ${meta.table.id}::uuid and row_id = ${rowId}::uuid) as found`.execute(tx)).rows[0]!.found;
  if (found) throw new PlatformError('conflict', 'This row was archived since it was migrated and is not brought back', { reason: 'user_modified', rowId });
}

async function assertMigratedAndUntouched(tx: Transaction<DB>, meta: TableMeta, rowId: string, known?: { total: number; other: number }): Promise<void> {
  const { total, other } =
    known ??
    (
      await sql<{ total: string; other: string }>`
    select count(*)::text as total, (count(*) filter (where origin <> 'migration'))::text as other
    from public.row_history where workspace_id = ${meta.table.workspaceId}::uuid and table_id = ${meta.table.id}::uuid and row_id = ${rowId}::uuid`.execute(tx)
    ).rows[0]!;
  if (Number(total) === 0) throw new PlatformError('conflict', 'This row was not created by a migration and cannot be rewritten by one', { reason: 'not_migrated_row', rowId });
  if (Number(other) > 0) throw new PlatformError('conflict', 'This row has changed since it was migrated and is not overwritten', { reason: 'user_modified', rowId });
}

/** The stored values of `keys` in the row as read `for update`, before this write's cells merge in (a sensitive value is never decoded: such a column cannot be read through `previous`). */
function previousValuesOf(meta: TableMeta, rec: RawRow, keys: ReadonlySet<string>): Record<string, CellValue> {
  const out: Record<string, CellValue> = {};
  for (const k of keys) {
    const col = meta.columnsByKey.get(k);
    if (!col || col.isSystem || col.deletedAt !== null || col.type === 'sensitive') continue;
    try {
      out[k] = toCell(col, rec[col.physicalName]);
    } catch {
      out[k] = null; // a stored value the mapper cannot read is empty, as for the new values
    }
  }
  return out;
}

/**
 * 422 `invalid_values` for failed block checks: `details.errors[column] = message` for each column the check names (the same
 * shape as every other `invalid_values`). A check that names no column, or reads or names a column the writer cannot see, gets a
 * generic message under `_value`: the check's own text and the column it points at would otherwise say something about a
 * hidden column.
 */
export function blockedByChecks(access: ResolvedAccess, failed: { check: RowCheck; message: string; reads: readonly string[] }[]): PlatformError {
  const errors: Record<string, string> = {};
  for (const { check, message, reads } of failed) {
    const seen = check.columns.length > 0 && check.columns.every((k) => isVisible(access.columns, k)) && reads.every((k) => isVisible(access.columns, k));
    if (!seen) {
      errors._value ??= 'This row does not pass a check on this table';
      continue;
    }
    for (const k of check.columns) errors[k] ??= message;
  }
  return new PlatformError('invalid_values', 'Some values are invalid', { errors });
}

function sameIssueLists(a: readonly RuleIssue[], b: readonly RuleIssue[]): boolean {
  return a.length === b.length && a.every((x, i) => JSON.stringify([x.kind, x.key, x.code, x.message, x.severity, x.rule, x.columns]) === JSON.stringify([b[i]!.kind, b[i]!.key, b[i]!.code, b[i]!.message, b[i]!.severity, b[i]!.rule, b[i]!.columns]));
}

/**
 * Every key of `values` that the CALLER already knew (present in the possibly-stale `stale` metadata): missing from
 * the freshly reloaded metadata, or present with a different type or physical name → `schema_changed`. A key unknown
 * to `stale` too is left to `validateValues` ("Unknown column") — it was never part of this write's premise.
 */
function assertNoSchemaChange(stale: TableMeta, fresh: TableMeta, keys: string[]): void {
  // the shared lock is held, so no DDL commits from here on: the version is final for this write
  if (stale.schemaVersion !== fresh.schemaVersion) {
    throw new PlatformError('schema_changed', 'This table changed while your write was waiting; reload and try again');
  }
  for (const key of keys) {
    const before = stale.columnsByKey.get(key);
    if (!before) continue;
    const after = fresh.columnsByKey.get(key);
    if (!after || after.type !== before.type || after.physicalName !== before.physicalName) {
      throw new PlatformError('schema_changed', 'This table changed while your write was waiting; reload and try again');
    }
  }
}

/**
 * `id`'s live, non-archived row, or `null` — never a row this write cannot touch. An archived row is "missing" for
 * `write` (02-interfaces.md §3: "missing/archived-invisible → not_found"): `write` never edits archived rows, only
 * `setArchived` does; restore first, then edit. Without this filter, `id !== null` would always resolve `current`
 * (`mode: 'update'`) for an archived row's id, silently applying the edit to an archived row.
 */
async function selectForUpdate(tx: Transaction<DB>, meta: TableMeta, id: string): Promise<{ rec: RawRow; version: number } | null> {
  const { rel, guard } = tableRef(meta);
  const r = (await sql<RawRow & { version: number }>`select * from ${rel} where ${guard} and id = ${id}::uuid and archived_at is null for update`.execute(tx)).rows[0];
  return r ? { rec: r, version: r.version } : null;
}

function physicalIndex(meta: TableMeta): Map<string, PhysicalColumnDTO> {
  const m = new Map<string, PhysicalColumnDTO>();
  for (const c of meta.columnsByKey.values()) m.set(c.physicalName, c);
  return m;
}

/**
 * (Task 13 review fix) `validated.cells` (update mode) filtered to the physical keys whose value actually differs
 * from `currentRec`'s stored one — see the call site in `write`. A key `validated.cells` names but `byPhysical`
 * cannot resolve (should not happen; defensive) is kept rather than silently dropped.
 */
/**
 * (CE-L2 17) A config-data table's row key is a key (spec section 6): a new row needs a non-blank one, an existing row's never changes, and the table holds
 * at most `CONFIG_ROW_LIMIT` live rows. Duplicates are the unique index's (the key column is unique while the table is config). Codes only, never a value.
 */
async function assertConfigRow(tx: Transaction<DB>, table: TableMeta, mode: 'insert' | 'update', cells: Record<string, unknown>, effective: Record<string, unknown>, silent: boolean): Promise<void> {
  const keyId = table.table.rowKeyColumnId;
  const keyCol = keyId ? [...table.columnsByKey.values()].find((c) => c.id === keyId) : undefined;
  if (!keyCol) return;
  if (mode === 'update') {
    if (keyCol.physicalName in effective) throw new PlatformError('invalid_values', 'The row key of a config row cannot change', { errors: { [keyCol.key]: 'row_key_immutable' } });
    return;
  }
  const v = cells[keyCol.physicalName];
  if (v === null || v === undefined || String(v).trim() === '') throw new PlatformError('invalid_values', 'A config row needs its row key', { errors: { [keyCol.key]: 'row_key_required' } });
  // a config apply (silent) is counted once, as a whole, by its rows applier (`assertRowLimits`): rows it archives in the same apply must not count here
  if (silent) return;
  const { rel, guard } = tableRef(table);
  const live = Number((await sql<{ n: string }>`select count(*) n from ${rel} where ${guard} and archived_at is null`.execute(tx)).rows[0]?.n ?? 0);
  if (live >= CONFIG_ROW_LIMIT) throw new PlatformError('invalid_values', `A config table holds at most ${CONFIG_ROW_LIMIT} rows`, { reason: 'config_row_limit', limit: CONFIG_ROW_LIMIT });
}

/**
 * The first written key a state lock refuses, or undefined. A `hidden` lock refuses any written key (changed or not: the caller cannot
 * see the value, so letting an unchanged one through would confirm a guess); a `read` lock refuses only a key whose cell changed
 * (`changedCells` is what survived `changedCellsOnly`, keyed by physical name).
 */
function lockedWrittenKey(locked: Record<string, 'read' | 'hidden'>, writtenKeys: string[], columnsByKey: Map<string, PhysicalColumnDTO | { physicalName: string }>, changedCells: Record<string, unknown>): string | undefined {
  return writtenKeys.find((k) => {
    const level = locked[k];
    if (level === undefined) return false;
    return level === 'hidden' || Object.hasOwn(changedCells, columnsByKey.get(k)!.physicalName);
  });
}

function changedCellsOnly(byPhysical: Map<string, PhysicalColumnDTO>, currentRec: RawRow, cells: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [physical, value] of Object.entries(cells)) {
    const col = byPhysical.get(physical);
    if (!col || cellValueChanged(col.type, currentRec[physical], value)) out[physical] = value;
  }
  return out;
}

/**
 * Whether a column's current stored (raw, `select *`) value differs from a freshly validated write value —
 * type-aware because the two sides are not always directly comparable with `===`: Postgres returns `numeric` as
 * text (`number`/`currency` compare numerically), array order is not meaningful for `multi_select` (set
 * comparison), `file` is a structural (FileRef[]) comparison, and `datetime` compares instants (stored side a `Date`,
 * written side ISO text). Everything else — `link`/`member` (uuids, already lower-cased both sides), `date` (raw
 * `YYYY-MM-DD` text from the DB's 1082 parser and `validateCell`), `text`/`long_text`/`email`/`url`/`phone`/`single_select`/`status`/`checkbox` — compares
 * as text (checkbox: `'t'`/`'true'`/`true` all stringify distinctly from `'f'`/`'false'`/`false`, so text comparison
 * still separates true from false correctly; it just doesn't collapse the different truthy spellings, which never
 * co-occur here since one side is always the driver's own boolean).
 */
function cellValueChanged(type: PhysicalColumnDTO['type'] | undefined, oldValue: unknown, newValue: unknown): boolean {
  const oldEmpty = oldValue === null || oldValue === undefined;
  const newEmpty = newValue === null || newValue === undefined;
  if (oldEmpty || newEmpty) return oldEmpty !== newEmpty;
  switch (type) {
    case 'number':
    case 'currency':
      return Number(oldValue) !== Number(newValue);
    case 'checkbox':
      return Boolean(oldValue) !== Boolean(newValue);
    case 'datetime':
      // The stored side is a `Date` (pg's default timestamptz parser), the written side an ISO string: compare instants.
      return instantOf(oldValue) !== instantOf(newValue);
    case 'multi_select': {
      const norm = (v: unknown): string => JSON.stringify(Array.isArray(v) ? [...v].map(String).sort() : v);
      return norm(oldValue) !== norm(newValue);
    }
    case 'file': {
      const norm = (v: unknown): string =>
        JSON.stringify(Array.isArray(v) ? v.map((f) => (f && typeof f === 'object' ? { path: (f as FileRefLike).path, name: (f as FileRefLike).name, size: (f as FileRefLike).size, mime: (f as FileRefLike).mime } : f)) : v);
      return norm(oldValue) !== norm(newValue);
    }
    case 'photo_checklist':
    case 'location':
      // jsonb does not keep key order: compare with the keys sorted
      return canonicalJson(oldValue) !== canonicalJson(newValue);
    default:
      return String(oldValue) !== String(newValue);
  }
}

function canonicalJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  );
}

/** Epoch ms of a `Date` or timestamp text; unparseable text falls back to itself so it still compares as text. */
function instantOf(v: unknown): number | string {
  const ms = v instanceof Date ? v.getTime() : new Date(String(v)).getTime();
  return Number.isNaN(ms) ? String(v) : ms;
}

interface FileRefLike {
  path?: unknown;
  name?: unknown;
  size?: unknown;
  mime?: unknown;
}

/**
 * `validated.cells`' physical keys, mapped back to logical column keys, in the same order — the row event's
 * `changedColumns` (Task 13). Inflow's underscore columns (`inflowCells`, merged into the write's `cells` AFTER this
 * runs) are never in `byPhysical`, so they never appear here — only the caller's own named/validated columns do.
 */
function changedColumnKeys(byPhysical: Map<string, PhysicalColumnDTO>, cells: Record<string, unknown>): string[] {
  const keys: string[] = [];
  for (const physical of Object.keys(cells)) {
    const col = byPhysical.get(physical);
    if (col) keys.push(col.key);
  }
  return keys;
}

/** `null` regardless of type; `file` (jsonb) needs an explicit cast, `multi_select` (text[]) is cast defensively. */
function cellFragment(col: PhysicalColumnDTO | undefined, value: unknown, physical?: string): RawBuilder<unknown> {
  if (value === null || value === undefined) return sql`null`;
  if (physical === RULE_ISSUES) return sql`${JSON.stringify(value)}::jsonb`;
  if (col?.type === 'file' || col?.type === 'photo_checklist' || col?.type === 'location') return sql`${JSON.stringify(value)}::jsonb`;
  if (col?.type === 'multi_select') return sql`${value}::text[]`;
  return sql`${value}`;
}

async function doInsert(tx: Transaction<DB>, meta: TableMeta, rowId: string, cells: Record<string, unknown>, byPhysical: Map<string, PhysicalColumnDTO>, createdAt?: Date): Promise<RawRow> {
  // INSERT ... VALUES has no WHERE: the shared lock + schemaVersion reload (`assertNoSchemaChange`) covers it
  const { rel } = tableRef(meta); // table-ref-lint: guard-covered
  const colNames = ['id', ...(createdAt ? ['created_at'] : []), ...Object.keys(cells)];
  const colIdents = sql.join(colNames.map((c) => sql.id(c)));
  const valueFrags = [sql`${rowId}::uuid`, ...(createdAt ? [sql`${createdAt}::timestamptz`] : []), ...Object.entries(cells).map(([k, v]) => cellFragment(byPhysical.get(k), v, k))];
  const values = sql.join(valueFrags);
  const r = await sql<RawRow>`insert into ${rel} (${colIdents}) values (${values}) returning *`.execute(tx);
  return r.rows[0] as RawRow;
}

async function doUpdate(tx: Transaction<DB>, meta: TableMeta, id: string, cells: Record<string, unknown>, byPhysical: Map<string, PhysicalColumnDTO>): Promise<RawRow> {
  const { rel, guard } = tableRef(meta);
  const sets = Object.entries(cells).map(([k, v]) => sql`${sql.id(k)} = ${cellFragment(byPhysical.get(k), v, k)}`);
  const r = await sql<RawRow>`update ${rel} set ${sql.join(sets)} where ${guard} and id = ${id}::uuid returning *`.execute(tx);
  return r.rows[0] as RawRow;
}
