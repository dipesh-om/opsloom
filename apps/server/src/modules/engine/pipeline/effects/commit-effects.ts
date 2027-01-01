import type { CheckFailure, CommitEffect, PipelineStepResult, RowValuesInput, TableMeta } from '@wb/types';
import { FOR_EACH_INNER_KINDS, FOR_EACH_MAX } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { afterCommitMark, afterCommitRollbackTo } from '../../../../db/after-commit';
import { PlatformError } from '../../../../common/errors';
import type { Actor, TenantContext } from '../../../../common/request-context';
import type { DB } from '../../../../db/schema.generated';
import { candidates, fireOrder, toEmitterRow } from '../../automation/emitters';
import { invalidDefinition } from '../../graph-check';
import { passesChecked } from '../../templates';
import { engineRuleRefs, transitionExprs, type EngineRuleEnv } from '../../rule-support';
import { mayFire } from '../may-fire';
import type { PipelineContext, PipelineServices } from '../pipeline-context';
import type { RunRow, StateRow, TransitionRow } from '../run-move';
import { checksStage } from '../stages/checks.stage';
import { inputStage } from '../stages/input.stage';
import { COLUMN_TYPES } from '@wb/types';
import { uniqueModeOf } from '../../../tables/ddl/column-types';
import { constraintName, indexName, uuidHex } from '../../../tables/ddl/physical';
import {
  type EffectDeps,
  firedFacts,
  firedRunIds,
  forEachItems,
  resolveTarget,
  scopeRoot,
  tableOf,
  type TemplateFacts,
  workflowActor,
} from './effects-plan';
import { runLedgerPost } from './ledger-post-effect';
import { renderFiredInput, renderValue } from './render-value';
import { identityOf, MAX_EFFECTS, MAX_FIRE_DEPTH, START_KEY } from './effects-validate';
import { isObject } from '../../../../common/is-object';

// Task 12b: the execution of in-commit effects inside the stage-5 transaction (02 rev 5, spec §2.8.1). Everything here runs
// AFTER the commit stage took its locks (`RowWriter.lockRows`, then the runs by id): conditions, values and lookup values are
// evaluated over locked data (Rev 7 H10). Any failure throws; the caller's transaction rolls back as a whole.

/**
 * What one commit carries down the effect tree. One mutable object: `effectCount` counts every effect that runs anywhere in
 * the tree (limit 10), `fireDepth` and `path` describe where the walk is now (own transition = depth 0; `path` holds
 * `<workflowId>:<transitionKey>` identities for the cycle guard), `runs` the runs on the active path (a run cannot be fired
 * while it is mid-move above). `items` counts the `for_each` items of the whole tree (one shared object: at most
 * `FOR_EACH_MAX`, the planning ceiling). A `for_each` item runs on a child chain (`itemChain`) with its own `effectCount`.
 */
export interface EffectChain {
  depth: number;
  rootRunId: string;
  effectCount: number;
  fireDepth: number;
  path: string[];
  runs: string[];
  items: { used: number };
}

export function newChain(base: { depth: number; rootRunId: string }, own: { workflowId: string; transitionKey: string; runId: string }): EffectChain {
  return { depth: base.depth, rootRunId: base.rootRunId, effectCount: 0, fireDepth: 0, path: [identityOf(own.workflowId, own.transitionKey)], runs: [own.runId], items: { used: 0 } };
}

/**
 * The chain one `for_each` item runs on: a FRESH effect count (the item's own budget of `MAX_EFFECTS` for what it sets off) and
 * the parent's fire depth, with the SAME `path`, `runs` and `items` objects, so the cycle guard and the "run mid-move above"
 * guard see the whole transition (what the item pushes it pops again before the next item runs).
 */
export function itemChain(parent: EffectChain): EffectChain {
  return { depth: parent.depth, rootRunId: parent.rootRunId, effectCount: 0, fireDepth: parent.fireDepth, path: parent.path, runs: parent.runs, items: parent.items };
}

// (Task 12b review B2) The chain of the effect whose `create_row` write is in progress, keyed on the transaction (the same
// tx-keyed pattern as the on_create hook's SUPPRESSED set): the row-create hook that write fires reads it, so the start it
// begins is a CHILD of this chain (shared effect count, fire depth and cycle guard) instead of a fresh one.
const ACTIVE = new WeakMap<object, EffectChain[]>();

/** The chain whose `create_row` effect is writing in `tx` right now, if any. */
export function activeEffectChain(tx: object): EffectChain | undefined {
  const st = ACTIVE.get(tx);
  return st?.[st.length - 1];
}

async function withActiveChain<T>(tx: object, chain: EffectChain, fn: () => Promise<T>): Promise<T> {
  const st = ACTIVE.get(tx) ?? [];
  ACTIVE.set(tx, st);
  st.push(chain);
  try {
    return await fn();
  } finally {
    st.pop();
  }
}

/**
 * The chain of a run start that an effect's `create_row` (through an `on_create` binding) began: one level deeper than
 * `parent`, `<workflowId>:@start` on the path, sharing `parent`'s effect count. Refuses before any write: the same start
 * already on the path is `effect_cycle`, deeper than `MAX_FIRE_DEPTH` is `effect_depth`. The caller copies `effectCount`
 * back to `parent` when its effects are done (`closeStartChain`).
 */
export function enterStartChain(parent: EffectChain, base: { depth: number; rootRunId: string }, own: { workflowId: string; runId: string }): EffectChain {
  const id = identityOf(own.workflowId, START_KEY);
  if (parent.fireDepth + 1 > MAX_FIRE_DEPTH) throw guard('effect_depth', `An on_create start would run at depth ${parent.fireDepth + 1}; the limit is ${MAX_FIRE_DEPTH}`);
  if (parent.path.includes(id)) throw guard('effect_cycle', 'Effects create a row whose on_create start runs this same start again within its own chain');
  return { depth: base.depth, rootRunId: base.rootRunId, effectCount: parent.effectCount, fireDepth: parent.fireDepth + 1, path: [...parent.path, id], runs: [...parent.runs, own.runId], items: parent.items };
}

/** Hands the effect count a child start used back to the chain that began it. */
export function closeStartChain(parent: EffectChain, child: EffectChain): void {
  parent.effectCount = Math.max(parent.effectCount, child.effectCount);
}

/** What effects render and act as: the facts of the transition plus the pipeline seams a fired transition needs. */
export interface EffectScope extends TemplateFacts {
  ctx: TenantContext;
  services: PipelineServices;
  /** The rules the effect conditions and the checks of a fired transition may call (Track R Task 55). */
  rules?: EngineRuleEnv;
}

/**
 * The cells of an effect: each value of `values` is a template (`renderMapping`), or `{expr: JsonLogic}` (Track R Task 56),
 * evaluated over the same root in legacy mode with the transition's rules, giving a value of any type. An expression that
 * errors (a rule call that fails, a missing rule) throws `422 rule_error`, which rolls the whole transition back; the message
 * carries the error code only, never the values. Only a top-level value may be `{expr}`.
 */
export function renderEffectValues(e: Pick<CommitEffect, 'key' | 'values'>, root: unknown, rules?: EngineRuleEnv): unknown {
  const out: Record<string, unknown> = {};
  for (const [col, v] of Object.entries(e.values ?? {})) {
    const value = renderValue(e, col, v, root, rules);
    Object.defineProperty(out, col, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

const conflict = (message: string, details?: Record<string, unknown>): PlatformError => new PlatformError('conflict', message, details);
const guard = (code: 'effect_limit' | 'effect_depth' | 'effect_cycle' | 'effect_not_system_only' | 'system_only_shape' | 'effect_shape', message: string): PlatformError =>
  invalidDefinition([{ level: 'error', code, message }]);

/** The post-actions and timers steps every move records (Task 12); a fired transition records the same on its own history row. */
export async function tailSteps(
  tx: Transaction<DB>,
  ws: string,
  run: RunRow,
  from: StateRow | null,
  transition: TransitionRow,
  to: StateRow,
): Promise<PipelineStepResult[]> {
  const emitters = (await tx.selectFrom('emitters').selectAll().where('workspace_id', '=', ws).where('version_id', '=', run.version_id).where('enabled', '=', true).execute()).map(toEmitterRow);
  const queued = fireOrder(from, transition, to).reduce((n, hook) => {
    const at = hook === 'state_exit' ? { stateId: from?.id } : hook === 'state_enter' ? { stateId: to.id } : hook === 'transition' ? { transitionId: transition.id } : {};
    return n + candidates(emitters, hook, at as { stateId?: string; transitionId?: string }).length;
  }, 0);
  // `TimersScheduleHook` (after the move) writes one run_timers row per state timer of `to`, unless the move ends the run
  const scheduled = to.kind === 'final' || to.kind === 'error'
    ? 0
    : Number((await tx.selectFrom('state_timers').select((eb) => eb.fn.countAll().as('n')).where('workspace_id', '=', ws).where('version_id', '=', run.version_id).where('state_id', '=', to.id).executeTakeFirstOrThrow()).n);
  return [
    queued > 0 ? { stage: 'post_actions', status: 'queued', message: `${queued} post-action${queued === 1 ? '' : 's'}`, durationMs: 0 } : { stage: 'post_actions', status: 'skipped', message: 'no post-actions', durationMs: 0 },
    scheduled > 0 ? { stage: 'timers', status: 'passed', message: `${scheduled} timer${scheduled === 1 ? '' : 's'} scheduled`, durationMs: 0 } : { stage: 'timers', status: 'skipped', message: 'no timers', durationMs: 0 },
  ];
}

/**
 * RowWriter's message for a unique-column collision (`uniqueConflictError`, "Already used by <displayId>" or "... another
 * record"). Track A's error is `invalid_values {errors: {<column key>: message}}` with NO constraint and NO column field, so
 * this text is the only signal; it is matched here and nowhere else. TODO(cross-track ask, 03 Track D notes): RowWriter's
 * unique error should carry `{column, constraint}` in `details`; `uniqueCollisions` reads them as soon as they exist.
 */
export const UNIQUE_COLLISION_PREFIX = 'Already used by';

/** The unique-column collisions of an `invalid_values` whose every error is one; `constraint` when the error itself names it. */
function uniqueCollisions(err: PlatformError): { column: string; constraint?: string }[] | null {
  if (err.code !== 'invalid_values' || !isObject(err.details)) return null;
  // structured form (once RowWriter sends it): details.column / details.constraint
  if (typeof err.details.column === 'string' && typeof err.details.constraint === 'string') return [{ column: err.details.column, constraint: err.details.constraint }];
  if (!isObject(err.details.errors)) return null;
  const entries = Object.entries(err.details.errors);
  if (entries.length === 0 || !entries.every(([, m]) => typeof m === 'string' && m.startsWith(UNIQUE_COLLISION_PREFIX))) return null;
  return entries.map(([column]) => ({ column }));
}

/**
 * The real name of a column's unique index/constraint, from the catalog and the DDL naming helpers (`tables/ddl/physical`):
 * `uq_<hex>` for an exact-mode unique column once its index is built (the index is attached as a constraint and takes that
 * name, Task 15a); `ux_<hex>` for a `ci_trim` (text) column, whose expression index cannot be a constraint, and for any column
 * whose index is still pending or building. This derivation is only the FALLBACK: a unique index built synchronously on an
 * empty table exists only as `ux_<hex>` while `index_status` is 'ready', so `uniqueIndexNames` reads the real names from the
 * catalog BEFORE the write (after a failed write the transaction is aborted) and `found` wins.
 */
export function uniqueConstraintName(meta: TableMeta | null, column: string, found?: ReadonlyMap<string, string>): string {
  const col = meta?.columnsByKey.get(column);
  if (!col) return column;
  const real = found?.get(column);
  if (real !== undefined) return real;
  const attached = col.indexStatus === 'ready' && uniqueModeOf(col.type) === 'exact';
  return attached ? constraintName(col.id, 'uq') : indexName(uuidHex(col.id), 'ux');
}

/**
 * The real name of the unique index/constraint of each unique column of `meta`, by column key, from pg_index (a unique,
 * non-primary index on the table named `ux_<col hex>` or `uq_<col hex>`: plain, `lower(btrim(..))` expression
 * and constraint-attached indexes alike). Columns without a match are absent (the caller falls back to the derivation).
 */
export async function uniqueIndexNames(tx: Transaction<DB>, meta: TableMeta): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...meta.columnsByKey.values()].filter((c) => c.unique);
  if (unique.length === 0) return out;
  const rows = (
    await sql<{ name: string }>`
      select ic.relname::text as name
      from pg_index i
      join pg_class ic on ic.oid = i.indexrelid
      join pg_class tc on tc.oid = i.indrelid
      join pg_namespace n on n.oid = tc.relnamespace
      where n.nspname = ${meta.schema} and tc.relname = ${meta.physicalName} and i.indisunique and not i.indisprimary
      order by ic.relname`.execute(tx)
  ).rows;
  return pickUniqueIndexes(unique, rows);
}

/**
 * Pairs each unique column with its index by index NAME (`ux_<col hex>` / `uq_<col hex>`, the DDL naming helpers). A substring
 * test over the index definition matched the wrong index when one physical column name contains another (`name`, `name_first`).
 */
export function pickUniqueIndexes(unique: readonly { key: string; id: string }[], rows: readonly { name: string }[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of unique) {
    const hex = uuidHex(c.id);
    const hit = rows.find((r) => r.name === indexName(hex, 'ux') || r.name === constraintName(c.id, 'uq'));
    if (hit) out.set(c.key, hit.name);
  }
  return out;
}

/**
 * The status column (and any other engine-managed column) is written by the engine's own move and nowhere else, whatever a
 * definition says: validation refuses it too, this is the guard that holds even for a graph published before that rule.
 */
export function assertNoEngineColumns(e: CommitEffect, meta: TableMeta, cells: Record<string, unknown>): void {
  for (const k of Object.keys(cells)) {
    const col = meta.columnsByKey.get(k);
    if (col && COLUMN_TYPES.has(col.type) && COLUMN_TYPES.get(col.type).kind === 'engine') throw guard('effect_shape', `Effect "${e.key}" cannot write the engine-managed column "${k}"`);
  }
}

/**
 * An effect's failure as the transition's HTTP result (02 rev 5): a unique-column collision is `409 duplicate_key` (details
 * `{constraint, effect}`), a blocking check of a fired transition keeps `422 checks_failed` with each `failures[].key`
 * prefixed `<effectKey>/` (a check of a transition fired by a fired transition reads `<outer>/<inner>/<check>`: every level
 * adds its own effect key on the way out), every other `PlatformError` keeps its code and gains `details.effect` (the
 * innermost effect wins).
 */
export function asEffectError(e: CommitEffect, err: unknown, written: TableMeta | null, uniqueNames?: ReadonlyMap<string, string>): unknown {
  if (!(err instanceof PlatformError)) return err;
  const base = isObject(err.details) ? err.details : {};
  const collisions = uniqueCollisions(err);
  if (collisions) {
    return new PlatformError('duplicate_key', `Effect "${e.key}": a record with this key already exists (${collisions.map((c) => c.column).join(', ')})`, {
      ...base,
      constraint: collisions[0].constraint ?? uniqueConstraintName(written, collisions[0].column, uniqueNames),
      column: collisions[0].column,
      effect: e.key,
    });
  }
  if (err.code === 'checks_failed' && Array.isArray(base.failures)) {
    const failures = (base.failures as CheckFailure[]).map((f) => ({ ...f, key: `${e.key}/${f.key}` }));
    return new PlatformError('checks_failed', err.message, { ...base, failures });
  }
  return new PlatformError(err.code, err.message, { ...base, effect: base.effect ?? e.key });
}


/** What an earlier effect left for the later ones (`effects.<key>`): a written row, or a `for_each`'s `{count, ids, skipped}`. */
type EffectResults = Map<string, { id?: string; values?: Record<string, unknown> } & Partial<ForEachResult>>;

/** One item a `skip` for_each rolled back alone: its list index, the target row id (a fired item), and why. */
export interface ForEachSkipped {
  index: number;
  id?: string;
  code: string;
  message: string;
}

/** `effects.<key>` of a `for_each`: the applied items' count and row ids (created or fired, in list order) and the skipped ones. */
export interface ForEachResult {
  count: number;
  ids: string[];
  skipped: ForEachSkipped[];
}

/** What a failed effect had reached, for the error it becomes: the table it wrote (with its unique index names) and the row it targeted. */
interface EffectTrack {
  written: TableMeta | null;
  uniqueNames?: Map<string, string>;
  targetId?: string;
}

/** An effect's condition over `root` (true when it has none); one that cannot be evaluated fails the commit (no values quoted). */
function conditionHolds(e: CommitEffect, root: unknown, rules: EngineRuleEnv | undefined): boolean {
  if (e.condition === undefined) return true;
  try {
    const r = passesChecked(e.condition, root, rules);
    // a rule call that errors fails the commit like the old evaluator's throw (the message carries no values)
    if (r.errored) throw new Error('a rule it calls could not run');
    return r.passed;
  } catch (x) {
    throw invalidDefinition([{ level: 'error', code: 'effect_shape', message: `The condition of effect "${e.key}" could not be evaluated: ${x instanceof Error ? x.message : String(x)}` }]);
  }
}

/**
 * Runs `effects` in declared order over the locked data. Returns one `PipelineStepResult` per effect (`stage 'commit'`, `key
 * 'effect:<key>'`, `passed` or `skipped` when its condition is false; a `for_each` step carries `detail: {count, skipped}`).
 * `fired` collects the ids of the runs moved by `fire_transition` effects anywhere in the tree (the caller notifies them and
 * drives their automatic transitions after commit).
 */
export async function evaluateEffects(
  tx: Transaction<DB>,
  d: EffectDeps,
  scope: EffectScope,
  effects: CommitEffect[],
  chain: EffectChain,
  fired: string[],
): Promise<PipelineStepResult[]> {
  const steps: PipelineStepResult[] = [];
  const results: EffectResults = new Map();
  const resultsDoc = (): Record<string, unknown> => Object.fromEntries(results);
  const workflowId = scope.run.workflow_id;
  const actor: Actor = scope.actor.kind === 'workflow' ? scope.actor : workflowActor(workflowId, scope.actor.userId);

  // a ledger_post runs last (publish refuses anything else after it); a definition that got here otherwise stops before any write
  const firstPost = effects.findIndex((x) => x.kind === 'ledger_post');
  if (firstPost >= 0 && effects.slice(firstPost).some((x) => x.kind !== 'ledger_post')) throw guard('effect_shape', 'A ledger_post must come after every other effect');

  for (const e of effects) {
    const t0 = Date.now();
    const step = (status: PipelineStepResult['status'], message?: string, detail?: Record<string, unknown>): PipelineStepResult => ({
      stage: 'commit',
      key: `effect:${e.key}`,
      status,
      ...(message !== undefined ? { message } : {}),
      ...(detail !== undefined ? { detail } : {}),
      durationMs: Date.now() - t0,
    });
    const root = scopeRoot(scope, resultsDoc());
    const track: EffectTrack = { written: null };
    try {
      if (!conditionHolds(e, root, scope.rules)) {
        steps.push(step('skipped', 'condition is false'));
        continue;
      }
      // limit before any write of this effect (a for_each is ONE effect here: its items have their own budget)
      if (chain.effectCount + 1 > MAX_EFFECTS) throw guard('effect_limit', `More than ${MAX_EFFECTS} effects would run in this transition's tree`);
      chain.effectCount += 1;

      if (e.kind === 'for_each') {
        const out = await runForEach(tx, d, scope, e, root, chain, results, fired, actor);
        results.set(e.key, out);
        const message = `${out.count} item${out.count === 1 ? '' : 's'} applied${out.skipped.length > 0 ? `, ${out.skipped.length} skipped` : ''}`;
        steps.push(step('passed', message, { count: out.count, skipped: out.skipped }));
        continue;
      }
      const out = await runSingle(tx, d, scope, e, root, chain, results, fired, actor, track);
      results.set(e.key, out.result);
      steps.push(step('passed', out.message));
    } catch (err) {
      throw asEffectError(e, err, track.written, track.uniqueNames);
    }
  }
  return steps;
}

/**
 * One effect of a single kind (create_row, update_row, fire_transition, ledger_post), its condition already checked and its
 * count taken: the one code path a top-level effect and every `for_each` item go through. Returns what `effects.<key>` holds.
 */
async function runSingle(
  tx: Transaction<DB>,
  d: EffectDeps,
  scope: EffectScope,
  e: CommitEffect,
  root: ReturnType<typeof scopeRoot>,
  chain: EffectChain,
  results: EffectResults,
  fired: string[],
  actor: Actor,
  track: EffectTrack,
): Promise<{ result: { id: string; values?: Record<string, unknown> }; message?: string }> {
  if (e.kind === 'ledger_post') {
    const out = await runLedgerPost(tx, scope, e, root);
    return { result: { id: out.id }, message: out.message };
  }
  if (e.kind === 'create_row') {
    const meta = await tableOf(tx, d, scope.ws, e.table);
    if (!meta) throw new PlatformError('not_found', `Effect "${e.key}": its table no longer exists`);
    track.written = meta;
    track.uniqueNames = await uniqueIndexNames(tx, meta); // read before the write: the transaction is aborted after a failure
    const values = renderEffectValues(e, root, scope.rules);
    const row = await withActiveChain(tx, chain, () =>
      d.rows.write(tx, meta, null, (isObject(values) ? values : {}) as RowValuesInput, 'workflow', actor, {
        runId: scope.run.id,
        depth: chain.depth,
        rootRunId: chain.rootRunId,
      }),
    );
    return { result: { id: row.id, values: row.values } };
  }
  if (e.kind === 'update_row') {
    const target = await resolveTarget(tx, d, e, scope, root, results);
    if (!target) throw conflict(`Effect "${e.key}": no row to update (its target resolves to nothing)`, { effect: e.key });
    track.written = target.meta;
    track.targetId = target.rowId;
    track.uniqueNames = await uniqueIndexNames(tx, target.meta);
    const values = renderEffectValues(e, root, scope.rules);
    const cells = (isObject(values) ? values : {}) as RowValuesInput;
    assertNoEngineColumns(e, target.meta, cells);
    const row = await d.rows.write(tx, target.meta, target.rowId, cells, 'workflow', actor, {
      runId: scope.run.id,
      skipAccess: 'engine_mapped',
      // read under the lock by `resolveTarget`: a row that vanished or was archived since is not_found, never an insert
      expectedVersion: target.version,
      depth: chain.depth,
      rootRunId: chain.rootRunId,
    });
    return { result: { id: row.id, values: row.values } };
  }
  if (e.kind === 'fire_transition') {
    const out = await fireSystemOnly(tx, d, scope, e, root, chain, results, fired, track);
    return { result: { id: out.rowId, values: { runId: out.runId, state: out.state } }, message: `fired ${out.label} on run #${out.runNo}` };
  }
  throw guard('effect_shape', `Effect "${e.key}" has the unknown kind "${String(e.kind)}"`);
}

/** SQLSTATEs after which the transaction cannot go on: a `skip` for_each never skips an item past one of them. */
const POISONING = new Set(['57014', '40P01', '40001', '25P03']);

/**
 * Whether an item's failure poisons the whole transaction (statement timeout or cancel, deadlock, serialization failure, idle-in-
 * transaction timeout, any connection error: class 08), read from the pg error itself or one it wraps (`cause`). RowWriter maps a
 * driver error into a `PlatformError` without a cause, so the mapped forms count too: `statement_timeout` (57014) and `conflict`
 * `lock_contention` (40P01, 55P03). `internal` (40001, 25P03 and 08 map to it) and `pipeline_timeout` are never skipped either.
 */
export function isPoisoningError(err: unknown): boolean {
  for (let cur: unknown = err, hops = 0; cur instanceof Error && hops < 8; cur = (cur as { cause?: unknown }).cause, hops++) {
    const code = (cur as { code?: unknown }).code;
    if (cur instanceof PlatformError) {
      if (code === 'statement_timeout' || code === 'internal' || code === 'pipeline_timeout') return true;
      if (code === 'conflict' && isObject(cur.details) && cur.details.reason === 'lock_contention') return true;
    } else if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) && (POISONING.has(code) || code.startsWith('08'))) {
      return true;
    }
  }
  return false;
}

/**
 * A fault of the step's definition rather than of one item: `invalid_definition` (`effect_limit`, `effect_depth`, `effect_cycle`,
 * `effect_not_system_only`, `system_only_shape`, `effect_shape`) and a nested `for_each` over the total cap. Every item would hit it,
 * so a `skip` for_each never skips it: it fails the step, which would otherwise report success with nothing applied.
 */
export function isDefinitionFault(err: unknown): boolean {
  return err instanceof PlatformError && (err.code === 'invalid_definition' || err.code === 'for_each_too_many');
}

/** An item's failure under `abort`: the item's error (already translated for its inner effect), named by the for_each and the item. */
function itemError(e: CommitEffect, err: unknown, index: number, id: string | undefined): unknown {
  if (!(err instanceof PlatformError)) return err;
  const base = isObject(err.details) ? err.details : {};
  return new PlatformError(err.code, err.message, { ...base, effect: e.key, item: { index, ...(id !== undefined ? { id } : {}) } });
}

/**
 * A `for_each` (its condition already true, counted as ONE effect in `chain`): reads the list (`forEachItems`, `e.max`), holds the
 * whole tree to `FOR_EACH_MAX` items, then runs the inner effect once per item in list order, through `runSingle`, with `item` (or
 * `as`) and `itemIndex` in the root, on its own child chain (`itemChain`: a fresh budget of `MAX_EFFECTS`). `abort` (default): the
 * first failing item fails the transition (`details.effect` = this key, `details.item` = `{index, id?}`). `skip`: each item runs in
 * `savepoint for_each_item`; a failure rolls back to it (with the after-commit work and fired runs the item registered) and is
 * listed, unless it poisons the transaction (`isPoisoningError`), is a fault of the definition (`isDefinitionFault`) or is not a
 * platform error: those always fail the transition.
 */
async function runForEach(
  tx: Transaction<DB>,
  d: EffectDeps,
  scope: EffectScope,
  e: CommitEffect,
  root: ReturnType<typeof scopeRoot>,
  chain: EffectChain,
  results: EffectResults,
  fired: string[],
  actor: Actor,
): Promise<ForEachResult> {
  const inner = e.effect;
  if (!inner || typeof e.over !== 'string' || !(FOR_EACH_INNER_KINDS as readonly string[]).includes(inner.kind)) {
    throw guard('effect_shape', `Effect "${e.key}" (for_each) needs over and one create_row or fire_transition effect`);
  }
  const list = forEachItems(root, e.over, e.max ?? FOR_EACH_MAX);
  if (chain.items.used + list.length > FOR_EACH_MAX) {
    throw new PlatformError('for_each_too_many', `A transition may cover at most ${FOR_EACH_MAX} items across its for_each effects`, { over: e.over, count: chain.items.used + list.length, max: FOR_EACH_MAX });
  }
  chain.items.used += list.length;
  const name = e.as ?? 'item';
  const skip = e.onItemFailure === 'skip';
  const out: ForEachResult = { count: 0, ids: [], skipped: [] };
  for (let index = 0; index < list.length; index++) {
    const itemRoot = { ...root, [name]: list[index], itemIndex: index } as ReturnType<typeof scopeRoot>;
    const child = itemChain(chain);
    const track: EffectTrack = { written: null };
    const mark = afterCommitMark(tx);
    const firedMark = fired.length;
    if (skip) await sql`savepoint for_each_item`.execute(tx);
    try {
      let applied: { id: string } | null = null;
      if (conditionHolds(inner, itemRoot, scope.rules)) {
        child.effectCount += 1; // the item's inner effect, the first of its own budget
        applied = (await runSingle(tx, d, scope, inner, itemRoot, child, results, fired, actor, track)).result;
      }
      if (skip) await sql`release savepoint for_each_item`.execute(tx);
      if (applied) {
        out.count += 1;
        out.ids.push(applied.id);
      }
    } catch (err) {
      const translated = asEffectError(inner, err, track.written, track.uniqueNames);
      if (!skip || !(translated instanceof PlatformError) || isPoisoningError(err) || isPoisoningError(translated) || isDefinitionFault(translated)) throw itemError(e, translated, index, track.targetId);
      await sql`rollback to savepoint for_each_item`.execute(tx);
      await sql`release savepoint for_each_item`.execute(tx);
      afterCommitRollbackTo(tx, mark);
      fired.length = firedMark;
      out.skipped.push({ index, ...(track.targetId !== undefined ? { id: track.targetId } : {}), code: translated.code, message: translated.message });
    }
  }
  return out;
}

/** A transition an effect fires runs inside the parent's commit, so it may carry no form, pre-calls or transforms (a compat step's transforms are for the compat trigger only). */
export function assertFiredShape(effectKey: string, key: string, t: { form_id: unknown; form_version_id: unknown; pre_calls: unknown; transforms: unknown }): void {
  const preCalls = Array.isArray(t.pre_calls) ? t.pre_calls : [];
  const transforms = Array.isArray(t.transforms) ? t.transforms : [];
  if (t.form_id !== null || t.form_version_id !== null || preCalls.length > 0 || transforms.length > 0) {
    throw guard('system_only_shape', `Transition "${key}" is fired by effect "${effectKey}" but has a form, pre-calls or transforms`);
  }
}

/**
 * `fire_transition`: fires `e.transitionKey` on the target row's running run as the workflow (Q7: workflow service identity,
 * full data access within its workspace). Not `PipelineService.fire`: stage 1 is skipped (the guard IS this function:
 * only a `system_only` transition of the target run's own pinned version, with no form, pre-calls or transforms, and the limits
 * of `chain`), stage 2 validates `{}` against the transition's `input_schema`, stage 3 runs the `pre` checks (the rows are
 * locked already), then the target's status column is written, its own effects run (depth + 1), and `applyMove` writes its
 * `run_history` row (`actor_kind 'workflow'`, note `Fired by run #N <key> (effect <k>)`, the steps of its own pipeline).
 */
async function fireSystemOnly(
  tx: Transaction<DB>,
  d: EffectDeps,
  parent: EffectScope,
  e: CommitEffect,
  root: ReturnType<typeof scopeRoot>,
  chain: EffectChain,
  parentResults: ReadonlyMap<string, { id?: unknown }>,
  fired: string[],
  track?: EffectTrack,
): Promise<{ rowId: string; runId: string; state: string; label: string; runNo: number }> {
  const ws = parent.ws;
  const key = e.transitionKey ?? '';
  const target = await resolveTarget(tx, d, e, parent, root, parentResults);
  if (!target) throw conflict(`Effect "${e.key}": no row to fire "${key}" on (its target resolves to nothing)`, { effect: e.key });
  if (track) track.targetId = target.rowId;
  const runIds = await firedRunIds(tx, ws, e.table, target.rowId, key);
  if (runIds.length === 0) throw conflict(`Effect "${e.key}": no running run of the target row has a transition "${key}"`, { effect: e.key, transition: key });
  if (runIds.length > 1) throw conflict(`Effect "${e.key}": ${runIds.length} running runs of the target row have a transition "${key}"`, { effect: e.key, transition: key });

  if (chain.fireDepth + 1 > MAX_FIRE_DEPTH) throw guard('effect_depth', `Effect "${e.key}" would fire "${key}" at depth ${chain.fireDepth + 1}; the limit is ${MAX_FIRE_DEPTH}`);
  const run = await tx.selectFrom('workflow_runs').selectAll().where('workspace_id', '=', ws).where('id', '=', runIds[0]).forNoKeyUpdate().executeTakeFirst();
  if (!run || run.status !== 'running') throw conflict(`Effect "${e.key}": the target run is not running`, { effect: e.key });
  if (chain.runs.includes(run.id)) throw conflict(`Effect "${e.key}": run #${run.run_no} is already moving in this transition (an effect cannot fire it)`, { effect: e.key });
  const t2 = await tx.selectFrom('transitions').selectAll().where('workspace_id', '=', ws).where('version_id', '=', run.version_id).where('key', '=', key).executeTakeFirst();
  if (!t2) throw conflict(`Effect "${e.key}": the target run has no transition "${key}"`, { effect: e.key, transition: key });
  const id = identityOf(run.workflow_id, key);
  if (chain.path.includes(id)) throw guard('effect_cycle', `Effect "${e.key}" fires "${key}" again within its own chain`);
  // the one rule of who may fire what (`mayFire('effect')`: only a system_only transition), not a copy of it
  const allowed = mayFire('effect', { key, isAutomatic: t2.is_automatic, systemOnly: t2.system_only });
  if (!allowed.ok) throw guard('effect_not_system_only', `Effect "${e.key}" cannot fire "${key}": ${allowed.message} (was the target workflow republished?)`);
  assertFiredShape(e.key, key, t2);
  if (t2.from_state_id !== null && t2.from_state_id !== run.current_state_id) {
    throw conflict(`Effect "${e.key}": "${key}" is not available from the state of run #${run.run_no}`, { effect: e.key, transition: key });
  }

  const firedInput = renderFiredInput(e, root, parent.rules);
  const ff = await firedFacts(tx, ws, target.meta, target.rowId, run, t2, parent.actor, firedInput);
  if (!ff) throw new PlatformError('internal', 'The target state of the fired transition is gone');
  const { facts, from, to } = ff;
  const actor2 = facts.actor;
  const ctx2: TenantContext = { workspaceId: ws, requestId: parent.ctx.requestId, actor: actor2 };
  const version = await d.graphs.load(tx, run.version_id, ws);

  const p2: PipelineContext = {
    ctx: ctx2,
    run,
    version,
    transition: t2,
    row: null,
    rowValues: facts.row,
    table: target.meta,
    trigger: 'effect',
    request: { input: firedInput },
    interactive: false,
    seen: { rowVersion: null, lockVersion: run.lock_version },
    input: firedInput,
    values: { columns: {}, context: {} },
    calls: {},
    steps: [{ stage: 'access', status: 'skipped', message: 'system transition', durationMs: 0 }],
    warnings: [],
    fromStateKey: facts.fromKey,
    toStateKey: facts.toKey,
    services: parent.services,
    now: facts.now,
  };
  // the fired transition's own rule calls, resolved in this transaction (nothing is read when it calls none)
  const ruleEnv = engineRuleRefs(transitionExprs(t2)).length > 0 ? await d.ruleEnv?.(tx, ws, transitionExprs(t2)) : undefined;
  if (ruleEnv) p2.ruleEnv = ruleEnv;

  const t0 = Date.now();
  chain.fireDepth += 1;
  chain.path.push(id);
  chain.runs.push(run.id);
  try {
    await inputStage(p2);
    // Known limits of a fired transition's checks: only the `pre` pass runs (no pre-calls, so `calls.*` is empty and a check
    // reading it is refused at design time, `system_only_shape`), and a FUNCTION check runs through `functions.invoke` on its
    // own connection: it cannot see this transaction's earlier (uncommitted) effect writes, and its `function_results` audit row
    // is not part of this transaction, so it can outlive a rollback of the whole commit.
    await checksStage(p2, 'pre');

    const statusKey = [...target.meta.columnsByKey.values()].find((c) => c.id === run.status_column_id)?.key ?? null;
    if (statusKey === null) throw new PlatformError('internal', 'The status column of the fired workflow is gone');
    const written = await d.rows.write(tx, target.meta, target.rowId, { ...p2.values.columns, [statusKey]: to.key }, 'workflow', actor2, {
      runId: run.id,
      skipAccess: 'engine_mapped',
      expectedVersion: target.version,
      depth: chain.depth,
      rootRunId: chain.rootRunId,
    });

    const own = (Array.isArray(t2.commit_effects) ? t2.commit_effects : []) as unknown as CommitEffect[];
    const effectSteps = await evaluateEffects(tx, d, { ...facts, row: { ...written.values, id: target.rowId }, ctx: ctx2, services: parent.services, ...(ruleEnv ? { rules: ruleEnv } : {}) }, own, chain, fired);
    const steps: PipelineStepResult[] = [
      ...p2.steps,
      ...effectSteps,
      { stage: 'commit', status: 'passed', durationMs: Date.now() - t0 },
      ...(await tailSteps(tx, ws, run, from, t2, to)),
    ];
    await d.move.applyMove(tx, {
      run,
      from,
      to,
      transition: t2,
      kind: 'transition',
      actor: actor2,
      input: p2.input,
      contextPatch: p2.values.context,
      steps,
      note: `Fired by run #${parent.run.run_no} ${parent.transition.key} (effect ${e.key})`,
      chain: { depth: chain.depth, rootRunId: chain.rootRunId },
    });
    fired.push(run.id);
  } finally {
    chain.fireDepth -= 1;
    chain.path.pop();
    chain.runs.pop();
  }
  return { rowId: target.rowId, runId: run.id, state: to.key, label: `${facts.workflowKey}.${key}`, runNo: Number(run.run_no) };
}
