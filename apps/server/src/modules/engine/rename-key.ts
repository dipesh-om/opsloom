import type { RenameKeyResult } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { notFound, PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { journalHasTarget, recordRename } from '../config/rename-journal';
import { rewriteRunVariable } from './run-variable-rewrite';

/**
 * Renaming a state or transition key in a draft (SP3-00 R2). A PATCH of `key` rewrites nothing: id links survive, but the places
 * that name a key as text would dangle. This rewrites the ones the platform can find structurally:
 *  - in the draft itself (always): other transitions' `fourEyes.notActorOf`, state timers' `transition_key`, the fallback a failure policy
 *    fires (`onPrecheckFailure.fireTransition` of transitions, `onFailure.fireTransition` of emitters);
 *  - per workflow, shared with the published versions (`invokers.signal_transition_key`, test samples, state column locks): only
 *    when no other version has the old key or the new key, otherwise they still serve that version (or would start acting on it) and
 *    are left, and counted under `kept`.
 * Not found by structure and so not touched: key text inside expressions, and `fire_transition` effects of OTHER workflows that
 * name this one's transition (they name the published key until it is published). A `dryRun` counts and writes nothing.
 */

/** Whether any other version of the workflow has `key`; workflow-wide rows are moved only when neither the old nor the new key does. */
async function inOtherVersion(tx: Transaction<DB>, ws: string, workflowId: string, versionId: string, table: 'states' | 'transitions', key: string): Promise<boolean> {
  const r = await sql`
    select 1 from ${sql.table(table)} t join public.workflow_versions wv on wv.workspace_id = t.workspace_id and wv.id = t.version_id
    where t.workspace_id = ${ws}::uuid and wv.workflow_id = ${workflowId}::uuid and wv.id <> ${versionId}::uuid and t.key = ${key} limit 1`.execute(tx);
  return r.rows.length > 0;
}

async function taken(tx: Transaction<DB>, ws: string, versionId: string, table: 'states' | 'transitions', key: string): Promise<void> {
  const r = await sql`select 1 from ${sql.table(table)} where workspace_id = ${ws}::uuid and version_id = ${versionId}::uuid and key = ${key}`.execute(tx);
  if (r.rows.length > 0) throw new PlatformError('duplicate_key', `A ${table === 'states' ? 'state' : 'transition'} with this key already exists in this version`, { key });
}

/**
 * Journals a state or transition rename (`<workflow>.<old>` to `<workflow>.<new>`) when it matters to a package: another version of the
 * workflow still has the old key (a published one, so a pull from an older package must see the rename), or the old key is itself the
 * target of an earlier entry (a chain). A key that never left the draft has nothing to replay and is not recorded.
 */
async function journalRename(tx: Transaction<DB>, ws: string, workflowId: string, versionId: string, kind: 'state' | 'transition', from: string, to: string, otherVersion: boolean): Promise<void> {
  const wf = await workflowKey(tx, ws, workflowId);
  if (!otherVersion && !(await journalHasTarget(tx, ws, kind, `${wf}.${from}`))) return;
  // pending on the draft: the exporter sees it once the draft is published
  await recordRename(tx, ws, { kind, from: `${wf}.${from}`, to: `${wf}.${to}` }, { draftVersionId: versionId });
}

async function workflowKey(tx: Transaction<DB>, ws: string, workflowId: string): Promise<string> {
  const r = (await sql<{ key: string }>`select key from public.workflows where workspace_id = ${ws}::uuid and id = ${workflowId}::uuid`.execute(tx)).rows[0];
  if (!r) throw notFound();
  return r.key;
}

const n = (r: { rows: unknown[] }): number => (r.rows[0] as { n: number }).n;

export async function renameState(
  tx: Transaction<DB>,
  ws: string,
  v: { id: string; workflowId: string },
  state: { id: string; key: string },
  key: string,
  dryRun: boolean,
): Promise<RenameKeyResult> {
  if (key === state.key) throw new PlatformError('invalid_values', 'The new key is the current key', { errors: { key } });
  await taken(tx, ws, v.id, 'states', key);
  const locks = n(await sql`select count(*)::int as n from public.state_column_locks where workspace_id = ${ws}::uuid and workflow_id = ${v.workflowId}::uuid and state_key = ${state.key}`.execute(tx));
  const hasOld = await inOtherVersion(tx, ws, v.workflowId, v.id, 'states', state.key);
  const shared = hasOld || (await inOtherVersion(tx, ws, v.workflowId, v.id, 'states', key));
  if (!dryRun) {
    await journalRename(tx, ws, v.workflowId, v.id, 'state', state.key, key, hasOld);
    if (!shared && locks > 0) await sql`update public.state_column_locks set state_key = ${key} where workspace_id = ${ws}::uuid and workflow_id = ${v.workflowId}::uuid and state_key = ${state.key}`.execute(tx);
    await sql`update public.states set key = ${key} where workspace_id = ${ws}::uuid and id = ${state.id}::uuid`.execute(tx);
  }
  return { id: state.id, key, previousKey: state.key, dryRun, rewritten: { stateColumnLocks: shared ? 0 : locks }, kept: { stateColumnLocks: shared ? locks : 0 } };
}

export async function renameTransition(
  tx: Transaction<DB>,
  ws: string,
  v: { id: string; workflowId: string },
  transition: { id: string; key: string },
  key: string,
  dryRun: boolean,
): Promise<RenameKeyResult> {
  if (key === transition.key) throw new PlatformError('invalid_values', 'The new key is the current key', { errors: { key } });
  await taken(tx, ws, v.id, 'transitions', key);
  const old = transition.key;
  const fourEyes = n(await sql`select count(*)::int as n from public.transitions where workspace_id = ${ws}::uuid and version_id = ${v.id}::uuid and four_eyes ->> 'notActorOf' = ${old}`.execute(tx));
  const timers = n(await sql`select count(*)::int as n from public.state_timers where workspace_id = ${ws}::uuid and version_id = ${v.id}::uuid and transition_key = ${old}`.execute(tx));
  const fallbacks = n(await sql`select count(*)::int as n from public.transitions where workspace_id = ${ws}::uuid and version_id = ${v.id}::uuid and on_precheck_failure ->> 'fireTransition' = ${old}`.execute(tx));
  const emitterFallbacks = n(await sql`select count(*)::int as n from public.emitters where workspace_id = ${ws}::uuid and version_id = ${v.id}::uuid and on_failure ->> 'fireTransition' = ${old}`.execute(tx));
  const invokers = n(await sql`select count(*)::int as n from public.invokers where workspace_id = ${ws}::uuid and workflow_id = ${v.workflowId}::uuid and signal_transition_key = ${old}`.execute(tx));
  const samples = n(await sql`select count(*)::int as n from public.workflow_test_samples where workspace_id = ${ws}::uuid and workflow_id = ${v.workflowId}::uuid and transition_key = ${old}`.execute(tx));
  const hasOld = await inOtherVersion(tx, ws, v.workflowId, v.id, 'transitions', old);
  const shared = hasOld || (await inOtherVersion(tx, ws, v.workflowId, v.id, 'transitions', key));
  if (!dryRun) {
    await journalRename(tx, ws, v.workflowId, v.id, 'transition', old, key, hasOld);
    if (fourEyes > 0) await sql`update public.transitions set four_eyes = jsonb_set(four_eyes, '{notActorOf}', to_jsonb(${key}::text)) where workspace_id = ${ws}::uuid and version_id = ${v.id}::uuid and four_eyes ->> 'notActorOf' = ${old}`.execute(tx);
    if (timers > 0) await sql`update public.state_timers set transition_key = ${key} where workspace_id = ${ws}::uuid and version_id = ${v.id}::uuid and transition_key = ${old}`.execute(tx);
    if (fallbacks > 0) await sql`update public.transitions set on_precheck_failure = jsonb_set(on_precheck_failure, '{fireTransition}', to_jsonb(${key}::text)) where workspace_id = ${ws}::uuid and version_id = ${v.id}::uuid and on_precheck_failure ->> 'fireTransition' = ${old}`.execute(tx);
    if (emitterFallbacks > 0) await sql`update public.emitters set on_failure = jsonb_set(on_failure, '{fireTransition}', to_jsonb(${key}::text)) where workspace_id = ${ws}::uuid and version_id = ${v.id}::uuid and on_failure ->> 'fireTransition' = ${old}`.execute(tx);
    if (!shared && invokers > 0) await sql`update public.invokers set signal_transition_key = ${key} where workspace_id = ${ws}::uuid and workflow_id = ${v.workflowId}::uuid and signal_transition_key = ${old}`.execute(tx);
    if (!shared && samples > 0) await sql`update public.workflow_test_samples set transition_key = ${key} where workspace_id = ${ws}::uuid and workflow_id = ${v.workflowId}::uuid and transition_key = ${old}`.execute(tx);
    await sql`update public.transitions set key = ${key} where workspace_id = ${ws}::uuid and id = ${transition.id}::uuid`.execute(tx);
  }
  return {
    id: transition.id,
    key,
    previousKey: old,
    dryRun,
    rewritten: { fourEyes, stateTimers: timers, onPrecheckFailure: fallbacks, emitterFallbacks, invokers: shared ? 0 : invokers, testSamples: shared ? 0 : samples },
    kept: { invokers: shared ? invokers : 0, testSamples: shared ? samples : 0 },
  };
}

/**
 * A column of a table changed its key (SP3-00 R9): the `column` assignee rules of the states, in workflows bound to that table, that
 * name the old key follow it. Only DRAFT versions are rewritten; a published or archived version is locked and keeps the old key
 * (counted under `kept`, and its rule then fails the next validate). Meant to be called by the column-rename path in the same
 * transaction; `dryRun` counts and writes nothing.
 */
export async function renameColumnInAssigneeRules(
  tx: Transaction<DB>,
  ws: string,
  tableId: string,
  from: string,
  to: string,
  dryRun = false,
): Promise<{ rewritten: number; kept: number }> {
  const hits = (
    await sql<{ id: string; draft: boolean }>`
      select s.id, v.status = 'draft' as draft
      from public.states s
      join public.workflow_versions v on v.workspace_id = s.workspace_id and v.id = s.version_id
      join public.table_workflows tw on tw.workspace_id = v.workspace_id and tw.workflow_id = v.workflow_id and tw.table_id = ${tableId}::uuid
      where s.workspace_id = ${ws}::uuid and s.assignee_rule ->> 'kind' = 'column' and s.assignee_rule ->> 'columnKey' = ${from}`.execute(tx)
  ).rows;
  const drafts = hits.filter((h) => h.draft).map((h) => h.id);
  if (!dryRun && drafts.length > 0) {
    await sql`update public.states set assignee_rule = jsonb_set(assignee_rule, '{columnKey}', to_jsonb(${to}::text))
      where workspace_id = ${ws}::uuid and id = any(${sql.val(drafts)}::uuid[])`.execute(tx);
  }
  return { rewritten: drafts.length, kept: hits.length - drafts.length };
}

/** `run` and `context` are the path prefixes a `{run: path}` target strips, so a variable of that name would be ambiguous. */
const RUN_VARIABLE_KEY = /^(?!(?:run|context)$)[A-Za-z_][A-Za-z0-9_]*$/;

/** Function bindings of kind `run` hand the function the whole run object; its code may read the variable by name, which is not visible here. */
function countRunBindings(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((n, v) => n + countRunBindings(v), 0);
  if (value === null || typeof value !== 'object') return 0;
  let n = 0;
  for (const [k, v] of Object.entries(value)) {
    if (k === 'bindings' && Array.isArray(v)) n += v.filter((b) => b !== null && typeof b === 'object' && (b as { kind?: unknown }).kind === 'run').length;
    else n += countRunBindings(v);
  }
  return n;
}

/** Fields of a form definition (any depth) whose key is `key`: with no mapping, a submitted field of that name is written to the run context under it. */
function countFormFields(def: unknown, key: string): number {
  if (Array.isArray(def)) return def.reduce<number>((n, d) => n + countFormFields(d, key), 0);
  if (def === null || typeof def !== 'object') return 0;
  const o = def as Record<string, unknown>;
  return (o.key === key && typeof o.type === 'string' ? 1 : 0) + Object.values(o).reduce<number>((n, d) => n + countFormFields(d, key), 0);
}

const declares = (schema: unknown, key: string): boolean => {
  const props = (schema as { properties?: object } | null)?.properties;
  return props !== null && typeof props === 'object' && Object.prototype.hasOwnProperty.call(props, key);
};
/** A jsonb parameter; a null column stays SQL NULL rather than becoming the JSON value null. */
const jb = (v: unknown) => (v === null || v === undefined ? sql`null::jsonb` : sql`${JSON.stringify(v)}::jsonb`);

/**
 * Renaming a run variable of a draft version (SP3-00 R2c): the key in `run_variables_schema` (and `required`) and the
 * references to `run.context.<key>` in the draft's own JSON, found structurally by `rewriteRunVariable`: transitions (checks, commit
 * effects, condition, mappings, pre-calls, transforms), emitters (condition, config, payload mapping, write-back) and the version's
 * start checks and start effects. Published versions, runs already started, test samples and other workflows are not touched, and
 * neither are computed or concatenated paths. The caller holds the version row FOR UPDATE. A `dryRun` counts and writes nothing.
 */
export async function renameRunVariable(tx: Transaction<DB>, ws: string, versionId: string, name: string, key: string, dryRun: boolean): Promise<RenameKeyResult> {
  const v = (await sql<{ s: unknown; sc: unknown; se: unknown; ins: unknown; sf: string | null }>`select run_variables_schema s, start_checks sc, start_effects se, input_schema ins, start_form_id sf from public.workflow_versions where workspace_id = ${ws}::uuid and id = ${versionId}::uuid`.execute(tx)).rows[0];
  const schema = v?.s as { properties?: Record<string, unknown>; required?: string[] } | null;
  if (!v || !schema?.properties || !Object.prototype.hasOwnProperty.call(schema.properties, name)) throw notFound();
  if (key === name) throw new PlatformError('invalid_values', 'The new key is the current key', { errors: { key } });
  if (!RUN_VARIABLE_KEY.test(key)) throw new PlatformError('invalid_values', 'A run variable key is letters, digits and underscores, not starting with a digit, and not run or context', { errors: { key } });
  if (Object.prototype.hasOwnProperty.call(schema.properties, key)) throw new PlatformError('duplicate_key', 'A run variable with this key already exists in this version', { key });

  const nextSchema = {
    ...schema,
    properties: Object.fromEntries(Object.entries(schema.properties).map(([k, def]) => [k === name ? key : k, def])),
    ...(schema.required ? { required: schema.required.map((k) => (k === name ? key : k)) } : {}),
  };
  const rewritten: Record<string, number> = { schema: 1, transitions: 0, emitters: 0, startChecks: 0, startEffects: 0 };
  // references that cannot be followed: reported, never silently dropped
  const kept: Record<string, number> = { inputFields: declares(v.ins, name) ? 1 : 0, functionBindings: countRunBindings(v.sc), defaultPayloadEmitters: 0, forms: 0 };
  const formIds = new Set<string>(v.sf ? [v.sf] : []);
  const writes: (() => Promise<unknown>)[] = [];

  const sc = rewriteRunVariable(v.sc, name, key);
  const se = rewriteRunVariable(v.se, name, key);
  rewritten.startChecks = sc.count > 0 ? 1 : 0;
  rewritten.startEffects = se.count > 0 ? 1 : 0;
  writes.push(() => sql`update public.workflow_versions set run_variables_schema = ${jb(nextSchema)},
    start_checks = ${jb(sc.value)}, start_effects = ${jb(se.value)} where workspace_id = ${ws}::uuid and id = ${versionId}::uuid`.execute(tx));

  const tcols = ['checks', 'commit_effects', 'condition', 'mappings', 'pre_calls', 'transforms'] as const;
  const trows = (await sql<Record<string, unknown> & { id: string }>`select id, checks, commit_effects, condition, mappings, pre_calls, transforms, input_schema, form_id from public.transitions where workspace_id = ${ws}::uuid and version_id = ${versionId}::uuid`.execute(tx)).rows;
  for (const row of trows) {
    const mapped = row.mappings !== null && typeof row.mappings === 'object' && Object.prototype.hasOwnProperty.call(row.mappings, name);
    if (declares(row.input_schema, name) && !mapped) kept.inputFields!++;
    kept.functionBindings! += countRunBindings(row.checks) + countRunBindings(row.transforms) + countRunBindings(row.pre_calls) + countRunBindings(row.commit_effects);
    if (typeof row.form_id === 'string') formIds.add(row.form_id);
    const out = tcols.map((c) => rewriteRunVariable(row[c], name, key));
    if (!out.some((o) => o.count > 0)) continue;
    rewritten.transitions!++;
    writes.push(() => sql`update public.transitions set checks = ${jb(out[0]!.value)}, commit_effects = ${jb(out[1]!.value)}, condition = ${jb(out[2]!.value)},
      mappings = ${jb(out[3]!.value)}, pre_calls = ${jb(out[4]!.value)}, transforms = ${jb(out[5]!.value)} where workspace_id = ${ws}::uuid and id = ${row.id}::uuid`.execute(tx));
  }

  const ecols = ['condition', 'config', 'payload_mapping', 'write_back', 'transform'] as const;
  const erows = (await sql<Record<string, unknown> & { id: string }>`select id, condition, config, payload_mapping, write_back, transform from public.emitters where workspace_id = ${ws}::uuid and version_id = ${versionId}::uuid`.execute(tx)).rows;
  for (const row of erows) {
    const out = ecols.map((c) => rewriteRunVariable(row[c], name, key));
    // with no payload mapping the payload is the whole run context, so `{{payload.<name>}}` in the config reads the variable too
    const sendsContext = row.payload_mapping === null || (typeof row.payload_mapping === 'object' && Object.keys(row.payload_mapping).length === 0);
    if (sendsContext) {
      kept.defaultPayloadEmitters!++;
      const viaPayload = rewriteRunVariable(out[1]!.value, name, key, ['payload']);
      out[1] = { value: viaPayload.value, count: out[1]!.count + viaPayload.count };
    }
    kept.functionBindings! += countRunBindings(row.transform) + countRunBindings(row.config);
    if (!out.some((o) => o.count > 0)) continue;
    rewritten.emitters!++;
    writes.push(() => sql`update public.emitters set condition = ${jb(out[0]!.value)}, config = ${jb(out[1]!.value)}, payload_mapping = ${jb(out[2]!.value)},
      write_back = ${jb(out[3]!.value)}, transform = ${jb(out[4]!.value)} where workspace_id = ${ws}::uuid and id = ${row.id}::uuid`.execute(tx));
  }

  // forms the draft uses are shared with other workflows and versions, so they are never rewritten: the fields that would fill the
  // variable by name and the prefills that read it are counted
  if (formIds.size > 0) {
    const forms = (await sql<{ definition: unknown }>`select distinct on (form_id) definition from public.form_versions
      where workspace_id = ${ws}::uuid and form_id in (${sql.join([...formIds].map((f) => sql`${f}::uuid`))}) order by form_id, version desc`.execute(tx)).rows;
    for (const f of forms) {
      kept.inputFields! += countFormFields(f.definition, name);
      if (rewriteRunVariable(f.definition, name, key).count > 0) kept.forms!++;
    }
  }

  if (!dryRun) for (const w of writes) await w();
  return { id: versionId, key, previousKey: name, dryRun, rewritten, kept: Object.fromEntries(Object.entries(kept).filter(([, n]) => n > 0)) };
}
