// Test-data factory (seed tiers plan, Task 9): a spec builds the table, workflow and rows it needs through the API, so it runs on a T1
// stack (the small `core` snapshot) without the demo seed. Every name comes from `uniqueKey`; each table sits in its own fixture module
// `e2e_<epochSec>_<runId>_<rand>` that `trackFixture` registers, so global tear-down (and the 2 h stale sweep) removes it.
//
// The functions take the platform client of the acting user (`apiAs(user)` / `platformAs(user)`), so the test chooses who acts.
// Not here: creating a member. A T1 stack already has one seeded user per role (tenant.ts), so a spec signs in as that user.
import type { AddColumnRequest, ColumnDTO, ModuleDTO, TableDTO } from '@wb/types';

/** The calls the factory makes; a `PlatformClient` fits, tests pass a fake. */
export interface FactoryClient {
  get<T = unknown>(path: string): Promise<T>;
  post<T = unknown>(path: string, body?: unknown): Promise<T>;
  put<T = unknown>(path: string, body?: unknown): Promise<T>;
  patch<T = unknown>(path: string, body?: unknown): Promise<T>;
  del<T = unknown>(path: string): Promise<T>;
}

export interface FixtureTable {
  id: string;
  key: string;
  moduleId: string;
  /** Columns by key. */
  columns: Record<string, ColumnDTO>;
}

/**
 * A table in its own fixture module. `ws` is the workspace slug or id. `columns` are added in order; the title column is `titleKey`
 * (default: the first column). Link columns name an existing table id in `linkTableId`.
 */
export async function createTable(
  api: FactoryClient,
  o: { ws: string; columns: AddColumnRequest[]; name?: string; titleKey?: string },
): Promise<FixtureTable> {
  if (!o.columns.length) throw new Error('createTable: at least one column (the title column)');
  // Loaded here, not at the top: api.ts / cleanup.ts need the Playwright runtime, which the factory's unit test does not have.
  const { newFixtureModuleKey, trackFixture } = await import('./cleanup.ts');
  const moduleKey = newFixtureModuleKey();
  const { uniqueKey } = await import('./api.ts');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${o.ws}/modules`, { key: moduleKey, name: moduleKey });
  const key = uniqueKey(o.name ?? 'tbl');
  const created = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key, name: o.name ?? key });
  trackFixture(mod.id, moduleKey, [created.id]); // registered before the columns, so a failure below still gets cleaned up
  for (const c of o.columns) await api.post(`/v1/tables/${created.id}/columns`, c);
  let table = await api.get<TableDTO>(`/v1/tables/${created.id}`);
  const title = table.columns.find((c) => c.key === (o.titleKey ?? o.columns[0]!.key));
  if (!title) throw new Error(`createTable: no title column ${o.titleKey ?? o.columns[0]!.key}`);
  await api.patch(`/v1/tables/${created.id}`, { titleColumnId: title.id });
  table = await api.get<TableDTO>(`/v1/tables/${created.id}`);
  return { id: created.id, key, moduleId: mod.id, columns: Object.fromEntries(table.columns.map((c) => [c.key, c])) };
}

/** A row; an `on_create` workflow binding on the table starts its run. */
export async function createRow(api: FactoryClient, tableId: string, values: Record<string, unknown>): Promise<{ id: string }> {
  return api.post<{ id: string }>(`/v1/tables/${tableId}/rows`, { values });
}

/** Lets `role` do `actions` (e.g. `['view', 'edit']`) on the table's rows. */
export async function grant(api: FactoryClient, o: { role: string; tableId: string; actions: string[] }): Promise<void> {
  await api.put(`/v1/tables/${o.tableId}/access/${o.role}`, { actions: o.actions, scopes: {} });
}

/** A published form over the table: one field per column key, in order (`required` keys are listed in `required`). */
export async function createForm(
  api: FactoryClient,
  o: { ws: string; tableId: string; fields: { key: string; type: string; label?: string; /** run-local: asked for, bound to no column */ unbound?: boolean; /** the column it binds to when that is not its own key */ column?: string }[]; required?: string[]; name?: string },
): Promise<{ id: string; versionId: string }> {
  const { uniqueKey } = await import('./api.ts');
  const key = uniqueKey(o.name ?? 'form');
  const form = await api.post<{ id: string }>(`/v1/workspaces/${o.ws}/forms`, { key, name: o.name ?? key, tableId: o.tableId });
  const draft = await api.post<{ id: string }>(`/v1/forms/${form.id}/draft`);
  const definition = {
    schema_version: 3,
    settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
    sections: [{
      id: 'main', title: 'Details', description: null, columns: 1, visible_if: null,
      fields: o.fields.map((f) => ({ key: f.key, type: f.type, ...(f.unbound ? {} : { column: f.column ?? f.key }), ...(f.label ? { label: f.label } : {}), required: (o.required ?? []).includes(f.key) })),
    }],
    actions: [],
  };
  await api.put(`/v1/form-versions/${draft.id}`, { definition });
  const report = await api.post<{ ok: boolean; problems?: { path: string; message: string }[] }>(`/v1/form-versions/${draft.id}/check`);
  if (!report.ok) throw new Error(`createForm: ${(report.problems ?? []).map((p) => `${p.path}: ${p.message}`).join('; ')}`);
  await api.post(`/v1/form-versions/${draft.id}/publish`, {});
  return { id: form.id, versionId: draft.id };
}

export interface TransitionSpec {
  key: string;
  from: string;
  to: string;
  /** Roles allowed to fire it (`admin` is always added). */
  roles: string[];
  /** A published form the take-action dialog asks for before the checks (its fields are the transition's input). */
  formId?: string;
  /** Checks run before the move: `block` stops it, `warn` needs the confirmation. `rule` is JsonLogic over `row` and `input`. */
  checks?: { key: string; label: string; rule: object; message: string; severity: 'block' | 'warn' }[];
}

export interface FixtureWorkflow {
  id: string;
  versionId: string;
  statusColumnKey: string;
}

const title = (key: string) => key.split('_').map((w, i) => (i === 0 ? w[0]!.toUpperCase() + w.slice(1) : w)).join(' ');

/**
 * A DRAFT workflow on the table: the first state is initial, `finals` are final, `transitions` carry their access. The binding starts a
 * run when a row is created (`startPolicy: 'on_create'`) unless `startPolicy: 'manual'`. Call `publish` to make it usable.
 */
export async function createWorkflow(
  api: FactoryClient,
  o: { tableId?: string; ws?: string; states: string[]; finals?: string[]; transitions: TransitionSpec[]; startPolicy?: 'on_create' | 'manual'; name?: string; key?: string; statusColumn?: { key: string; label: string } },
): Promise<FixtureWorkflow> {
  if (o.states.length < 2) throw new Error('createWorkflow: at least two states');
  const { uniqueKey } = await import('./api.ts');
  const key = o.key ?? uniqueKey(o.name ?? 'wf');
  const statusColumnKey = o.statusColumn?.key ?? 'flow';
  // no table: a standalone workflow in the workspace, started with POST /v1/workflows/:id/runs
  const made = o.tableId
    ? await api.post<{ workflowId: string }>(`/v1/tables/${o.tableId}/workflows`, {
        workflowKey: key,
        workflowName: o.name ?? key,
        statusColumn: { key: statusColumnKey, label: o.statusColumn?.label ?? 'Flow' },
        startPolicy: o.startPolicy ?? 'on_create',
        restartPolicy: 'never',
      })
    : await api.post<{ id: string }>(`/v1/workspaces/${o.ws}/workflows`, { key, name: o.name ?? key }).then((w) => ({ workflowId: w.id }));
  const wf = await api.get<{ versions?: { id: string; status: string }[] }>(`/v1/workflows/${made.workflowId}`);
  const draft = (wf.versions ?? []).find((v) => v.status === 'draft');
  if (!draft) throw new Error('createWorkflow: no draft version to build in');
  const base = `/v1/workflow-versions/${draft.id}`;
  // A new draft starts with a starter graph; clear it first, as the core seed does.
  const graph = await api.get<{ states?: { id: string }[]; transitions?: { id: string }[]; emitters?: { id: string }[]; timers?: { id: string }[] }>(base);
  for (const e of graph.emitters ?? []) await api.del(`/v1/emitters/${e.id}`);
  for (const t of graph.timers ?? []) await api.del(`/v1/timers/${t.id}`);
  for (const t of graph.transitions ?? []) await api.del(`/v1/transitions/${t.id}`);
  for (const st of graph.states ?? []) await api.del(`/v1/states/${st.id}`);
  const finals = o.finals ?? [o.states[o.states.length - 1]!];
  for (const [i, s] of o.states.entries()) {
    await api.post(`${base}/states`, { key: s, name: title(s), kind: i === 0 ? 'initial' : finals.includes(s) ? 'final' : 'normal', position: { x: i * 260, y: 0 } });
  }
  for (const t of o.transitions) {
    const made = await api.post<{ id: string }>(`${base}/transitions`, { key: t.key, name: title(t.key), fromStateKey: t.from, toStateKey: t.to, ...(t.formId ? { formId: t.formId } : {}), ...(t.checks ? { checks: t.checks } : {}) });
    await api.put(`/v1/transitions/${made.id}/access`, {
      allowedRoles: [...new Set([...t.roles, 'admin'])], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [],
    });
  }
  return { id: made.workflowId, versionId: draft.id, statusColumnKey };
}

/** Validates (any error problem throws) and publishes the workflow's draft. */
export async function publish(api: FactoryClient, wf: Pick<FixtureWorkflow, 'versionId'>): Promise<void> {
  const base = `/v1/workflow-versions/${wf.versionId}`;
  const verdict = await api.post<unknown>(`${base}/validate`, {});
  const problems = ((Array.isArray(verdict) ? verdict : ((verdict as { problems?: unknown[] })?.problems ?? [])) as { level?: string; code?: string; path?: string; message?: string }[]).filter((p) => p.level === 'error');
  if (problems.length) throw new Error(`publish: workflow is not valid: ${problems.slice(0, 8).map((p) => `${p.code} at ${p.path}: ${p.message}`).join('; ')}`);
  await api.post(`${base}/publish`, {});
}

/** The run of the workflow on a row, started with an empty input when the row has none (a `manual` binding, or an older row). */
export async function startRun(api: FactoryClient, o: { tableId: string; rowId: string; workflowId: string }): Promise<{ runId: string }> {
  const read = async () => {
    const g = await api.get<{ statuses?: { workflowId: string; statusColumnId: string; run: { id: string } | null }[] }>(`/v1/tables/${o.tableId}/rows/${o.rowId}`);
    return (g.statuses ?? []).find((s) => s.workflowId === o.workflowId);
  };
  const entry = await read();
  if (!entry) throw new Error(`startRun: row ${o.rowId} has no status column for workflow ${o.workflowId} (is it published?)`);
  if (entry.run) return { runId: entry.run.id };
  await api.post(`/v1/tables/${o.tableId}/rows/${o.rowId}/runs/${entry.statusColumnId}`, { input: {} });
  const started = await read();
  if (!started?.run) throw new Error(`startRun: no run after starting workflow ${o.workflowId} on row ${o.rowId}`);
  return { runId: started.run.id };
}

/** Fires a transition of a run; `confirmWarnings` acknowledges warn-severity checks. Throws on refusal. */
export async function fire(api: FactoryClient, runId: string, transitionKey: string, input: Record<string, unknown> = {}, opts: { confirmWarnings?: boolean } = {}): Promise<unknown> {
  return api.post(`/v1/runs/${runId}/transitions/${transitionKey}`, { input, ...(opts.confirmWarnings ? { confirmWarnings: true } : {}) });
}
