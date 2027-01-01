import { draftStub, FILE_KEY_RE, type SampleFile, type TransitionFile, type WorkflowBundle, type WorkflowFile } from '@wb/config-format';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import { maskDeep, sensitiveIn, type GraphRepo, type GraphRows } from '../../engine/engine.service';
import { formIdsOf, mapEffectTables, mapFnRefs, maskEffects, refIdsOf, rowsToDoc, type WorkflowExportDoc, type WorkflowExtras } from '../../engine/engine.service';
import { bindingTableGone, bindingTableKey, byText, fit, keepFilters, refusal, unmask, type Live, type Omitted } from './export-common';
import { slugKey } from './export-views';
import { SYSTEM_COLUMN_KEYS } from '@wb/types';
import type { IdKeys } from './id-keys';

type Json = Record<string, unknown>;

export interface WorkflowsExport {
  workflows: Record<string, WorkflowBundle>;
  archived: Set<string>;
  /** workflows with no published version: left out (an empty body would apply as a workflow that does nothing) */
  omitted: Omitted[];
}

/** The stored key of a sample: kept in the `configKey` field of its actor object (there is no key column); undefined for a sample made outside config. */
export const storedSampleKey = (actor: unknown): string | undefined => {
  const k = typeof actor === 'object' && actor !== null ? (actor as { configKey?: unknown }).configKey : undefined;
  return typeof k === 'string' && FILE_KEY_RE.test(k) ? k : undefined;
};

/**
 * The key of each sample of a workflow (rows in the export's order: name, id): the stored key when it has one and it is not taken, else the name as a key,
 * numbered when taken. Stored keys claim theirs first, so a sample made outside config never takes the key a stored one holds. Used by the export and by the apply.
 */
export function assignSampleKeys(rows: readonly { id: string; name: string; key: string | undefined }[]): Map<string, string> {
  const taken = new Set<string>();
  const out = new Map<string, string>();
  for (const r of rows) if (r.key !== undefined && !taken.has(r.key)) { taken.add(r.key); out.set(r.id, r.key); }
  for (const r of rows) if (!out.has(r.id)) out.set(r.id, unique(slugKey(r.name), taken));
  return out;
}

const ACTIONS = ['design', 'publish', 'start', 'view_runs'] as const;

/** A key that is unique among `taken`: `abc`, then `abc-2`. */
export function unique(key: string, taken: Set<string>): string {
  let k = key;
  for (let n = 2; taken.has(k); n++) k = `${key}-${n}`.slice(-64);
  taken.add(k);
  return k;
}

/** A table id that is no live table (archived, deleted). The empty id is no table either: `ledger_post` has none. */
type Gone = (id: string) => boolean;

/** The function refs in `v` lose the table bindings that name a table that is gone: the function could not read it any more. */
function pruneBindings<T>(v: T, gone: Gone): T {
  if (Array.isArray(v)) return v.map((x) => pruneBindings(x, gone)) as unknown as T;
  if (v === null || typeof v !== 'object') return v;
  const out = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, pruneBindings(x, gone)])) as Record<string, unknown>;
  if (typeof out.functionId === 'string' && Array.isArray(out.bindings)) {
    out.bindings = (out.bindings as { table?: unknown; tables?: unknown }[])
      .filter((b) => !(typeof b.table === 'string' && gone(b.table)))
      .map((b) => (Array.isArray(b.tables) ? { ...b, tables: b.tables.filter((id) => !(typeof id === 'string' && gone(id))) } : b));
  }
  return out as T;
}
/** Effects on a table that is gone are left out (the same rule as a binding or a form on an archived table: it is absent, not dangling); so is a `for_each` whose inner effect is on one. */
export const pruneEffects = (effects: unknown, gone: Gone): unknown =>
  Array.isArray(effects)
    ? effects.filter((e: { table?: unknown; effect?: unknown }) => !(typeof e?.table === 'string' && gone(e.table)) && (e?.effect == null || (pruneEffects([e.effect], gone) as unknown[]).length > 0))
    : effects;

/** The graph without references to tables that are gone, so no effect names `table: ''`. */
function withoutGoneTables(rows: GraphRows, gone: Gone, goneBinding: Gone): GraphRows {
  return {
    ...rows,
    version: { ...rows.version, start_checks: pruneBindings(rows.version.start_checks, goneBinding), start_effects: pruneEffects(pruneBindings(rows.version.start_effects, goneBinding), gone) as never },
    transitions: rows.transitions.map((t) => ({
      ...t,
      checks: pruneBindings(t.checks, goneBinding),
      transforms: pruneBindings(t.transforms, goneBinding),
      commit_effects: pruneEffects(pruneBindings(t.commit_effects, goneBinding), gone) as never,
    })),
    emitters: rows.emitters.map((e) => ({ ...e, transform: pruneBindings(e.transform, goneBinding) })),
  };
}


const SYSTEM_KEYS: readonly string[] = SYSTEM_COLUMN_KEYS;

/** What a sample expects is data of the test: an id or personal value in it cannot be dropped, so the export refuses (samples must be fictional). */
function refuseSample(expected: unknown, workflow: string, name: string): void {
  const paths = sensitiveIn(expected, { personal: true, numbers: true }).map((p) => `expected${p.length > 0 ? `.${p.join('.')}` : ''}`);
  if (paths.length > 0) throw refusal('an id or personal value in a sample (use fictional data)', `workflow ${workflow} sample ${slugKey(name)}`, paths);
}

/**
 * A schedule invoker's fan-out by key: `tableId` becomes `table`, in the fan-out and in its data-ready gate; filters on a person or link column
 * (or holding an id, email address or phone number) are dropped. `undefined` when a table is gone: the invoker has nothing to run over.
 */
function fanOutByKey(config: Json, live: Live): Json | undefined {
  const columnInfo = new Map<string, { type: string; never: boolean }>();
  for (const c of live.columns.values()) columnInfo.set(`${c.table}\u0000${c.key}`, { type: c.type, never: c.never });
  const side = (raw: Json): Json | undefined => {
    const { tableId, filters, ...rest } = raw as { tableId?: unknown; filters?: unknown[] } & Json;
    const table = typeof tableId === 'string' ? live.tables.get(tableId) : undefined;
    if (table === undefined) return undefined;
    const kept = keepFilters(filters as never, (col) => columnInfo.get(`${table}\u0000${col}`), (col) => SYSTEM_KEYS.includes(col));
    return { table, ...(filters !== undefined ? { filters: kept } : {}), ...rest };
  };
  const { ready, ...fan } = config.fanOut as Json;
  const main = side(fan);
  if (main === undefined) return undefined;
  let gate: Json | undefined;
  if (ready !== undefined && ready !== null) {
    gate = side(ready as Json);
    if (gate === undefined) return undefined;
  }
  return { ...config, fanOut: { ...main, ...(gate !== undefined ? { ready: gate } : {}) } };
}

/**
 * Every workflow as a `WorkflowBundle` (`wb.workflow` v2): the published version's graph through `rowsToDoc` (so the Task 5 masking and the
 * refusal of ids and personal data in samples apply), plus bindings, invokers, role access, state locks and samples, all by key.
 * - A workflow without a published version is left out and listed in `omitted` (an empty graph would apply as a workflow that does nothing), or with
 *   `drafts` written as a `status: draft-only` stub that an apply never touches.
 * - Invokers, locks and samples that name something the exported graph does not have (an archived table, a deleted sync, a state or
 *   transition the published version lacks) are left out. Roles that are not roles of the workspace are left out of grants and role lists.
 * - A webhook secret hash is never read.
 */
export async function exportWorkflows(
  tx: Transaction<DB>,
  ws: string,
  ik: IdKeys,
  live: Live,
  graph: GraphRepo,
  syncKeys: ReadonlyMap<string, string>,
  drafts = false,
): Promise<WorkflowsExport> {
  const out: WorkflowsExport = { workflows: {}, archived: new Set(), omitted: [] };
  const wfs = (
    await sql<{ id: string; key: string; name: string; description: string | null; correlation_path: string | null; archived_at: unknown; published_version_id: string | null }>`
      select id, key, name, description, correlation_path, archived_at, published_version_id from public.workflows where workspace_id = ${ws}::uuid order by key`.execute(tx)
  ).rows;
  const bindings = (
    await sql<{ workflow_id: string; table_id: string; status_column_id: string; start_policy: string; start_condition: unknown; start_checks: unknown; start_effects: unknown; restart_policy: string }>`
      select workflow_id, table_id, status_column_id, start_policy, start_condition, start_checks, start_effects, restart_policy
        from public.table_workflows where workspace_id = ${ws}::uuid order by table_id`.execute(tx)
  ).rows;
  const invokers = (
    await sql<{ workflow_id: string; key: string | null; kind: string; mode: string; config: Json; input_mapping: Json | null; signal_transition_key: string | null; table_id: string | null; enabled: boolean }>`
      select workflow_id, key, kind, mode, config, input_mapping, signal_transition_key, table_id, enabled
        from public.invokers where workspace_id = ${ws}::uuid order by coalesce(key, ''), kind, id`.execute(tx)
  ).rows;
  const access = (
    await sql<{ workflow_id: string; role_key: string; can_start: boolean; start_condition: unknown; can_view_runs: boolean; can_design: boolean; can_publish: boolean }>`
      select workflow_id, role_key, can_start, start_condition, can_view_runs, can_design, can_publish from public.workflow_access where workspace_id = ${ws}::uuid order by role_key`.execute(tx)
  ).rows;
  const locks = (
    await sql<{ workflow_id: string; state_key: string; column_id: string; level: string }>`
      select workflow_id, state_key, column_id, level from public.state_column_locks where workspace_id = ${ws}::uuid order by state_key`.execute(tx)
  ).rows;
  const samples = (
    await sql<{ workflow_id: string; id: string; name: string; transition_key: string; input: Json; actor: { id?: unknown; roles?: unknown; configKey?: unknown }; expected: Json }>`
      select workflow_id, id, name, transition_key, input, actor, expected from public.workflow_test_samples where workspace_id = ${ws}::uuid order by name, id`.execute(tx)
  ).rows;

  const roles = (xs: readonly string[]): string[] => xs.filter((r) => ik.hasRole(r));
  const functionKey = (id: string): string => ik.maybeFunction(id) ?? '';
  const tableKey = (id: string): string => live.tables.get(id) ?? '';
  const gone: Gone = (id) => id !== '' && !live.tables.has(id);
  // the tables of function bindings are keys (an older import may have left ids); effects name tables by id
  const bindingKey = bindingTableKey(live);
  const goneBinding: Gone = bindingTableGone(live);

  for (const w of wfs) {
    if (w.archived_at !== null) out.archived.add(w.key);
    if (w.published_version_id === null) {
      if (!drafts) out.omitted.push({ kind: 'workflow', key: w.key, reason: 'unpublished' });
      else out.workflows[w.key] = draftStub.workflow({ key: w.key, name: w.name, description: w.description, correlationPath: w.correlation_path });
      continue;
    }
    const graphRows = withoutGoneTables(await graph.rows(tx, ws, w.published_version_id), gone, goneBinding);
    const states = new Set(graphRows.states.map((s) => s.key));
    const transitions = new Set(graphRows.transitions.map((t) => t.key));

    // invokers: by key, none that points at something absent
    const invokerDocs: NonNullable<WorkflowExtras['invokers']> = [];
    const pending: { stored: string | null; doc: Omit<(typeof invokerDocs)[number], 'key'>; content: string }[] = [];
    const takenKeys = new Set<string>();
    const mine = invokers.filter((x) => x.workflow_id === w.id);
    for (const i of mine) if (i.key !== null) takenKeys.add(i.key); // a stored key is reserved: a legacy invoker never takes it
    for (const i of mine) {
      if (i.signal_transition_key !== null && !transitions.has(i.signal_transition_key)) continue;
      const table = i.table_id === null ? null : (live.tables.get(i.table_id) ?? undefined);
      if (table === undefined) continue; // an archived table
      // `copyHidden` is the server's mark (set on save from the saver's rights): a package never carries it, the apply sets it again
      const { copyHidden: _mark, ...ownConfig } = i.config as Record<string, Json>;
      void _mark;
      let config: Json | undefined = ownConfig;
      if (i.kind === 'inflow_event' && typeof config.syncId === 'string' && config.syncId !== '') {
        const sync = syncKeys.get(config.syncId);
        if (sync === undefined) continue; // a sync that is not in the package
        config = { ...config, syncId: sync };
      }
      if (config.fanOut !== undefined && config.fanOut !== null) {
        config = fanOutByKey(config, live);
        if (config === undefined) continue; // fans out over (or waits for) a table that is gone
      }
      const doc = { kind: i.kind as never, mode: i.mode as never, config, inputMapping: i.input_mapping, signalTransitionKey: i.signal_transition_key, tableKey: table, enabled: i.enabled };
      pending.push({ stored: i.key, doc, content: JSON.stringify([i.kind, i.mode, config, i.input_mapping, i.signal_transition_key, table, i.enabled]) });
    }
    // stored keys first; the legacy ones by kind and content, never by id
    for (const x of pending.filter((p) => p.stored !== null).sort((a, b) => byText(a.stored!, b.stored!))) invokerDocs.push({ key: x.stored!, ...x.doc });
    for (const x of pending.filter((p) => p.stored === null).sort((a, b) => byText(a.doc.kind, b.doc.kind) || byText(a.content, b.content))) invokerDocs.push({ key: unique(slugKey(x.doc.kind), takenKeys), ...x.doc });

    const accessDocs: NonNullable<WorkflowExtras['access']> = access
      .filter((a) => a.workflow_id === w.id && a.role_key !== 'owner' && a.role_key !== 'admin' && ik.hasRole(a.role_key))
      .map((a) => ({
        role: a.role_key,
        actions: ACTIONS.filter((x) => (x === 'design' ? a.can_design : x === 'publish' ? a.can_publish : x === 'start' ? a.can_start : a.can_view_runs)),
        ...(a.start_condition !== null ? { startCondition: a.start_condition as never } : {}),
      }));

    const lockDocs: NonNullable<WorkflowExtras['stateLocks']> = locks
      .filter((l) => l.workflow_id === w.id && states.has(l.state_key) && live.columns.has(l.column_id))
      .map((l) => ({ state: l.state_key, column: `${live.columns.get(l.column_id)!.table}.${live.columns.get(l.column_id)!.key}`, level: l.level as 'read' | 'hidden' }));

    const sampleKeyOf = new Map<string, string>();
    const sampleDocs: NonNullable<WorkflowExtras['samples']> = [];
    const shown = samples.filter((x) => x.workflow_id === w.id && transitions.has(x.transition_key));
    const keyOfId = assignSampleKeys(shown.map((x) => ({ id: x.id, name: x.name, key: storedSampleKey(x.actor) })));
    for (const s of shown) {
      refuseSample(s.expected, w.key, s.name);
      sampleKeyOf.set(s.name, keyOfId.get(s.id)!);
      // the actor of a sample is roles and attributes; a user id is an id of this workspace and cannot be written
      if (typeof s.actor.id === 'string') throw refusal('a user id as the actor of a sample (leave the actor id out)', `workflow ${w.key} sample ${sampleKeyOf.get(s.name)!}`, ['actor.id']);
      sampleDocs.push({
        name: s.name,
        transitionKey: s.transition_key,
        input: s.input,
        actor: { ...(typeof s.actor.id === 'string' ? { id: s.actor.id } : {}), roles: roles(Array.isArray(s.actor.roles) ? (s.actor.roles as string[]) : []) },
        rowSnapshot: null,
        expected: s.expected as never,
      });
    }

    const extras: WorkflowExtras = { invokers: invokerDocs, binding: null, access: accessDocs, stateLocks: lockDocs, samples: sampleDocs };
    let doc: WorkflowExportDoc;
    try {
      doc = rowsToDoc({
        workflow: { key: w.key, name: w.name, description: w.description, correlation_path: w.correlation_path },
        rows: graphRows,
        formKeys: new Map(formIdsOf(graphRows).map((id) => [id, ik.form(id)])),
        functionKeys: new Map(refIdsOf(graphRows).functions.flatMap((id) => (ik.maybeFunction(id) !== undefined ? [[id, ik.maybeFunction(id)!] as const] : []))),
        tableKeys: new Map(refIdsOf(graphRows).tables.flatMap((id) => (live.tables.has(id) ? [[id, live.tables.get(id)!] as const] : []))),
        extras,
      });
    } catch (e) {
      // the Task 5 refusal names paths only; say which workflow
      if (e instanceof PlatformError && e.code === 'validation_failed') throw new PlatformError('validation_failed', `${e.message} (workflow ${w.key})`, e.details);
      throw e;
    }

    // a graph that carries an id, an email address or a phone number cannot be written (dropping a condition or an effect value changes what it does)
    for (const [part, value] of Object.entries({ version: doc.version, states: doc.states, transitions: doc.transitions, emitters: doc.emitters, timers: doc.timers })) {
      const paths = sensitiveIn(value, { personal: true }).map((p) => `${part}.${p.join('.')}`);
      if (paths.length > 0) throw refusal('an id or personal value that cannot be left out without changing what it does', `workflow ${w.key}`, paths);
    }

    const bindingFiles: WorkflowFile['bindings'] = [];
    for (const b of bindings.filter((x) => x.workflow_id === w.id)) {
      const table = live.tables.get(b.table_id);
      const column = live.columns.get(b.status_column_id);
      if (table === undefined || column === undefined) continue;
      const checks = maskDeep(mapFnRefs(pruneBindings(b.start_checks, goneBinding), functionKey, bindingKey), false) as never as NonNullable<WorkflowFile['bindings'][number]['startChecks']>;
      const effects = maskEffects(mapEffectTables(mapFnRefs(pruneEffects(pruneBindings(b.start_effects, goneBinding), gone), functionKey, bindingKey), tableKey)) as never as NonNullable<WorkflowFile['bindings'][number]['startEffects']>;
      bindingFiles.push({
        table,
        statusColumn: column.key,
        startPolicy: b.start_policy as never,
        ...(b.start_condition !== null ? { startCondition: b.start_condition as never } : {}),
        restartPolicy: b.restart_policy as never,
        ...(Array.isArray(checks) && checks.length > 0 ? { startChecks: checks } : {}),
        ...(Array.isArray(effects) && effects.length > 0 ? { startEffects: effects } : {}),
      });
    }
    bindingFiles.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : 0));
    {
      const paths = sensitiveIn(bindingFiles, { personal: true }).map((p) => `bindings.${p.join('.')}`);
      if (paths.length > 0) throw refusal('an id or personal value that cannot be left out without changing what it does', `workflow ${w.key}`, paths);
    }

    // a masked value (`•••`) is never written: it becomes a `${NAME}` reference named after where it sat
    const workflow = fit<WorkflowFile>(
      'workflow',
      unmask({
        format: 'wb.workflow',
        formatVersion: 2,
        workflow: doc.workflow,
        version: doc.version,
        // the format keeps no `assigneeRule` on a state (see the report)
        states: doc.states.map(({ assigneeRule: _a, ...s }) => s),
        emitters: doc.emitters,
        timers: doc.timers.map((t) => ({ ...t, roles: roles(t.roles) })),
        bindings: bindingFiles,
        invokers: (doc.invokers ?? []).map((i) => ({
          key: i.key,
          kind: i.kind,
          mode: i.mode,
          config: i.config,
          ...(i.inputMapping !== null ? { inputMapping: i.inputMapping } : {}),
          ...(i.signalTransitionKey !== null ? { signalTransition: i.signalTransitionKey } : {}),
          ...(i.tableKey !== null ? { table: i.tableKey } : {}),
          enabled: i.enabled,
        })),
        access: {
          grants: (doc.access ?? []).map((a) => ({
            role: a.role,
            canStart: a.actions.includes('start'),
            startCondition: a.startCondition ?? null,
            canViewRuns: a.actions.includes('view_runs'),
            canDesign: a.actions.includes('design'),
            canPublish: a.actions.includes('publish'),
          })),
        },
        stateLocks: doc.stateLocks ?? [],
      }, `workflow_${w.key}`),
      `workflow ${w.key}`,
    );
    const transitionFiles: Record<string, TransitionFile> = {};
    for (const t of doc.transitions) {
      const { hubScope, bulkCapable, optional, ...rest } = t;
      transitionFiles[t.key] = fit<TransitionFile>(
        'transition',
        unmask({ ...rest, ...(hubScope != null ? { hubScope } : {}), ...(bulkCapable ? { bulkCapable } : {}), ...(optional ? { optional } : {}), allowedRoles: roles(t.allowedRoles), escalationRoles: roles(t.escalationRoles) }, `${w.key}_${t.key}`),
        `workflow ${w.key} transition ${t.key}`,
      );
    }
    const sampleFiles: Record<string, SampleFile> = {};
    for (const s of doc.samples ?? []) {
      const key = sampleKeyOf.get(s.name)!;
      sampleFiles[key] = fit<SampleFile>('sample', unmask({ key, name: s.name, transition: s.transitionKey, input: s.input, actor: { ...s.actor, attributes: {} }, expected: s.expected }, `${w.key}_${key}`), `workflow ${w.key} sample`);
    }
    out.workflows[w.key] = { workflow, transitions: transitionFiles, samples: sampleFiles };
  }
  return out;
}
