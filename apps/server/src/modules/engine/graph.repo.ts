import { Inject, Injectable } from '@nestjs/common';
import { placeUnplaced } from './place-unplaced';
import type {
  CommitEffect,
  EmitterDTO,
  EmitterInput,
  FunctionRef,
  NamedCheck,
  SelectOption,
  StateDTO,
  StateInput,
  AssigneeRule,
  StateTimer,
  StateTimerInput,
  TableWorkflowDTO,
  Transform,
  TransitionDTO,
  TransitionInput,
  TypeSchema,
  WorkflowDTO,
  WorkflowGraphDTO,
  WorkflowSummaryDTO,
  WorkflowVersionDTO,
} from '@wb/types';
import { sql, type Selectable, type Transaction } from 'kysely';
import { notFound } from '../../common/errors';
import { ENV, type Env } from '../../config/env';
import type { DB, Emitters, States, StateTimers, Transitions, WorkflowVersions } from '../../db/schema.generated';

/** `GraphRepo.load` result: the graph of one version with its workflow and binding (the `GET /v1/workflow-versions/:id` body). */
export type GraphSnapshot = WorkflowGraphDTO;

type StateRow = Selectable<States>;
type TransitionRow = Selectable<Transitions>;
type EmitterRow = Selectable<Emitters>;
type TimerRow = Selectable<StateTimers>;
type VersionRow = Selectable<WorkflowVersions>;

const iso = (v: Date | string | null): string | null => (v == null ? null : new Date(v).toISOString());
const json = (v: unknown): string => JSON.stringify(v);
const jsonOrNull = (v: unknown): string | null => (v == null ? null : JSON.stringify(v));

/** The schema columns of a version store `{}` for "none declared"; the DTOs say `null`. */
const schemaOrNull = (v: unknown): TypeSchema | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0 ? (v as TypeSchema) : null;

// ---------------------------------------------------------------------------------------------- row → DTO

export function toVersionDTO(r: VersionRow): WorkflowVersionDTO {
  return {
    id: r.id,
    workflowId: r.workflow_id,
    version: r.version,
    status: r.status as WorkflowVersionDTO['status'],
    inputSchema: schemaOrNull(r.input_schema),
    runVariablesSchema: schemaOrNull(r.run_variables_schema),
    startFormId: r.start_form_id,
    startFormVersionId: r.start_form_version_id,
    publishedAt: iso(r.published_at),
    publishedBy: r.published_by,
    startChecks: (r.start_checks ?? []) as unknown as NamedCheck[],
    startEffects: (r.start_effects ?? []) as unknown as CommitEffect[],
  };
}

/** `signalUrl` is the callback URL of a waiting state (`GraphRepo.signalUrls`), null for a state nothing can signal. */
/** The states of a version as DTOs; states stored without a position are placed (see placeUnplaced) rather than all drawn at 0,0. */
export function toStateDTOs(rows: readonly StateRow[], signalUrls: ReadonlyMap<string, string> = new Map()): StateDTO[] {
  const at = placeUnplaced(rows.map((r) => ({ position: r.position as StateDTO['position'] | null })));
  return rows.map((r, i) => ({ ...toStateDTO(r, signalUrls.get(r.id) ?? null), position: at[i]! }));
}

export function toStateDTO(r: StateRow, signalUrl: string | null = null): StateDTO {
  return {
    id: r.id,
    versionId: r.version_id,
    key: r.key,
    name: r.name,
    kind: r.kind as StateDTO['kind'],
    position: (r.position as StateDTO['position'] | null) ?? { x: 0, y: 0 },
    waitsForSignal: r.waits_for_signal,
    color: r.color ?? '',
    assigneeRule: (r.assignee_rule as AssigneeRule | null) ?? null,
    signalUrl,
  };
}

export function toTransitionDTO(r: TransitionRow, keyOf: (stateId: string | null) => string): TransitionDTO {
  const mappings = r.mappings;
  return {
    id: r.id,
    versionId: r.version_id,
    key: r.key,
    name: r.name,
    fromStateKey: keyOf(r.from_state_id),
    toStateKey: keyOf(r.to_state_id),
    formId: r.form_id,
    formVersionId: r.form_version_id,
    inputSchema: (r.input_schema as TypeSchema | null) ?? null,
    isAutomatic: r.is_automatic,
    priority: r.priority,
    checks: (r.checks ?? []) as unknown as TransitionDTO['checks'],
    preCalls: (r.pre_calls ?? []) as unknown as TransitionDTO['preCalls'],
    transforms: (r.transforms ?? []) as unknown as TransitionDTO['transforms'],
    // the skeleton's column default is '[]'; the DTO is a record
    mappings: (mappings !== null && typeof mappings === 'object' && !Array.isArray(mappings) ? mappings : {}) as TransitionDTO['mappings'],
    onPrecheckFailure: (r.on_precheck_failure as TransitionDTO['onPrecheckFailure']) ?? null,
    readAs: r.read_as as TransitionDTO['readAs'],
    commitEffects: (r.commit_effects ?? []) as unknown as TransitionDTO['commitEffects'],
    systemOnly: r.system_only,
    bulkCapable: r.bulk_capable,
    optional: r.optional,
    allowedRoles: r.allowed_roles,
    condition: (r.condition as TransitionDTO['condition']) ?? null,
    hubScope: (r.hub_scope as TransitionDTO['hubScope']) ?? null,
    requireAssignee: r.require_assignee,
    fourEyes: (r.four_eyes as TransitionDTO['fourEyes']) ?? null,
    escalateAfterHours: r.escalate_after_hours,
    escalationRoles: r.escalation_roles,
  };
}

export function toEmitterDTO(r: EmitterRow, stateKeys: Map<string, string>, transitionKeys: Map<string, string>): EmitterDTO {
  const stateKey = r.state_id ? stateKeys.get(r.state_id) : undefined;
  const transitionKey = r.transition_id ? transitionKeys.get(r.transition_id) : undefined;
  return {
    id: r.id,
    versionId: r.version_id,
    emitOn: r.emit_on as EmitterDTO['emitOn'],
    target: r.target as EmitterDTO['target'],
    config: r.config as EmitterDTO['config'],
    condition: (r.condition as EmitterDTO['condition']) ?? null,
    payloadMapping: (r.payload_mapping as EmitterDTO['payloadMapping'] | null) ?? {},
    retry: (r.retry as EmitterDTO['retry']) ?? null,
    onFailure: (r.on_failure as EmitterDTO['onFailure']) ?? null,
    writeBack: (r.write_back as EmitterDTO['writeBack']) ?? null,
    transform: (r.transform as EmitterDTO['transform']) ?? null,
    enabled: r.enabled,
    position: r.position,
    ...(stateKey !== undefined ? { stateKey } : {}),
    ...(transitionKey !== undefined ? { transitionKey } : {}),
  };
}

export function toTimerDTO(r: TimerRow): StateTimer {
  return {
    id: r.id,
    versionId: r.version_id,
    stateId: r.state_id,
    key: r.key,
    afterMinutes: r.after_minutes,
    businessHours: r.business_hours,
    action: r.action as StateTimer['action'],
    transitionKey: r.transition_key,
    roles: r.roles,
    channel: r.channel as StateTimer['channel'],
  };
}

interface BindingRow {
  id: string;
  table_id: string;
  workflow_id: string;
  status_column_id: string;
  start_policy: TableWorkflowDTO['startPolicy'];
  start_condition: TableWorkflowDTO['startCondition'];
  start_checks: TableWorkflowDTO['startChecks'] | null;
  start_effects: TableWorkflowDTO['startEffects'] | null;
  restart_policy: TableWorkflowDTO['restartPolicy'];
}

const toBindingDTO = (r: BindingRow): TableWorkflowDTO => ({
  id: r.id,
  tableId: r.table_id,
  workflowId: r.workflow_id,
  statusColumnId: r.status_column_id,
  startPolicy: r.start_policy,
  startCondition: r.start_condition ?? null,
  restartPolicy: r.restart_policy,
  startChecks: r.start_checks ?? [],
  startEffects: r.start_effects ?? [],
});

/** Progress order of the status column's options: initial, normal, final, error (stable within a kind, in graph order). */
const KIND_RANK: Record<string, number> = { initial: 0, normal: 1, final: 2, error: 3 };

/** The options of a bound status column for a version's states: value = key, label = name, color when the state has one. */
export function statusOptions(states: { key: string; name: string; kind: string; color: string | null }[]): SelectOption[] {
  return states
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (KIND_RANK[a.s.kind] ?? 1) - (KIND_RANK[b.s.kind] ?? 1) || a.i - b.i)
    .map(({ s }) => ({ value: s.key, label: s.name, ...(s.color ? { color: s.color } : {}) }));
}

// ---------------------------------------------------------------------------------------- unpinning (drafts)

/** A `FunctionRef` with its pinned version dropped (a new draft re-pins at publish). */
const unpinRef = (ref: FunctionRef): FunctionRef => ({ ...ref, versionId: null });

const unpinChecks = (checks: NamedCheck[]): NamedCheck[] => checks.map((c) => (c.function ? { ...c, function: unpinRef(c.function) } : c));
const unpinTransforms = (ts: Transform[]): Transform[] => ts.map((t) => ('function' in t ? { ...t, function: unpinRef(t.function) } : t));

// ------------------------------------------------------------------------------------------------- inputs

const stateValues = (i: Partial<StateInput>) => ({
  ...(i.key !== undefined ? { key: i.key } : {}),
  ...(i.name !== undefined ? { name: i.name } : {}),
  ...(i.kind !== undefined ? { kind: i.kind } : {}),
  ...(i.position !== undefined ? { position: json(i.position) } : {}),
  ...(i.waitsForSignal !== undefined ? { waits_for_signal: i.waitsForSignal } : {}),
  ...(i.color !== undefined ? { color: i.color } : {}),
  ...(i.assigneeRule !== undefined ? { assignee_rule: jsonOrNull(i.assigneeRule) } : {}),
});

/** A transition's columns from the input fields that are present; `from`/`to` are resolved state ids. */
export const transitionValues = (i: Partial<TransitionInput>, ids: { from?: string; to?: string }) => ({
  ...(i.key !== undefined ? { key: i.key } : {}),
  ...(i.name !== undefined ? { name: i.name } : {}),
  ...(ids.from !== undefined ? { from_state_id: ids.from } : {}),
  ...(ids.to !== undefined ? { to_state_id: ids.to } : {}),
  ...(i.formId !== undefined ? { form_id: i.formId, form_version_id: null } : {}),
  ...(i.inputSchema !== undefined ? { input_schema: jsonOrNull(i.inputSchema) } : {}),
  ...(i.isAutomatic !== undefined ? { is_automatic: i.isAutomatic } : {}),
  ...(i.priority !== undefined ? { priority: i.priority } : {}),
  ...(i.checks !== undefined ? { checks: json(i.checks) } : {}),
  ...(i.preCalls !== undefined ? { pre_calls: json(i.preCalls) } : {}),
  ...(i.transforms !== undefined ? { transforms: json(i.transforms) } : {}),
  ...(i.mappings !== undefined ? { mappings: json(i.mappings) } : {}),
  ...(i.onPrecheckFailure !== undefined ? { on_precheck_failure: jsonOrNull(i.onPrecheckFailure) } : {}),
  ...(i.readAs !== undefined ? { read_as: i.readAs } : {}),
  ...(i.commitEffects !== undefined ? { commit_effects: json(i.commitEffects) } : {}),
  ...(i.systemOnly !== undefined ? { system_only: i.systemOnly } : {}),
  ...(i.bulkCapable !== undefined ? { bulk_capable: i.bulkCapable } : {}),
  ...(i.optional !== undefined ? { optional: i.optional } : {}),
});

export const emitterValues = (i: Partial<EmitterInput>, ids: { state?: string | null; transition?: string | null }) => ({
  ...(i.emitOn !== undefined ? { emit_on: i.emitOn } : {}),
  ...(i.target !== undefined ? { target: i.target } : {}),
  ...(i.config !== undefined ? { config: json(i.config) } : {}),
  ...(i.condition !== undefined ? { condition: jsonOrNull(i.condition) } : {}),
  ...(i.payloadMapping !== undefined ? { payload_mapping: json(i.payloadMapping) } : {}),
  ...(i.retry !== undefined ? { retry: jsonOrNull(i.retry) } : {}),
  ...(i.onFailure !== undefined ? { on_failure: jsonOrNull(i.onFailure) } : {}),
  ...(i.writeBack !== undefined ? { write_back: jsonOrNull(i.writeBack) } : {}),
  ...(i.transform !== undefined ? { transform: jsonOrNull(i.transform) } : {}),
  ...(i.enabled !== undefined ? { enabled: i.enabled } : {}),
  ...(i.position !== undefined ? { position: i.position } : {}),
  ...(ids.state !== undefined ? { state_id: ids.state } : {}),
  ...(ids.transition !== undefined ? { transition_id: ids.transition } : {}),
});

export const timerValues = (i: Partial<StateTimerInput>, stateId: string | undefined) => ({
  ...(i.key !== undefined ? { key: i.key } : {}),
  ...(stateId !== undefined ? { state_id: stateId } : {}),
  ...(i.afterMinutes !== undefined ? { after_minutes: i.afterMinutes } : {}),
  ...(i.businessHours !== undefined ? { business_hours: i.businessHours } : {}),
  ...(i.action !== undefined ? { action: i.action } : {}),
  ...(i.transitionKey !== undefined ? { transition_key: i.transitionKey } : {}),
  ...(i.roles !== undefined ? { roles: i.roles } : {}),
  ...(i.channel !== undefined ? { channel: i.channel } : {}),
});

// ------------------------------------------------------------------------------------------------- repo

/** Reads and writes the definition tables (`workflows`, `workflow_versions`, `states`, `transitions`, `emitters`, `state_timers`). */
@Injectable()
export class GraphRepo {
  constructor(@Inject(ENV) private readonly env: Env) {}

  /**
   * (Task 16) A waiting state's callback URL by state id: `${PLATFORM_PUBLIC_URL}/v1/invokers/<id>/webhook` of the enabled
   * signal webhook invoker of the workflow whose `signal_transition_key` names a transition of `versionId` that leaves the
   * state (the oldest invoker when several do). States nothing can signal are absent.
   */
  async signalUrls(tx: Transaction<DB>, ws: string, workflowId: string, versionId: string): Promise<Map<string, string>> {
    const r = await sql<{ state_id: string; id: string }>`
      select distinct on (t.from_state_id) t.from_state_id as state_id, i.id
      from public.invokers i
      join public.transitions t on t.workspace_id = i.workspace_id and t.key = i.signal_transition_key and t.version_id = ${versionId}::uuid
      where i.workspace_id = ${ws}::uuid and i.workflow_id = ${workflowId}::uuid and i.kind = 'webhook' and i.mode = 'signal' and i.enabled
        and t.from_state_id is not null
      order by t.from_state_id, i.created_at, i.id`.execute(tx);
    const base = this.env.PLATFORM_PUBLIC_URL.replace(/\/+$/, '');
    return new Map(r.rows.map((x) => [x.state_id, `${base}/v1/invokers/${x.id}/webhook`]));
  }

  /** Workflow summaries (with the binding's table and status column and the draft's id); one workflow when `workflowId` is given. */
  async summaries(tx: Transaction<DB>, ws: string, workflowId?: string): Promise<WorkflowSummaryDTO[]> {
    const rows = await sql<Omit<WorkflowSummaryDTO, 'archivedAt'> & { archivedAt: Date | string | null }>`
      select w.id, w.key, w.name, w.description, w.published_version_id as "publishedVersionId",
             (select v.id from public.workflow_versions v
               where v.workspace_id = w.workspace_id and v.workflow_id = w.id and v.status = 'draft') as "draftVersionId",
             tw.table_id as "tableId", tw.status_column_id as "statusColumnId", dc.label as "statusColumnLabel", w.archived_at as "archivedAt"
      from public.workflows w
      left join public.table_workflows tw on tw.workspace_id = w.workspace_id and tw.workflow_id = w.id
      left join public.data_columns dc on dc.workspace_id = tw.workspace_id and dc.id = tw.status_column_id and dc.deleted_at is null
      where w.workspace_id = ${ws}::uuid ${workflowId ? sql`and w.id = ${workflowId}::uuid` : sql``}
      order by w.key, w.id`.execute(tx);
    return rows.rows.map((r) => ({ ...r, archivedAt: iso(r.archivedAt) }));
  }

  /** The workflow with its versions (newest first); 404 when it does not exist. */
  async workflow(tx: Transaction<DB>, ws: string, workflowId: string): Promise<WorkflowDTO> {
    const summary = (await this.summaries(tx, ws, workflowId))[0];
    if (!summary) throw notFound();
    const wf = await tx.selectFrom('workflows').select('correlation_path').where('workspace_id', '=', ws).where('id', '=', workflowId).executeTakeFirstOrThrow();
    const versions = await tx
      .selectFrom('workflow_versions')
      .selectAll()
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', workflowId)
      .orderBy('version', 'desc')
      .execute();
    return { ...summary, correlationPath: wf.correlation_path, versions: versions.map(toVersionDTO) };
  }

  async version(tx: Transaction<DB>, ws: string, versionId: string, lock?: 'share' | 'update'): Promise<VersionRow> {
    let q = tx.selectFrom('workflow_versions').selectAll().where('workspace_id', '=', ws).where('id', '=', versionId);
    if (lock === 'share') q = q.forShare();
    if (lock === 'update') q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (!row) throw notFound();
    return row;
  }

  /** The non-draft version with the highest `version`, whatever its status (`published`, `archived`, `retired`); null when the workflow never had one. */
  async latestNonDraft(tx: Transaction<DB>, ws: string, workflowId: string, lock?: 'share' | 'update'): Promise<VersionRow | null> {
    let q = tx
      .selectFrom('workflow_versions')
      .selectAll()
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', workflowId)
      .where('status', '<>', 'draft')
      .orderBy('version', 'desc')
      .limit(1);
    if (lock === 'share') q = q.forShare();
    if (lock === 'update') q = q.forUpdate();
    return (await q.executeTakeFirst()) ?? null;
  }

  async binding(tx: Transaction<DB>, ws: string, workflowId: string): Promise<TableWorkflowDTO | null> {
    const r = (
      await sql<BindingRow>`
        select id, table_id, workflow_id, status_column_id, start_policy, start_condition, start_checks, start_effects, restart_policy
        from public.table_workflows where workspace_id = ${ws}::uuid and workflow_id = ${workflowId}::uuid`.execute(tx)
    ).rows[0];
    return r ? toBindingDTO(r) : null;
  }

  /** The whole graph of a version. */
  async load(tx: Transaction<DB>, versionId: string, workspaceId?: string): Promise<GraphSnapshot> {
    let q = tx.selectFrom('workflow_versions').selectAll().where('id', '=', versionId);
    if (workspaceId !== undefined) q = q.where('workspace_id', '=', workspaceId);
    const v = await q.executeTakeFirst();
    if (!v) throw notFound();
    const ws = v.workspace_id;
    const [summary] = await this.summaries(tx, ws, v.workflow_id);
    if (!summary) throw notFound();
    const [states, transitions, emitters, timers, binding] = await Promise.all([
      tx.selectFrom('states').selectAll().where('workspace_id', '=', ws).where('version_id', '=', versionId).orderBy('created_at').orderBy('id').execute(),
      tx.selectFrom('transitions').selectAll().where('workspace_id', '=', ws).where('version_id', '=', versionId).orderBy('created_at').orderBy('id').execute(),
      tx.selectFrom('emitters').selectAll().where('workspace_id', '=', ws).where('version_id', '=', versionId).orderBy('position').orderBy('created_at').orderBy('id').execute(),
      tx.selectFrom('state_timers').selectAll().where('workspace_id', '=', ws).where('version_id', '=', versionId).orderBy('created_at').orderBy('id').execute(),
      this.binding(tx, ws, v.workflow_id),
    ]);
    const signalUrls = await this.signalUrls(tx, ws, v.workflow_id, versionId);
    const stateKeys = new Map(states.map((s) => [s.id, s.key]));
    const transitionKeys = new Map(transitions.map((t) => [t.id, t.key]));
    return {
      workflow: summary,
      version: toVersionDTO(v),
      states: toStateDTOs(states, signalUrls),
      transitions: transitions.map((t) => toTransitionDTO(t, (id) => (id ? (stateKeys.get(id) ?? '') : ''))),
      emitters: emitters.map((e) => toEmitterDTO(e, stateKeys, transitionKeys)),
      timers: timers.map(toTimerDTO),
      binding,
    };
  }

  /** State id by key for one version. */
  async stateIds(tx: Transaction<DB>, ws: string, versionId: string): Promise<Map<string, string>> {
    const rows = await tx.selectFrom('states').select(['id', 'key']).where('workspace_id', '=', ws).where('version_id', '=', versionId).execute();
    return new Map(rows.map((r) => [r.key, r.id]));
  }

  async transitionIds(tx: Transaction<DB>, ws: string, versionId: string): Promise<Map<string, string>> {
    const rows = await tx.selectFrom('transitions').select(['id', 'key']).where('workspace_id', '=', ws).where('version_id', '=', versionId).execute();
    return new Map(rows.map((r) => [r.key, r.id]));
  }

  // ---- states

  async insertState(tx: Transaction<DB>, ws: string, versionId: string, i: StateInput): Promise<StateRow> {
    return tx
      .insertInto('states')
      .values({ workspace_id: ws, version_id: versionId, key: i.key, name: i.name, kind: i.kind, ...stateValues(i) })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /**
   * The first time a person sets a position in a version that has states without one, every such state is stored where it is drawn now
   * (see placeUnplaced), so the move cannot make the others jump. Only on an edit; reading a graph writes nothing.
   * `position is null` in the UPDATE: two first drags can overlap (the version is only share-locked), and a backfill must not overwrite a position the other drag has just stored.
   */
  async placeAllUnplaced(tx: Transaction<DB>, ws: string, versionId: string): Promise<void> {
    const rows = await tx.selectFrom('states').select(['id', 'position']).where('workspace_id', '=', ws).where('version_id', '=', versionId).orderBy('created_at').orderBy('id').execute();
    if (!rows.some((r) => r.position === null)) return;
    const at = placeUnplaced(rows.map((r) => ({ position: r.position as StateDTO['position'] | null })));
    for (const [n, r] of rows.entries()) if (r.position === null) await tx.updateTable('states').set({ position: json(at[n]!) }).where('workspace_id', '=', ws).where('id', '=', r.id).where('position', 'is', null).execute();
  }

  /** `row` as a DTO with the position it is drawn at (a null position is placed among the version's states, not 0,0). */
  async placedStateDTO(tx: Transaction<DB>, ws: string, row: StateRow, signalUrl: string | null): Promise<StateDTO> {
    if (row.position !== null) return toStateDTO(row, signalUrl);
    const rows = await tx.selectFrom('states').selectAll().where('workspace_id', '=', ws).where('version_id', '=', row.version_id).orderBy('created_at').orderBy('id').execute();
    return toStateDTOs(rows, new Map(signalUrl ? [[row.id, signalUrl]] : [])).find((d) => d.id === row.id)!;
  }

  async updateState(tx: Transaction<DB>, ws: string, id: string, i: Partial<StateInput>): Promise<StateRow> {
    if (i.position !== undefined) {
      const cur = await tx.selectFrom('states').select('version_id').where('workspace_id', '=', ws).where('id', '=', id).executeTakeFirst();
      if (cur) await this.placeAllUnplaced(tx, ws, cur.version_id);
    }
    const set = stateValues(i);
    if (Object.keys(set).length === 0) return tx.selectFrom('states').selectAll().where('workspace_id', '=', ws).where('id', '=', id).executeTakeFirstOrThrow();
    return tx.updateTable('states').set(set).where('workspace_id', '=', ws).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
  }

  // ---- copy for a new draft

  /**
   * A new draft of `workflowId` at `version`: with `from` (the published version's row and graph) a copy re-linked by keys.
   * Role keys not in `roleKeys` are dropped (transition roles, escalation roles, timer roles; a state's assignee rule with a gone role is dropped, a gone `onEmpty` role becomes `unassigned`); `form_id` is copied but not
   * its `form_version_id`; every `FunctionRef.versionId` (checks, transforms, emitter transforms, start checks) becomes null.
   */
  async insertDraft(tx: Transaction<DB>, ws: string, workflowId: string, version: number, from: GraphRows | null, roleKeys: Set<string>): Promise<VersionRow> {
    const src = from?.version;
    const draft = await tx
      .insertInto('workflow_versions')
      .values({
        workspace_id: ws,
        workflow_id: workflowId,
        version,
        status: 'draft',
        input_schema: json(src?.input_schema ?? {}),
        run_variables_schema: json(src?.run_variables_schema ?? {}),
        start_form_id: src?.start_form_id ?? null,
        start_form_version_id: null,
        start_checks: json(unpinChecks((src?.start_checks ?? []) as unknown as NamedCheck[])),
        start_effects: json(src?.start_effects ?? []),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (!from) return draft;

    const keep = (roles: string[]): string[] => roles.filter((r) => roleKeys.has(r));
    /** `{notify: roleKey[], ...}` jsonb with deleted role keys dropped. */
    const keepNotify = <T>(v: T): T => {
      const n = (v as { notify?: unknown } | null)?.notify;
      return Array.isArray(n) ? ({ ...v, notify: keep(n as string[]) } as T) : v;
    };
    /** An assignee rule whose role is gone is dropped; a gone `onEmpty` role becomes `unassigned` (as `RolesService` does on a delete). */
    const keepAssignee = (v: unknown): unknown => {
      const r = v as AssigneeRule | null;
      if (r == null) return null;
      if (r.kind !== 'column' && (r.roleKey === undefined || !roleKeys.has(r.roleKey))) return null;
      return r.onEmpty.kind === 'role' && !roleKeys.has(r.onEmpty.roleKey) ? { ...r, onEmpty: { kind: 'unassigned' } } : r;
    };
    const stateMap = new Map<string, string>();
    for (const s of from.states) {
      const row = await tx
        .insertInto('states')
        .values({
          workspace_id: ws,
          version_id: draft.id,
          key: s.key,
          name: s.name,
          kind: s.kind,
          position: jsonOrNull(s.position),
          waits_for_signal: s.waits_for_signal,
          color: s.color,
          assignee_rule: jsonOrNull(keepAssignee(s.assignee_rule)),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      stateMap.set(s.id, row.id);
    }
    const transitionMap = new Map<string, string>();
    for (const t of from.transitions) {
      const row = await tx
        .insertInto('transitions')
        .values({
          workspace_id: ws,
          version_id: draft.id,
          key: t.key,
          name: t.name,
          from_state_id: t.from_state_id ? (stateMap.get(t.from_state_id) ?? null) : null,
          to_state_id: stateMap.get(t.to_state_id) as string,
          form_id: t.form_id,
          form_version_id: null,
          input_schema: jsonOrNull(t.input_schema),
          is_automatic: t.is_automatic,
          priority: t.priority,
          checks: json(unpinChecks(t.checks as unknown as NamedCheck[])),
          pre_calls: json(t.pre_calls),
          transforms: json(unpinTransforms(t.transforms as unknown as Transform[])),
          mappings: json(t.mappings),
          allowed_roles: keep(t.allowed_roles),
          condition: jsonOrNull(t.condition),
          hub_scope: jsonOrNull(t.hub_scope),
          require_assignee: t.require_assignee,
          four_eyes: jsonOrNull(t.four_eyes),
          escalate_after_hours: t.escalate_after_hours,
          escalation_roles: keep(t.escalation_roles),
          on_precheck_failure: jsonOrNull(keepNotify(t.on_precheck_failure)),
          read_as: t.read_as,
          commit_effects: json(t.commit_effects),
          system_only: t.system_only,
          bulk_capable: t.bulk_capable,
          optional: t.optional,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      transitionMap.set(t.id, row.id);
    }
    for (const e of from.emitters) {
      await tx
        .insertInto('emitters')
        .values({
          workspace_id: ws,
          version_id: draft.id,
          emit_on: e.emit_on,
          state_id: e.state_id ? (stateMap.get(e.state_id) ?? null) : null,
          transition_id: e.transition_id ? (transitionMap.get(e.transition_id) ?? null) : null,
          target: e.target,
          config: json(e.config),
          condition: jsonOrNull(e.condition),
          payload_mapping: jsonOrNull(e.payload_mapping),
          retry: jsonOrNull(e.retry),
          on_failure: jsonOrNull(keepNotify(e.on_failure)),
          write_back: jsonOrNull(e.write_back),
          transform: jsonOrNull(e.transform ? unpinRef(e.transform as unknown as FunctionRef) : null),
          enabled: e.enabled,
          position: e.position,
        })
        .execute();
    }
    for (const tm of from.timers) {
      await tx
        .insertInto('state_timers')
        .values({
          workspace_id: ws,
          version_id: draft.id,
          state_id: stateMap.get(tm.state_id) as string,
          key: tm.key,
          after_minutes: tm.after_minutes,
          business_hours: tm.business_hours,
          action: tm.action,
          transition_key: tm.transition_key,
          roles: keep(tm.roles),
          channel: tm.channel,
        })
        .execute();
    }
    return draft;
  }

  /** Every row of a version's graph (raw), for copying. */
  async rows(tx: Transaction<DB>, ws: string, versionId: string): Promise<GraphRows> {
    const version = await this.version(tx, ws, versionId);
    const [states, transitions, emitters, timers] = await Promise.all([
      tx.selectFrom('states').selectAll().where('workspace_id', '=', ws).where('version_id', '=', versionId).orderBy('created_at').orderBy('id').execute(),
      tx.selectFrom('transitions').selectAll().where('workspace_id', '=', ws).where('version_id', '=', versionId).orderBy('created_at').orderBy('id').execute(),
      tx.selectFrom('emitters').selectAll().where('workspace_id', '=', ws).where('version_id', '=', versionId).orderBy('position').orderBy('created_at').orderBy('id').execute(),
      tx.selectFrom('state_timers').selectAll().where('workspace_id', '=', ws).where('version_id', '=', versionId).orderBy('created_at').orderBy('id').execute(),
    ]);
    return { version, states, transitions, emitters, timers };
  }
}

export interface GraphRows {
  version: VersionRow;
  states: StateRow[];
  transitions: TransitionRow[];
  emitters: EmitterRow[];
  timers: TimerRow[];
}
