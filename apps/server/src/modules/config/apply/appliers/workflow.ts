import { scanSecrets, type PackageModel, type WorkflowBundle } from '@wb/config-format';
import { WorkflowSampleCreateSchema, type InvokerInput, type StateColumnLockInput, type WorkflowAccessInput, type WorkflowSampleCreate } from '@wb/types';
import { isDeepStrictEqual } from 'node:util';
import { WorkflowExportDocSchema, maskSecretKeys, sensitiveIn, mapEffectTables, mapFnRefs, type PublishPins, type WorkflowExportDoc } from '../../../engine/engine.service';
import { PlatformError } from '../../../../common/errors';
import { sql } from 'kysely';
import { assignSampleKeys, storedSampleKey } from '../../export/export-workflows';
import type { KindApplier } from '../kind-applier';
import { asApp, same, splitKey } from './util';
import { workflowParts, type KeyedParts } from './workflow-parts';
import type { ApplyEnv } from '../kind-applier';

/**
 * The export document of a workflow bundle (the same document `exportWorkflows` writes the files from, read back): the graph of the workflow
 * and transition files. Bindings, invokers, role access, state locks and samples are left out of it: the engine's own import does not take them
 * (they are separate rows, and a binding is coupled to DDL), so `unsupported` refuses a package that changes any of them. `undefined` when the
 * files do not fit the document.
 */
export function workflowDoc(b: WorkflowBundle | undefined): WorkflowExportDoc | undefined {
  if (!b) return undefined;
  const w = b.workflow;
  const r = WorkflowExportDocSchema.safeParse({
    format: 'wb.workflow',
    formatVersion: 2,
    workflow: w.workflow,
    version: w.version,
    states: w.states.map((s) => ({ ...s, assigneeRule: null })),
    transitions: Object.keys(b.transitions).sort().map((k) => b.transitions[k]),
    emitters: w.emitters,
    timers: w.timers,
    invokers: [],
    access: [],
    stateLocks: [],
    samples: [],
  });
  return r.success ? r.data : undefined;
}

const unmet = (reason: string): PlatformError => new PlatformError('conflict', 'The workspace does not hold what this workflow change needs', { reason });

/** The warning of a table binding that was made or changed: it auto-starts runs on table events (a code and the workflow key, no value). */
const autostart = (key: string): { code: string; key: string } => ({ code: 'workflow_binding_autostart', key });

type BindingFile = WorkflowBundle['workflow']['bindings'][number];

/** The function keys a binding's start checks call. */
const checkKeys = (b: BindingFile): string[] => (b.startChecks ?? []).flatMap((c) => (c.function ? [c.function.functionId] : []));

/** A binding's start checks and effects as the service takes them: function keys to ids (the tables of their bindings stay keys), the tables of effects to ids. */
const fnIdOf = (env: ApplyEnv) => (k: string): string => {
  const id = env.st.ids.functions.get(k);
  if (id === undefined) throw new PlatformError('invalid_config', 'The package refers to an object the workspace does not have', { reason: 'unknown_reference', kind: 'function', key: k });
  return id;
};
const bindingChecks = (env: ApplyEnv, b: BindingFile): never => mapFnRefs(b.startChecks ?? [], fnIdOf(env)) as never;
const bindingEffects = (env: ApplyEnv, b: BindingFile): never => mapEffectTables(mapFnRefs(b.startEffects ?? [], fnIdOf(env)), (k) => env.st.tableId(k)) as never;

/**
 * The table binding of the workflow. A new one is attached to the workflow (`BindingsService.attachInTx`: the status column comes with it, and the
 * columns of the table file wait for it); a changed one gets only the fields that differ, and its start checks again when a function they call was
 * published by this apply (a binding is not versioned, so its pins would stay old; the re-pin asks `manage_tables`, as an update of the binding does).
 */
async function applyBinding(env: ApplyEnv, key: string, workflowId: string): Promise<void> {
  const { st, svc, tx, ctx } = env;
  const want = st.desired.workflows[key]?.workflow.bindings?.[0];
  if (want === undefined) return;
  const have = st.current.workflows[key]?.workflow.bindings?.[0];
  const tableId = st.tableId(want.table);
  if (have === undefined) {
    const col = st.desired.tables[want.table]?.table.columns.find((x) => x.key === want.statusColumn);
    const { binding, post } = await svc.bindings.attachInTx(tx, ctx, workflowId, tableId, {
      statusColumn: { key: want.statusColumn, label: col?.label ?? want.statusColumn },
      startPolicy: want.startPolicy,
      startCondition: want.startCondition ?? null,
      restartPolicy: want.restartPolicy,
      startChecks: bindingChecks(env, want),
      startEffects: bindingEffects(env, want),
    });
    st.addPost(post);
    st.warnings.push(autostart(key));
    st.ids.columns.set(`${want.table}.${want.statusColumn}`, binding.statusColumnId);
    // what the file says of the column beyond its label (the binding makes the rest)
    const upd: { hidden?: boolean; width?: number } = {};
    if (col?.hidden) upd.hidden = true;
    if (col?.width != null) upd.width = col.width;
    if (Object.keys(upd).length > 0) st.addPost((await svc.tables.updateColumnInTx(tx, ctx, binding.statusColumnId, upd)).post);
    return;
  }
  const req: { startPolicy?: BindingFile['startPolicy']; restartPolicy?: BindingFile['restartPolicy']; startCondition?: BindingFile['startCondition'] | null; startChecks?: never; startEffects?: never } = {};
  if (have.startPolicy !== want.startPolicy) req.startPolicy = want.startPolicy;
  if (have.restartPolicy !== want.restartPolicy) req.restartPolicy = want.restartPolicy;
  if (!same(have.startCondition ?? null, want.startCondition ?? null)) req.startCondition = want.startCondition ?? null;
  const repin = checkKeys(want).some((k) => st.pins.functions.has(k));
  if (repin || !same(have.startChecks ?? [], want.startChecks ?? [])) req.startChecks = bindingChecks(env, want);
  if (!same(have.startEffects ?? [], want.startEffects ?? [])) req.startEffects = bindingEffects(env, want);
  if (Object.keys(req).length === 0) return;
  // a change of when runs start, or of what they do at the start, changes what table events do by themselves (a re-pin alone does not)
  if (req.startPolicy !== undefined || req.restartPolicy !== undefined || req.startCondition !== undefined || req.startEffects !== undefined) st.warnings.push(autostart(key));
  const row = await asApp(env, async () => (await sql<{ id: string }>`select id from public.table_workflows where workspace_id = ${ctx.workspaceId}::uuid and workflow_id = ${workflowId}::uuid`.execute(tx)).rows[0]);
  if (!row) throw unmet('binding_unknown');
  st.addPost((await svc.bindings.updateInTx(tx, ctx, row.id, req)).post);
}

/** The role grants that are new or changed, and the ones the package no longer lists (removed first). Rule 7 runs per grant, as the route runs it. */
async function applyGrants(env: ApplyEnv, key: string, workflowId: string): Promise<void> {
  const { st, svc, tx, ctx } = env;
  const parts = workflowParts(st.current, st.desired, key);
  for (const role of parts.removedGrants) st.addPost((await asApp(env, () => svc.workflowAccess.deleteWorkflowGrantInTx(tx, ctx, workflowId, role))).post);
  for (const g of parts.grants) {
    const input: WorkflowAccessInput = { canStart: g.canStart, startCondition: (g.startCondition ?? null) as never, canViewRuns: g.canViewRuns, canDesign: g.canDesign, canPublish: g.canPublish };
    st.addPost((await asApp(env, () => svc.workflowAccess.putWorkflowGrantInTx(tx, ctx, workflowId, g.role, input))).post);
  }
}

/**
 * The state locks of the workflow. The service replaces the whole set, so the locks the package cannot see (a state or a column that is not in the
 * export) are carried over, and what the package says is added to them; a lock the package listed before and no longer lists is dropped.
 */
async function applyLocks(env: ApplyEnv, key: string, workflowId: string): Promise<void> {
  const { st, svc, tx, ctx } = env;
  const parts = workflowParts(st.current, st.desired, key);
  if (parts.locks.length === 0 && parts.removedLocks.length === 0) return;
  const want = st.desired.workflows[key]?.workflow.stateLocks ?? [];
  const wanted = new Set(want.map((l) => `${l.state}\u0000${st.columnId(...splitKey(l.column))}`));
  // what the package dropped (it listed the lock before, it does not now) goes; what it never listed (it could not see it) stays
  const dropped = new Set(parts.removedLocks.map((l) => `${l.state}\u0000${st.columnId(...splitKey(l.column))}`));
  const held = await asApp(env, async () =>
    (await sql<{ state_key: string; column_id: string; level: string }>`select state_key, column_id, level from public.state_column_locks where workspace_id = ${ctx.workspaceId}::uuid and workflow_id = ${workflowId}::uuid`.execute(tx)).rows,
  );
  const carried: StateColumnLockInput[] = held.filter((r) => !wanted.has(`${r.state_key}\u0000${r.column_id}`) && !dropped.has(`${r.state_key}\u0000${r.column_id}`)).map((r) => ({ stateKey: r.state_key, columnId: r.column_id, level: r.level as 'read' | 'hidden' }));
  const input: StateColumnLockInput[] = [...carried, ...want.map((l) => ({ stateKey: l.state, columnId: st.columnId(...splitKey(l.column)), level: l.level }))];
  st.addPost((await asApp(env, () => svc.workflowAccess.putStateLocksInTx(tx, ctx, workflowId, input))).post);
}

type InvokerFile = WorkflowBundle['workflow']['invokers'][number];
type SampleFile = WorkflowBundle['samples'][string];

/** The reason (a code) an invoker the apply would add or change cannot be applied as the files say it, or undefined. */
function invokerRefusal(key: string, current: PackageModel, desired: PackageModel, parts: KeyedParts<InvokerFile>): string | undefined {
  const d = desired.workflows[key]!;
  const all = d.workflow.invokers ?? [];
  if (new Set(all.map((i) => i.key)).size !== all.length) return 'workflow_invoker_duplicate';
  for (const i of [...parts.add, ...parts.change]) {
    // a credential is never stored from a file (the export masks a secret-looking key, so the file and the workspace would never agree): refused by code, no value in the error
    if (!isDeepStrictEqual(maskSecretKeys(i.config), i.config) || !isDeepStrictEqual(maskSecretKeys(i.inputMapping ?? null), i.inputMapping ?? null)) return 'workflow_invoker_secret_key';
    if (scanSecrets(new Map([[`workflows/${key}/invokers.yaml`, JSON.stringify({ config: i.config, inputMapping: i.inputMapping ?? null })]])).length > 0) return 'workflow_invoker_secret_value';
    if (i.signalTransition != null && d.transitions[i.signalTransition] === undefined) return 'workflow_invoker_transition';
    if (i.table != null && desired.tables[i.table] === undefined) return 'workflow_invoker_table';
    if (i.mode === 'signal' && (typeof i.config.correlationPath !== 'string' || i.config.correlationPath === '')) return 'workflow_invoker_signal_path';
    // an inflow made by this same apply has no sync to name yet (inflows are applied after the workflows)
    if (i.kind === 'inflow_event' && typeof i.config.syncId === 'string' && i.config.syncId !== '' && current.inflows[i.config.syncId] === undefined) return 'workflow_invoker_inflow_new';
  }
  // the update cannot clear a mapping (an absent field leaves the stored one), so a file that drops one is refused rather than left to show as a change on every apply
  for (const i of parts.change) {
    const was = current.workflows[key]?.workflow.invokers?.find((x) => x.key === i.key);
    if (was?.inputMapping !== undefined && was.inputMapping !== null && Object.keys(was.inputMapping).length > 0 && (i.inputMapping === undefined || i.inputMapping === null)) return 'workflow_invoker_mapping_clear';
  }
  return undefined;
}

/**
 * The reason a sample the apply would add or change cannot be applied, or undefined. A sample keeps the key of its file (stored with it). A change of the transition is made as a removal and an addition.
 */
function sampleRefusal(key: string, desired: PackageModel, parts: KeyedParts<SampleFile>): string | undefined {
  const d = desired.workflows[key]!;
  const all = Object.values(d.samples ?? {});
  if (new Set(all.map((s) => s.name)).size !== all.length) return 'workflow_sample_duplicate';
  for (const s of [...parts.add, ...parts.change]) {
    if (d.transitions[s.transition] === undefined) return 'workflow_sample_transition';
    // the service the apply calls takes a body as it is (the route's schema is the gate): a body it would refuse is refused here, by code, before anything is written
    if (!WorkflowSampleCreateSchema.safeParse(sampleBody(s)).success) return 'workflow_sample_invalid';
    // what the export cannot write back as the file says would show as a change on every apply (or make the export refuse): refused here, by code, with no value in the error
    if (Object.keys(s.actor.attributes ?? {}).length > 0) return 'workflow_sample_actor_attributes';
    if (s.actor.id !== undefined) return 'workflow_sample_actor_id';
    if (sensitiveIn(s.expected, { personal: true, numbers: true }).length > 0 || sensitiveIn(s.input, { personal: true, numbers: true }).length > 0 || sensitiveIn(s.name, { personal: true }).length > 0) return 'workflow_sample_sensitive';
    // a secret-looking key of the input is stored masked and exported as a placeholder: the file and the workspace would never agree
    if (!isDeepStrictEqual(maskSecretKeys(s.input), s.input)) return 'workflow_sample_secret_key';
  }
  return undefined;
}

/** The invoker as the service takes it: the sync a row-event invoker names and the tables of a fan-out as ids (the export writes keys for them). */
function invokerInput(env: ApplyEnv, i: InvokerFile): InvokerInput {
  const { st } = env;
  const config: Record<string, unknown> = { ...i.config };
  if (i.kind === 'inflow_event' && typeof config.syncId === 'string' && config.syncId !== '') {
    const sync = st.ids.inflows.get(config.syncId);
    if (sync === undefined) throw unmet('invoker_sync_unknown');
    config.syncId = sync.syncId;
  }
  if (config.fanOut !== undefined && config.fanOut !== null) {
    const side = (raw: Record<string, unknown>): Record<string, unknown> => {
      const { table, ...rest } = raw;
      return { tableId: st.tableId(String(table)), ...rest };
    };
    const { ready, ...fan } = config.fanOut as Record<string, unknown>;
    config.fanOut = { ...side(fan), ...(ready !== undefined && ready !== null ? { ready: side(ready as Record<string, unknown>) } : {}) };
  }
  return {
    kind: i.kind,
    mode: i.mode,
    config,
    ...(i.inputMapping !== undefined && i.inputMapping !== null ? { inputMapping: i.inputMapping } : {}),
    signalTransitionKey: i.signalTransition ?? null,
    tableId: i.table != null ? st.tableId(i.table) : null,
    enabled: i.enabled ?? true,
  };
}

/**
 * The invokers of the workflow, by the key the file gives (stored on the row): the ones the package no longer lists are removed (unscheduled and deleted),
 * the changed ones updated, the new ones created. A webhook invoker is made with NO secret (every delivery is refused until a person sets one) and its URL is
 * put in the pass's `webhooks` (the response; never a row, an audit entry or a log). A schedule is the invoker's `next_run_at`, written in the transaction.
 */
async function applyInvokers(env: ApplyEnv, key: string, workflowId: string): Promise<void> {
  const { st, svc, tx, ctx } = env;
  const parts = workflowParts(st.current, st.desired, key).invokers;
  if (parts.add.length + parts.change.length + parts.remove.length === 0) return;
  const rows = await asApp(env, async () => (await sql<{ id: string; key: string; kind: string }>`select id, key, kind from public.invokers where workspace_id = ${ctx.workspaceId}::uuid and workflow_id = ${workflowId}::uuid and key is not null`.execute(tx)).rows);
  const held = new Map(rows.map((r) => [r.key, r]));
  const row = (k: string): { id: string; kind: string } => {
    const r = held.get(k);
    if (!r) throw unmet('invoker_unknown');
    return r;
  };
  for (const k of parts.remove) await asApp(env, () => svc.invokers.removeInTx(tx, ctx, row(k).id));
  for (const i of parts.change) {
    const r = row(i.key);
    const dto = await asApp(env, () => svc.invokers.updateInTx(tx, ctx, r.id, invokerInput(env, i)));
    if (dto.webhookUrl && r.kind !== 'webhook') st.webhooks.push({ kind: 'invoker', key: `${key}.${i.key}`, url: dto.webhookUrl, status: 'changed', secretSet: dto.hasSecret });
  }
  for (const i of parts.add) {
    const dto = await asApp(env, () => svc.invokers.createInTx(tx, ctx, workflowId, invokerInput(env, i), i.key));
    if (dto.webhookUrl) st.webhooks.push({ kind: 'invoker', key: `${key}.${i.key}`, url: dto.webhookUrl, status: 'new', secretSet: dto.hasSecret });
  }
}

const sampleBody = (s: SampleFile): WorkflowSampleCreate => ({ name: s.name, transitionKey: s.transition, input: s.input, actor: { ...(s.actor.id !== undefined ? { id: s.actor.id } : {}), roles: s.actor.roles ?? [], attributes: s.actor.attributes ?? {} }, expected: s.expected });

/**
 * The ids of the samples by the key the export shows, read BEFORE the publish: the plan listed each sample under the graph the workspace has now (only the samples whose
 * transition is in the published graph, numbered as the export numbers them: the stored key, else the name as a key, in the order name, id), and the publish changes the graph (a transition that is removed hides its
 * samples, which a file that removes them names). Numbered over the new graph, a removal would not find its sample, or would find the wrong one when two names slug alike.
 */
async function sampleIds(env: ApplyEnv, key: string, workflowId: string): Promise<Map<string, string>> {
  const { st, tx, ctx } = env;
  const parts = workflowParts(st.current, st.desired, key).samples;
  if (parts.add.length + parts.change.length + parts.remove.length === 0) return new Map();
  // the rows the export shows, numbered as it numbers them
  const rows = await asApp(env, async () =>
    (
      await sql<{ id: string; name: string; key: string | null }>`
        select s.id, s.name, case when jsonb_typeof(s.actor->'configKey') = 'string' then s.actor->>'configKey' end as key from public.workflow_test_samples s
        join public.workflows w on w.workspace_id = s.workspace_id and w.id = s.workflow_id
        join public.transitions t on t.workspace_id = s.workspace_id and t.version_id = w.published_version_id and t.key = s.transition_key
        where s.workspace_id = ${ctx.workspaceId}::uuid and s.workflow_id = ${workflowId}::uuid order by s.name, s.id`.execute(tx)
    ).rows,
  );
  const keyOfId = assignSampleKeys(rows.map((r) => ({ id: r.id, name: r.name, key: storedSampleKey({ configKey: r.key }) })));
  return new Map(rows.map((r) => [keyOfId.get(r.id)!, r.id]));
}

/**
 * The saved test samples of the workflow, by the key the export shows (the stored key, else the name as a key: `assignSampleKeys` over the rows in the export's order): removed,
 * changed (a change of the transition is a removal and an addition: a sample keeps its transition), then added. The service helpers take no rate-limit token and
 * check no right (the plan asked for `design_workflows`); the quota (50 a workflow) and the masking of secret-looking keys are the service's.
 */
async function applySamples(env: ApplyEnv, key: string, workflowId: string, idOf: ReadonlyMap<string, string>): Promise<void> {
  const { st, svc, tx, ctx } = env;
  const parts = workflowParts(st.current, st.desired, key).samples;
  if (parts.add.length + parts.change.length + parts.remove.length === 0) return;
  const row = (k: string): string => {
    const id = idOf.get(k);
    if (id === undefined) throw unmet('sample_unknown');
    return id;
  };
  // the preflight refuses this before the publish; this is the re-check under the lock (a sample saved after the preflight, in the same transaction). A key is one sample's within a workflow: refuse an added or stamped key that a sample other than the one the export shows under it already holds
  const stamped = [...parts.add, ...parts.change].map((x) => x.key);
  if (stamped.length > 0) {
    const held = await asApp(env, async () => (await sql<{ id: string; k: string }>`select id, actor->>'configKey' as k from public.workflow_test_samples where workspace_id = ${ctx.workspaceId}::uuid and workflow_id = ${workflowId}::uuid and jsonb_typeof(actor->'configKey') = 'string' and actor->>'configKey' = any(${stamped}::text[])`.execute(tx)).rows);
    if (held.some((h) => idOf.get(h.k) !== h.id)) throw new PlatformError('conflict', 'A sample key of the package is held by another sample of the workflow', { reason: 'workflow_sample_key_taken', objects: [`workflow:${key}`] });
  }
  const was = st.current.workflows[key]?.samples ?? {};
  for (const k of parts.remove) await asApp(env, () => svc.samples.removeInTx(tx, ctx, workflowId, row(k)));
  const again: SampleFile[] = [];
  const edits: SampleFile[] = [];
  for (const s of parts.change) {
    if (was[s.key]?.transition !== s.transition) {
      await asApp(env, () => svc.samples.removeInTx(tx, ctx, workflowId, row(s.key)));
      again.push(s);
    } else edits.push(s);
  }
  // a name is unique within the workflow at every statement, so names that move between samples (a swap, a chain) go in two phases: every sample whose name changes first takes a placeholder, then every sample gets its final name. The order of the second phase does not matter: the preflight has shown the final names are unique among the visible and the hidden samples
  for (const s of edits) {
    if (s.name !== was[s.key]?.name) await asApp(env, () => svc.samples.updateInTx(tx, ctx, workflowId, row(s.key), { name: `config-apply-${row(s.key)}` }));
  }
  for (const s of edits) {
    const { name, input, actor, expected } = sampleBody(s);
    await asApp(env, () => svc.samples.updateInTx(tx, ctx, workflowId, row(s.key), { name, input, actor, expected }, s.key));
  }
  for (const s of [...again, ...parts.add]) await asApp(env, () => svc.samples.createInTx(tx, ctx, workflowId, sampleBody(s), s.key));
}

/**
 * Workflows by key, with their states, transitions, emitters and timers (they are part of the workflow, never changes of their own). A new
 * workflow is a workflow with a draft v1 made from the files; a changed one gets a new draft at the next number, made from the files; either is
 * published at once with `PublishService.publishInTx`, pinning the form and function versions this apply published (the others keep their
 * current published version). Only a changed workflow reaches this point, so an apply of unchanged workflows publishes no version.
 * Refused, by code: removing a workflow (nothing archives one), a rename (of a workflow, a state or a transition: a state key means a run's
 * place), the removal of a binding, a grant of a role the export hides (owner, admin, a role the package lacks), a duplicate grant, lock, invoker or sample,
 * and what an invoker or a sample cannot be made of (a signal invoker with no correlation path, a row-event
 * invoker of an inflow this apply makes, a dropped input mapping: codes `workflow_invoker_*`, `workflow_sample_*`). A binding whose start checks call a function this apply
 * publishes is pinned again (`manage_tables`). Added, changed and removed: the table binding (added and changed only), the role grants, the state locks (applied after the
 * draft in that order and before the publish), then, after the publish, the invokers and the samples (by key; `design_workflows`).
 */
export const workflowApplier: KindApplier = {
  kind: 'workflow',
  unsupported(c, { current, desired }) {
    if (c.op === 'remove') return 'workflow_remove';
    if (c.op === 'rename') return 'workflow_rename';
    const d = desired.workflows[c.key];
    if (!d) return undefined;
    if ((c.fields ?? []).some((f) => f.path.startsWith('renames.'))) return 'workflow_graph_rename';
    if (!workflowDoc(d)) return 'workflow_doc_invalid';
    const cur = current.workflows[c.key];
    const parts = workflowParts(current, desired, c.key);
    const bindings = d.workflow.bindings ?? [];
    if (bindings.length > 1) return 'workflow_bindings_multiple';
    if (parts.removed.binding) return 'workflow_binding_remove';
    const want = bindings[0];
    const have = cur?.workflow.bindings?.[0];
    if (want !== undefined) {
      // a workflow is bound to one table by one status column, which stays (a rebind moves runs' status around: not an apply)
      if (have !== undefined && (have.table !== want.table || have.statusColumn !== want.statusColumn)) return 'workflow_binding_rebind';
      // a new binding creates its status column, so the table file must describe exactly that column, and the table must not hold one under the key
      if (have === undefined) {
        const col = desired.tables[want.table]?.table.columns.find((x) => x.key === want.statusColumn);
        if (!col || col.type !== 'status' || col.statusWorkflow !== c.key) return 'workflow_binding_column_mismatch';
        if (current.tables[want.table]?.table.columns.some((x) => x.key === want.statusColumn)) return 'workflow_binding_column_exists';
      }
    }
    const invoker = invokerRefusal(c.key, current, desired, parts.invokers);
    if (invoker) return invoker;
    // a grant the export hides (owner, admin, a role the package does not hold) would show as a change on every apply: refused, with a duplicate (one role, or one state and column, twice)
    const grants = d.workflow.access.grants;
    if (grants.some((g) => g.role === 'owner' || g.role === 'admin' || desired.roles[g.role] === undefined)) return 'workflow_access_role';
    if (new Set(grants.map((g) => g.role)).size !== grants.length) return 'workflow_access_duplicate';
    const locks = d.workflow.stateLocks ?? [];
    if (new Set(locks.map((l) => `${l.state}\u0000${l.column}`)).size !== locks.length) return 'workflow_state_lock_duplicate';
    // a hub scope the package leaves out while the workspace holds one is not an apply's to drop: an owner or admin clears it on the transition
    if (parts.removed.hub) return 'workflow_hub_scope_remove';
    // a lock reads the columns of the bound table: the binding must come with it (the apply makes it first)
    if (parts.locks.some((l) => splitKey(l.column)[0] !== want?.table)) return 'workflow_state_lock_unbound';
    return sampleRefusal(c.key, desired, parts.samples);
  },
  async apply(change, env) {
    const { st, svc, tx, ctx } = env;
    const key = change.key;
    const doc = workflowDoc(st.desired.workflows[key]);
    if (!doc) throw new PlatformError('invalid_definition', 'The workflow does not fit the workflow format', { reason: 'workflow_doc_invalid' });
    let target: { create: true } | { workflowId: string } = { create: true };
    if (change.op === 'change') {
      const existing = await asApp(env, async () => (await sql<{ id: string }>`select id from public.workflows where workspace_id = ${ctx.workspaceId}::uuid and key = ${key} and archived_at is null`.execute(tx)).rows[0]);
      if (!existing) throw unmet('workflow_unknown');
      target = { workflowId: existing.id };
      // the files carry no assignee rules (the export leaves them out): a state keeps the rule it has in the published version, by state key
      const kept = await asApp(env, async () =>
        (
          await sql<{ key: string; assignee_rule: unknown }>`
            select s.key, s.assignee_rule from public.states s
            join public.workflows w on w.workspace_id = s.workspace_id and w.published_version_id = s.version_id
            where w.workspace_id = ${ctx.workspaceId}::uuid and w.id = ${existing.id}::uuid and s.assignee_rule is not null`.execute(tx)
        ).rows,
      );
      const rules = new Map(kept.map((r) => [r.key, r.assignee_rule]));
      // (nobody works on a run in a final or error state, which cannot hold a rule: a state that became one drops its rule)
      doc.states = doc.states.map((s) => (rules.has(s.key) && s.kind !== 'final' && s.kind !== 'error' ? { ...s, assigneeRule: rules.get(s.key) as never } : s));
    }
    const { workflowId, versionId } = await asApp(env, () => svc.workflows.draftFromDocInTx(tx, ctx, doc, target));
    // the order matters: draft, then the binding (it adds the status column), then the grants, then the locks (they name columns of the bound table)
    await applyBinding(env, key, workflowId);
    await applyGrants(env, key, workflowId);
    await applyLocks(env, key, workflowId);
    // a person needs manage access to every table the workflow reads as itself; an API key may not have any such read (authoritative: read from the draft)
    await svc.publish.assertReadAsManageInTx(tx, ctx, versionId, { key: env.key });
    const pins: PublishPins = { forms: new Map(), functions: new Map() };
    for (const [k, v] of st.pins.forms) {
      const id = st.ids.forms.get(k);
      if (id) pins.forms!.set(id, v);
    }
    for (const [k, v] of st.pins.functions) {
      const id = st.ids.functions.get(k);
      if (id) pins.functions!.set(id, v);
    }
    // the samples are found by the graph the plan listed them under (the one still published), before the publish changes it
    const ids = await sampleIds(env, key, workflowId);
    const { post } = await svc.publish.publishInTx(tx, ctx, versionId, pins, { checkLedgerPost: true });
    st.addPost(post);
    // the status column takes the published states as its options in this transaction, so what the apply records (the hash of the table file, which lists them)
    // is what the export gives after the commit; the post-commit `publish.sync_status_column` stays as a safety net and finds nothing to do
    const bound = await asApp(env, async () => (await sql<{ id: string }>`select status_column_id as id from public.table_workflows where workspace_id = ${ctx.workspaceId}::uuid and workflow_id = ${workflowId}::uuid`.execute(tx)).rows[0]);
    if (bound) await svc.bindings.syncOptionsInTx(tx, ctx, bound.id, workflowId);
    // after the publish: an invoker's input mapping is typed against the published version (the one this apply just made), a sample names a transition of it
    await applyInvokers(env, key, workflowId);
    await applySamples(env, key, workflowId, ids);
  },
};
