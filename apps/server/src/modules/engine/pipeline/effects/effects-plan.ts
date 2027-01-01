import type { CellValue, CommitEffect, EffectiveAccess, RowTarget, TableMeta } from '@wb/types';
import { FOR_EACH_MAX, isUuid } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../../common/errors';
import type { Actor } from '../../../../common/request-context';
import type { DB } from '../../../../db/schema.generated';
import type { RowWriter } from '../../../rows/row-writer';
import { uniqueModeOf } from '../../../tables/ddl/column-types';
import type { TableCatalog } from '../../../tables/table-catalog';
import type { GraphRepo } from '../../graph.repo';
import { buildRoot, type EngineRoot } from '../../roots';
import { renderMapping } from '../../templates';
import { txNow } from '../../tx-now';
import type { RuleEnvLoader } from '../../rule-support';
import type { RunMove, RunRow, StateRow, TransitionRow } from '../run-move';
import { identityOf, MAX_FIRE_DEPTH } from './effects-validate';
import { renderFiredInput, renderValue } from './render-value';
import { isPgError } from '../../../../db/pg-errors';
import { toRowDTO } from '../../../rows/row-mapper';
import { selectRowById } from '../../row-sql';
import { tableRef } from '../../../tables/ddl/physical';

// Task 12b (H5, H10): the read-only resolution of what one transition's in-commit effects touch. The commit stage plans
// (no condition evaluated, no value rendered except a lookup value that names its row), takes every lock through ONE
// `RowWriter.lockRows` call, plans again under the locks (a different target set is `RowChanged`), and only then evaluates
// conditions and values (`commit-effects.ts`).

export interface EffectDeps {
  rows: RowWriter;
  move: RunMove;
  catalog: TableCatalog;
  graphs: GraphRepo;
  /** Resolves the rules a fired transition calls (Track R Task 55). */
  ruleEnv?: RuleEnvLoader;
}

export interface TargetRef {
  tableId: string;
  rowId: string;
}

/** What one transition's effects render against, besides `effects` (which grows as they run). */
export interface TemplateFacts {
  ws: string;
  run: RunRow;
  workflowKey: string;
  transition: { key: string; name: string };
  fromKey: string;
  toKey: string;
  /** The table of the run's own row (source of `linkColumn` targets); null for a standalone run. */
  table: TableMeta | null;
  rowId: string | null;
  /** Every column of the row (the engine's view, not the caller's). */
  row: Record<string, CellValue> | null;
  input: Record<string, unknown>;
  calls: Record<string, unknown>;
  /** The outputs of the transition's transforms by transform key (`transforms.<key>.<field>`); absent for a fired transition (it has none). */
  transforms?: Record<string, unknown>;
  actor: Actor;
  /** The `now` root: the transaction's instant (see `txNow`); a fired child inherits its parent's. */
  now: string;
}

export interface EffectPlan {
  /** Existing rows the effects touch (not the own row), unique, in no particular order (`lockRows` sorts). */
  rows: TargetRef[];
  /** Runs fired by the effects, sorted. */
  runIds: string[];
  /** A stable string of the two sets: two plans with the same signature lock the same things. */
  signature: string;
}

/** The workflow's service identity for a run (Q7: full data access in its own workspace, audited as `workflow`). */
export const workflowActor = (workflowId: string, userId: string | null): Actor => ({ kind: 'workflow', userId, workflowId, roles: [], attributes: {} });

/** The document conditions and templates render against: `{row, run, input, actor, calls, transition, from, to, effects}`. */
export function scopeRoot(f: TemplateFacts, effects: Record<string, unknown>): EngineRoot {
  const r = f.run;
  return buildRoot({
    row: f.row,
    run: {
      id: r.id,
      runNo: Number(r.run_no),
      workflowKey: f.workflowKey,
      state: f.fromKey,
      status: r.status as 'running',
      context: (r.context ?? {}) as Record<string, unknown>,
      depth: r.depth,
      correlationKey: r.correlation_key,
      startedBy: r.started_by,
      startedByRoles: r.started_by_roles,
      parentRunId: r.parent_run_id,
    },
    input: f.input,
    now: f.now,
    actor: { id: f.actor.userId, kind: f.actor.kind, roles: f.actor.roles, attributes: f.actor.attributes },
    calls: f.calls,
    transition: f.transition,
    from: { key: f.fromKey, name: f.fromKey },
    to: { key: f.toKey, name: f.toKey },
    effects,
    ...(f.transforms !== undefined ? { transforms: f.transforms } : {}),
  });
}

/** The engine's full view of a row: every column visible (`toRowDTO` reads only `access.columns`). */
export function fullView(meta: TableMeta, rec: Record<string, unknown>): ReturnType<typeof toRowDTO> {
  const columns: Record<string, 'edit'> = {};
  for (const k of meta.columnsByKey.keys()) columns[k] = 'edit';
  return toRowDTO(meta, rec, { columns } as unknown as EffectiveAccess);
}

/** The row's engine view, or null when it is gone. Plain read (the caller holds the lock when it matters). */
export async function readRow(tx: Transaction<DB>, meta: TableMeta, rowId: string): Promise<ReturnType<typeof toRowDTO> | null> {
  const rec = (await selectRowById(meta, rowId).execute(tx)).rows[0];
  return rec ? fullView(meta, rec) : null;
}

export async function tableOf(tx: Transaction<DB>, d: EffectDeps, ws: string, tableId: string): Promise<TableMeta | null> {
  try {
    return await d.catalog.load(tx, tableId, { workspaceId: ws });
  } catch (err) {
    if (err instanceof PlatformError && err.code === 'not_found') return null;
    throw err;
  }
}

const linkId = (v: unknown): string | null => {
  if (typeof v === 'string') return isUuid(v) ? v.toLowerCase() : null;
  if (v !== null && typeof v === 'object' && 'id' in v && typeof (v as { id: unknown }).id === 'string') return linkId((v as { id: string }).id);
  return null;
};

/**
 * The row id an effect's `target` names, from the current data: `linkColumn` (the run's own row's link cell), `effect` (the id
 * an earlier `create_row` effect left in `results`), `lookup` (the row of `e.table` whose unique column equals the rendered
 * value; a value the column's type cannot hold finds nothing). Null when nothing resolves (an empty link, no such row, a lookup
 * that finds nothing); a row that no longer exists or is archived counts as none, so a write never turns an update into an insert.
 */
export async function resolveTarget(
  tx: Transaction<DB>,
  d: EffectDeps,
  e: CommitEffect,
  f: TemplateFacts,
  root: EngineRoot,
  results: ReadonlyMap<string, { id?: unknown }>,
): Promise<{ rowId: string; meta: TableMeta; version: number } | null> {
  const meta = await tableOf(tx, d, f.ws, e.table);
  if (!meta || !e.target) return null;
  const tg: RowTarget = e.target;
  let id: string | null = null;
  if ('linkColumn' in tg) id = f.row ? linkId(f.row[tg.linkColumn]) : null;
  else if ('effect' in tg) {
    // an earlier create_row's row id; a for_each's result (`{count, ids, skipped}`) names no single row
    const prior = results.get(tg.effect)?.id;
    id = typeof prior === 'string' ? prior : null;
  }
  else if ('id' in tg) {
    // the id of a row of THIS effect's table (current workspace, live): any other id (another table's, another workspace's,
    // malformed, empty) is no row, never a cross-table write. A malformed id is a data exception (class 22) = no row.
    const value = renderMapping(tg.id, root);
    if (typeof value !== 'string' || value === '') return null;
    const { rel, guard } = tableRef(meta);
    await sql`savepoint effect_lookup`.execute(tx);
    try {
      id = (await sql<{ id: string }>`select id from ${rel} where ${guard} and id = ${value}::uuid and archived_at is null limit 1`.execute(tx)).rows[0]?.id ?? null;
      await sql`release savepoint effect_lookup`.execute(tx);
    } catch (err) {
      if (!isPgError(err) || !(err.code ?? '').startsWith('22')) throw err;
      await sql`rollback to savepoint effect_lookup`.execute(tx);
      await sql`release savepoint effect_lookup`.execute(tx);
      return null;
    }
  } else if ('lookup' in tg) {
    const col = meta.columnsByKey.get(tg.lookup.column);
    const value = renderMapping(tg.lookup.value, root);
    if (!col || value === null || value === undefined || value === '') return null;
    const c = sql.id(col.physicalName);
    const { rel, guard } = tableRef(meta);
    const text = typeof value === 'object' ? JSON.stringify(value) : value;
    const cond = uniqueModeOf(col.type) === 'ci_trim' ? sql`lower(btrim(${c})) = lower(btrim(${String(text)}::text))` : sql`${c} = ${text}`;
    // a value that does not fit the column's type (a word for a number column, ...) is a lookup that finds nothing, not a 500:
    // the query runs in a savepoint and a data exception (SQLSTATE class 22) is that answer
    await sql`savepoint effect_lookup`.execute(tx);
    try {
      id = (await sql<{ id: string }>`select id from ${rel} where ${guard} and ${cond} and archived_at is null order by id limit 1`.execute(tx)).rows[0]?.id ?? null;
      await sql`release savepoint effect_lookup`.execute(tx);
    } catch (err) {
      if (!isPgError(err) || !(err.code ?? '').startsWith('22')) throw err;
      await sql`rollback to savepoint effect_lookup`.execute(tx);
      await sql`release savepoint effect_lookup`.execute(tx);
      return null;
    }
  }
  if (id === null) return null;
  // (the version is read here, under the caller's lock when it matters, so a write can assert it: a row that vanishes or is archived
  // in between is not_found, never an insert)
  const found = (await selectRowById<{ version: string | number }>(meta, id, { columns: sql`version`, live: true }).execute(tx)).rows[0];
  return found ? { rowId: id, meta, version: Number(found.version) } : null;
}

/** Ids of the RUNNING runs on `(table, row)` whose pinned version defines `transitionKey`, by id. */
export async function firedRunIds(tx: Transaction<DB>, ws: string, tableId: string, rowId: string, transitionKey: string): Promise<string[]> {
  const r = await sql<{ id: string }>`
    select r.id from public.workflow_runs r
    join public.transitions t on t.workspace_id = r.workspace_id and t.version_id = r.version_id and t.key = ${transitionKey}
    where r.workspace_id = ${ws}::uuid and r.table_id = ${tableId}::uuid and r.row_id = ${rowId}::uuid and r.status = 'running'
    order by r.id`.execute(tx);
  return r.rows.map((x) => x.id);
}

/** The facts for the effects of a transition that an effect fires on `run` (whose row is `rowId` of `meta`). */
export async function firedFacts(
  tx: Transaction<DB>,
  ws: string,
  meta: TableMeta,
  rowId: string,
  run: RunRow,
  transition: TransitionRow,
  parentActor: Actor,
  input: Record<string, unknown> = {},
): Promise<{ facts: TemplateFacts; from: StateRow | null; to: StateRow } | null> {
  const states = await tx.selectFrom('states').selectAll().where('workspace_id', '=', ws).where('id', 'in', [run.current_state_id ?? transition.to_state_id, transition.to_state_id]).execute();
  const from = states.find((s) => s.id === run.current_state_id) ?? null;
  const to = states.find((s) => s.id === transition.to_state_id);
  if (!to) return null;
  const wf = await tx.selectFrom('workflows').select('key').where('workspace_id', '=', ws).where('id', '=', run.workflow_id).executeTakeFirst();
  const row = await readRow(tx, meta, rowId);
  return {
    from,
    to,
    facts: {
      ws,
      run,
      workflowKey: wf?.key ?? '',
      transition: { key: transition.key, name: transition.name },
      fromKey: from?.key ?? '',
      toKey: to.key,
      table: meta,
      rowId,
      row: row ? row.values : null,
      input,
      calls: {},
      now: await txNow(tx),
      actor: workflowActor(run.workflow_id, parentActor.userId),
    },
  };
}

interface Acc {
  rows: Map<string, TargetRef>;
  runs: Set<string>;
  steps: number;
  /** Items planned across every `for_each` of the plan (a separate ceiling from `steps`). */
  itemSteps: number;
  /** `<table>/<row>` -> version of the rows the items of a `for_each` target (part of the signature: a changed row is `RowChanged`). */
  itemVersions: Map<string, number>;
}

/** A plan never walks more than this many effects (a hostile or republished-into-a-loop graph cannot make it long). */
const PLAN_STEP_LIMIT = 64;

/**
 * Resolves, read-only, every row and run the effects of a transition touch (own effects and, recursively, those of the
 * transitions they fire). No condition is evaluated and no value rendered, except a `lookup.value`, which is what names the
 * row. Targets that resolve to nothing are simply absent (the execution reports them if their effect runs). An `effect`
 * target names a row created in this very transaction: nothing to lock for it, but what a step fired on it touches is planned from the
 * values the create renders (`planFiredOnCreated`). A failed target of an effect whose condition is
 * false therefore never fails the plan.
 */
export async function planTargets(tx: Transaction<DB>, d: EffectDeps, facts: TemplateFacts, effects: CommitEffect[]): Promise<EffectPlan> {
  const acc: Acc = { rows: new Map(), runs: new Set(), steps: 0, itemSteps: 0, itemVersions: new Map() };
  await planNode(tx, d, facts, effects, 0, [identityOf(facts.run.workflow_id, facts.transition.key)], acc);
  const rows = [...acc.rows.values()];
  const runIds = [...acc.runs].sort();
  const signature = JSON.stringify([[...acc.rows.keys()].sort(), runIds, [...acc.itemVersions].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
  return { rows, runIds, signature };
}

/**
 * The list a `for_each` runs over: the value at the dotted path `over` of the template root (`transforms.<key>.<path>`). A
 * missing value or `null` is an empty list; anything else must be a list of plain objects, at most `max` of them
 * (`for_each_source`, `for_each_too_many`).
 */
export function forEachItems(root: unknown, over: string, max: number = FOR_EACH_MAX): unknown[] {
  let cur: unknown = root;
  for (const seg of over.trim().split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, seg)) return [];
    cur = (cur as Record<string, unknown>)[seg];
  }
  if (cur === undefined || cur === null) return [];
  if (!Array.isArray(cur)) throw new PlatformError('for_each_source', `"${over}" is not a list`, { over });
  const bad = cur.findIndex((x) => x === null || typeof x !== 'object' || Array.isArray(x));
  if (bad >= 0) throw new PlatformError('for_each_source', `Item ${bad} of "${over}" is not an object`, { over, index: bad });
  if (cur.length > max) throw new PlatformError('for_each_too_many', `"${over}" has ${cur.length} items; at most ${max} are allowed`, { over, count: cur.length, max });
  return cur;
}

async function planNode(tx: Transaction<DB>, d: EffectDeps, f: TemplateFacts, effects: CommitEffect[], fireDepth: number, path: string[], acc: Acc): Promise<void> {
  const root = scopeRoot(f, {});
  for (const [at, e] of effects.entries()) {
    if (++acc.steps > PLAN_STEP_LIMIT) return;
    if (e.kind === 'create_row' || e.kind === 'ledger_post') continue; // neither locks an existing row; a ledger_post takes the ledger's own lock last
    if (e.kind === 'for_each') {
      await planForEach(tx, d, f, e, root, fireDepth, path, acc);
      continue;
    }
    const target = await resolveTarget(tx, d, e, f, root, new Map());
    if (!target) {
      // a step fired on a row an earlier effect of this list creates: that row does not exist yet, but what the step will touch can be planned from the values it is created with
      if (e.kind === 'fire_transition' && e.target && 'effect' in e.target) await planFiredOnCreated(tx, d, f, e, effects.slice(0, at), root, fireDepth, path, acc);
      continue;
    }
    acc.rows.set(`${e.table}/${target.rowId}`, { tableId: e.table, rowId: target.rowId });
    await planFired(tx, d, f, e, target, root, fireDepth, path, acc);
  }
}

/**
 * A `for_each`: ONE plan step; each item's target (a `fire_transition` inner effect only: a `create_row` locks nothing) is rendered
 * with `item` (or `as`) and `itemIndex` and resolved like a single effect's, and goes in the plan with its version. Items have their
 * own ceiling (`FOR_EACH_MAX`), and the steps of what an item fires are counted afresh per item (each subtree is held to
 * `PLAN_STEP_LIMIT`, so the total cannot blow up as items x 64 against one shared counter). As for any effect, no condition is
 * evaluated: with a condition, an unreadable list is left to the execution (which checks the condition first) instead of failing the plan.
 */
async function planForEach(tx: Transaction<DB>, d: EffectDeps, f: TemplateFacts, e: CommitEffect, root: EngineRoot, fireDepth: number, path: string[], acc: Acc): Promise<void> {
  const inner = e.effect;
  if (!inner || typeof e.over !== 'string') return;
  let list: unknown[];
  try {
    list = forEachItems(root, e.over, e.max ?? FOR_EACH_MAX);
  } catch (err) {
    if (e.condition !== undefined && err instanceof PlatformError) return;
    throw err;
  }
  if (inner.kind !== 'fire_transition') return; // a create_row locks nothing (the list was still read: a bad one fails here, before any lock)
  const outerSteps = acc.steps;
  const name = e.as ?? 'item';
  for (let i = 0; i < list.length; i++) {
    // the whole transition covers at most FOR_EACH_MAX items across all its for_each effects: a refusal, never a silent stop
    if (++acc.itemSteps > FOR_EACH_MAX) throw new PlatformError('for_each_too_many', `A transition may cover at most ${FOR_EACH_MAX} items across its for_each effects`, { over: e.over, count: acc.itemSteps, max: FOR_EACH_MAX });
    const itemRoot = { ...root, [name]: list[i], itemIndex: i } as EngineRoot;
    const target = await resolveTarget(tx, d, inner, f, itemRoot, new Map());
    if (!target) continue;
    const key = `${inner.table}/${target.rowId}`;
    acc.rows.set(key, { tableId: inner.table, rowId: target.rowId });
    acc.itemVersions.set(key, target.version);
    acc.steps = 0;
    await planFired(tx, d, f, inner, target, itemRoot, fireDepth, path, acc);
  }
  acc.steps = outerSteps;
}

/** The runs a `fire_transition` effect fires on its target row, and (recursively) what their transitions touch. */
async function planFired(
  tx: Transaction<DB>,
  d: EffectDeps,
  f: TemplateFacts,
  e: CommitEffect,
  target: { rowId: string; meta: TableMeta },
  root: EngineRoot,
  fireDepth: number,
  path: string[],
  acc: Acc,
): Promise<void> {
  if (e.kind !== 'fire_transition' || typeof e.transitionKey !== 'string') return;
  const runIds = await firedRunIds(tx, f.ws, e.table, target.rowId, e.transitionKey);
  for (const id of runIds) acc.runs.add(id);
  if (runIds.length !== 1 || fireDepth + 1 > MAX_FIRE_DEPTH) return; // the execution reports both
  const run = await tx.selectFrom('workflow_runs').selectAll().where('workspace_id', '=', f.ws).where('id', '=', runIds[0]).executeTakeFirst();
  if (!run) return;
  const t2 = await tx.selectFrom('transitions').selectAll().where('workspace_id', '=', f.ws).where('version_id', '=', run.version_id).where('key', '=', e.transitionKey).executeTakeFirst();
  const id = identityOf(run.workflow_id, e.transitionKey);
  if (!t2 || path.includes(id)) return;
  // the input it is fired with, rendered when it can be (a value that cannot be rendered yet fails at execution, not in the plan)
  let firedInput: Record<string, unknown> = {};
  try {
    firedInput = renderFiredInput(e, root);
  } catch {
    firedInput = {};
  }
  const child = await firedFacts(tx, f.ws, target.meta, target.rowId, run, t2, f.actor, firedInput);
  if (!child) return;
  await planNode(tx, d, child.facts, (Array.isArray(t2.commit_effects) ? t2.commit_effects : []) as unknown as CommitEffect[], fireDepth + 1, [...path, id], acc);
}

/**
 * A `fire_transition` whose target is `{ effect: k }`, an earlier `create_row` of the same list: the row is made in this transaction, so
 * there is nothing to lock for IT, but the step fired on it touches other rows (its own `linkColumn` targets, read from the new row), and those
 * were locked only when the effects ran, after the insert: out of order with a commit that locks the same rows first (a deadlock on the unique
 * entry the insert takes). The plan therefore reads what the step would touch from a virtual row: the values the create renders (templates over
 * what the plan knows; a value that cannot be rendered yet is left out, so the target that needs it stays lazy as before), against the step of
 * the published workflow of the row's table that starts on creation. Nothing is guessed: no such step, or more than one, plans nothing. No
 * condition is evaluated, so a row the effect would skip can be locked for nothing, which is harmless.
 */
async function planFiredOnCreated(
  tx: Transaction<DB>,
  d: EffectDeps,
  f: TemplateFacts,
  e: CommitEffect,
  earlier: CommitEffect[],
  root: EngineRoot,
  fireDepth: number,
  path: string[],
  acc: Acc,
): Promise<void> {
  if (typeof e.transitionKey !== 'string' || !e.target || !('effect' in e.target) || fireDepth + 1 > MAX_FIRE_DEPTH) return;
  const created = earlier.find((x) => x.kind === 'create_row' && x.key === (e.target as { effect: string }).effect && x.table === e.table);
  if (!created) return;
  const meta = await tableOf(tx, d, f.ws, created.table);
  if (!meta) return;
  // the step to fire: the one of the on_create workflow (published) of the table
  const bound = await sql<{ workflow_id: string; version_id: string }>`
    select w.id as workflow_id, w.published_version_id as version_id
    from public.table_workflows tw
    join public.workflows w on w.workspace_id = tw.workspace_id and w.id = tw.workflow_id
    where tw.workspace_id = ${f.ws}::uuid and tw.table_id = ${created.table}::uuid and tw.start_policy = 'on_create'
      and w.archived_at is null and w.published_version_id is not null
    order by w.id`.execute(tx);
  const steps: { workflowId: string; versionId: string; t: TransitionRow }[] = [];
  for (const b of bound.rows) {
    const t2 = await tx.selectFrom('transitions').selectAll().where('workspace_id', '=', f.ws).where('version_id', '=', b.version_id).where('key', '=', e.transitionKey).executeTakeFirst();
    if (t2) steps.push({ workflowId: b.workflow_id, versionId: b.version_id, t: t2 });
  }
  if (steps.length !== 1) return;
  const { workflowId, t: t2 } = steps[0]!;
  const id = identityOf(workflowId, e.transitionKey);
  if (path.includes(id)) return;
  const values: Record<string, CellValue> = {};
  for (const [name, v] of Object.entries(created.values ?? {})) {
    try {
      values[name] = renderValue(created, name, v, root) as CellValue;
    } catch {
      // not renderable before the effects run: whatever depends on it is locked when it is written, as before
    }
  }
  let firedInput: Record<string, unknown> = {};
  try {
    firedInput = renderFiredInput(e, root);
  } catch {
    firedInput = {};
  }
  const facts: TemplateFacts = {
    ...f,
    run: { ...f.run, workflow_id: workflowId, context: {} } as RunRow,
    workflowKey: '',
    transition: { key: t2.key, name: t2.name },
    fromKey: '',
    toKey: '',
    table: meta,
    rowId: null,
    row: values,
    input: firedInput,
    calls: {},
  };
  delete facts.transforms;
  await planNode(tx, d, facts, (Array.isArray(t2.commit_effects) ? t2.commit_effects : []) as unknown as CommitEffect[], fireDepth + 1, [...path, id], acc);
}

/** The `TargetRef`s to lock: the own row (when bound) and every planned target. */
export function lockSet(own: TargetRef | null, plan: EffectPlan): TargetRef[] {
  return own ? [own, ...plan.rows] : plan.rows;
}

/**
 * Locks the runs (own and fired) in id order; returns nothing (the caller re-reads what it needs). Ordered, `for no key update`: a function check or
 * transform runs on its OWN connection and audits into `function_results`, whose foreign key to `workflow_runs` takes `for key share` on the run row;
 * `for update` would make that insert wait for this very transaction (a self-deadlock until the lock timeout). The key columns (`workspace_id`, `id`)
 * are never updated, and `for no key update` still excludes every other writer of the run (it conflicts with itself).
 */
export async function lockRuns(tx: Transaction<DB>, ws: string, ownRunId: string, plan: EffectPlan): Promise<void> {
  const ids = [...new Set([ownRunId, ...plan.runIds])].sort();
  await tx.selectFrom('workflow_runs').select('id').where('workspace_id', '=', ws).where('id', 'in', ids).orderBy('id').forNoKeyUpdate().execute();
}
