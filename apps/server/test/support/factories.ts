import { randomUUID } from 'node:crypto';
import type {
  PlatformRole,
  ColumnAccessLevel,
  AddColumnRequest,
  AttributeType,
  BaseRole,
  ColumnDTO,
  ColumnType,
  CommitEffect,
  ConnectorDTO,
  ConnectorInput,
  EmitterInput,
  FormDefinition,
  IntegrationOperation,
  JsonLogic,
  ModuleDTO,
  NamedCheck,
  OperationInput,
  RestartPolicy,
  SelectOption,
  StartPolicy,
  StateInput,
  StateTimerInput,
  TableAction,
  TableDTO,
  TableMeta,
  TableWorkflowDTO,
  TransitionInput,
  WorkflowDTO,
  WorkflowGraphDTO,
} from '@wb/types';
import type { Selectable } from 'kysely';
import type { Response } from 'supertest';
import type { IntegrationCalls } from '../../src/db/schema.generated';
import { deriveInputSchema } from '../../src/modules/integrations/operations.service';
import { isSystemType, SYSTEM_PHYSICAL } from '../../src/modules/tables/ddl/column-types';
import { rowTriggerConfig, workspaceSchemaSql } from '../../src/modules/tables/ddl/ddl-builder';
import { quoteIdent, sequenceName } from '../../src/modules/tables/ddl/physical';
import { adminSql, adminTx } from './db';
import { as } from './http';
import { dataSchemaOf, newTablePhysicalName, physicalOf, relOf, primeWorkspaceKey } from './physical';
import { SEED, type SeedUser } from './tokens';

// 02-interfaces.md §10: test data factories. Tracks add factories here (makeTable, makeRows, …) without renaming.

const created: string[] = [];

/** The per-workspace schema for generated tables (owned by wb_ddl); the single seam lives in `./physical`. */
export { dataSchemaOf };

/**
 * A fresh workspace owned by `owner`, created through the API (`POST /v1/workspaces` as the owner: three system roles,
 * default quotas, owner membership and its `data_<ws>` schema), plus the given members (active, inserted with
 * `adminSql`). Needs the current test app (`createTestApp`, or `bindHttp` for a hand-built app).
 */
export async function makeWorkspace(owner: SeedUser, members: Partial<Record<SeedUser, BaseRole>> = {}, workspaceName?: string): Promise<{ id: string }> {
  const name = workspaceName ?? `Test ${randomUUID().slice(0, 8)}`;
  const r = await as(owner).post('/v1/workspaces').send({ name });
  if (r.status !== 201 || typeof r.body?.id !== 'string') {
    throw new Error(`makeWorkspace: POST /v1/workspaces answered ${r.status} ${JSON.stringify(r.body)}`);
  }
  const id: string = r.body.id;
  created.push(id);
  await primeWorkspaceKey(adminSql, id);
  const rows: [string, BaseRole][] = [];
  for (const [user, role] of Object.entries(members) as [SeedUser, BaseRole][]) {
    if (user !== owner) rows.push([SEED.users[user], role]);
  }
  if (rows.length) {
    await adminSql(
      `insert into public.workspace_members (workspace_id, user_id, role)
       select $1, u, r from unnest($2::uuid[], $3::text[]) as t(u, r)`,
      [id, rows.map((row) => row[0]), rows.map((row) => row[1])],
    );
  }
  return { id };
}

/**
 * Registers a workspace created outside the factories (e.g. by a test's own `POST /v1/workspaces`) for cleanup, and
 * primes its key so the sync `dataSchemaOf` works. Await it: a prime still in flight on a loaded runner made
 * `dataSchemaOf` throw "unknown workspace (call primeWorkspaceKey first)". A failed prime rejects (it fails the test).
 */
export async function trackWorkspace(id: string): Promise<void> {
  await primeWorkspaceKey(adminSql, id); // first: cleanup needs the key (dataSchemaOf), so an id that cannot be primed is not registered
  if (!created.includes(id)) created.push(id);
}

/** Adds a custom role `key` (name = key) with `perms` to `ws`. */
export async function addRole(ws: string, key: string, perms: string[]): Promise<void> {
  await adminSql(
    `insert into public.workspace_roles (workspace_id, key, name, permissions, position)
     values ($1, $2, $2, $3::text[], 100 + (select count(*) from public.workspace_roles where workspace_id = $1))`,
    [ws, key, perms],
  );
}

/** Creates role `roleKey` with `perms` and adds it to `user`'s role keys in `ws`. */
export async function grantPermissionRole(ws: string, user: SeedUser, roleKey: string, perms: string[]): Promise<void> {
  await addRole(ws, roleKey, perms);
  await adminSql(
    `update public.workspace_members set role_keys = array_append(role_keys, $3) where workspace_id = $1 and user_id = $2`,
    [ws, SEED.users[user], roleKey],
  );
}

/** Replaces `user`'s custom role keys in `ws`. */
export async function setRoleKeys(ws: string, user: SeedUser, keys: string[]): Promise<void> {
  await adminSql(`update public.workspace_members set role_keys = $3::text[] where workspace_id = $1 and user_id = $2`, [ws, SEED.users[user], keys]);
}

/** Suspends `user`'s membership in `ws`. */
export async function suspend(ws: string, user: SeedUser): Promise<void> {
  await adminSql(`update public.workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [ws, SEED.users[user]]);
}

/** `user`'s base role in `ws` (undefined when not a member). */
export async function roleOf(ws: string, user: SeedUser): Promise<BaseRole | undefined> {
  const rows = await adminSql<{ role: BaseRole }>(`select role from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws, SEED.users[user]]);
  return rows[0]?.role;
}

/** `user`'s custom role keys in `ws` (undefined when not a member). */
export async function roleKeysOf(ws: string, user: SeedUser): Promise<string[] | undefined> {
  const rows = await adminSql<{ role_keys: string[] }>(`select role_keys from public.workspace_members where workspace_id = $1 and user_id = $2`, [ws, SEED.users[user]]);
  return rows[0]?.role_keys;
}

/** Defines member attribute `key` of `type` in `ws` (label = key; `options` for select types). */
export async function defineAttr(ws: string, key: string, type: AttributeType, options: SelectOption[] = []): Promise<void> {
  await adminSql(
    `insert into public.workspace_attributes (workspace_id, key, label, type, options, position)
     values ($1, $2, $2, $3, $4::jsonb, (select count(*) from public.workspace_attributes where workspace_id = $1))`,
    [ws, key, type, JSON.stringify(options)],
  );
}

/**
 * A module and a catalogue-only table (`modules` + `data_tables` rows, no physical table) in `ws`, via `adminSql`.
 * Enough for access rows that only need the FK (`table_access`, `column_access`).
 */
export async function makeCatalogTable(ws: string): Promise<{ moduleId: string; tableId: string }> {
  const hex = randomUUID().replace(/-/g, '');
  const [m] = await adminSql<{ id: string }>(`insert into public.modules (workspace_id, key, name) values ($1, $2, $2) returning id`, [ws, `m_${hex.slice(0, 12)}`]);
  const [t] = await adminSql<{ id: string }>(
    `insert into public.data_tables (workspace_id, module_id, key, name, physical_name) values ($1, $2, $3, $3, $4) returning id`,
    [ws, m.id, `t_${hex.slice(0, 12)}`, newTablePhysicalName(`t_${hex.slice(0, 12)}`)],
  );
  return { moduleId: m.id, tableId: t.id };
}

/**
 * A raw `table_access` row for `roleKey` on a fresh catalogue-only table (`makeCatalogTable`), bypassing the grants
 * API: actions = the keys of `scopes` (default `view` with no scope).
 */
export async function setTableGrantRaw(
  ws: string,
  roleKey: string,
  scopes: Record<string, JsonLogic | null> = { view: null },
): Promise<{ id: string; tableId: string; moduleId: string }> {
  const { tableId, moduleId } = await makeCatalogTable(ws);
  const [g] = await adminSql<{ id: string }>(
    `insert into public.table_access (workspace_id, table_id, role_key, actions, scopes) values ($1, $2, $3, $4::text[], $5::jsonb) returning id`,
    [ws, tableId, roleKey, Object.keys(scopes), JSON.stringify(scopes)],
  );
  return { id: g.id, tableId, moduleId };
}

/**
 * Upserts a `table_access` grant for `roleKey` on `tableId` (Task 10): `scopes[action]` null/absent = unscoped.
 * A table grant overrides the module default for that role only (`effectiveAccess` looks up `table_access` first).
 */
export async function setGrant(
  ws: string,
  tableId: string,
  roleKey: string,
  actions: TableAction[],
  scopes: Partial<Record<TableAction, JsonLogic | null>> = {},
): Promise<void> {
  await adminSql(
    `insert into public.table_access (workspace_id, table_id, role_key, actions, scopes)
     values ($1, $2, $3, $4::text[], $5::jsonb)
     on conflict (workspace_id, table_id, role_key) do update set actions = excluded.actions, scopes = excluded.scopes`,
    [ws, tableId, roleKey, actions, JSON.stringify(scopes)],
  );
}

/** Upserts an explicit `column_access` level for `roleKey` on `tableId`'s column `columnKey` (Task 10). */
export async function setColumnLevel(ws: string, tableId: string, columnKey: string, roleKey: string, level: ColumnAccessLevel): Promise<void> {
  const [c] = await adminSql<{ id: string }>(`select id from public.data_columns where workspace_id = $1 and table_id = $2 and key = $3`, [ws, tableId, columnKey]);
  if (!c) throw new Error(`setColumnLevel: no column '${columnKey}' on table ${tableId}`);
  await adminSql(
    `insert into public.column_access (workspace_id, table_id, column_id, role_key, level)
     values ($1, $2, $3, $4, $5)
     on conflict (workspace_id, column_id, role_key) do update set level = excluded.level`,
    [ws, tableId, c.id, roleKey, level],
  );
}

export interface WorkflowFixtureTransition {
  key: string;
  allowedRoles: string[];
  /** State keys; default the first state → the second. */
  from?: string | null;
  to?: string;
  condition?: JsonLogic | null;
  /** SP-CB-06: the transition's hub scope (default none). */
  hubScope?: JsonLogic | null;
  /** Track K Task 12: `require_assignee` / `four_eyes` (default false / null). */
  requireAssignee?: boolean;
  fourEyes?: { notActorOf: string } | null;
}

export interface WorkflowFixtureOptions {
  status: 'draft' | 'published' | 'archived';
  transitions: WorkflowFixtureTransition[];
  /** Binds the workflow to a table's status column (`table_workflows`). */
  bindTo?: { tableId: string; statusColumnKey: string };
  /** State keys (the first is `initial`); default `['draft', 'done']`. */
  states?: string[];
}

export interface WorkflowFixture {
  id: string;
  versionId: string;
  states: Record<string, string>;
  transitions: Record<string, string>;
}

/**
 * A workflow with one version of `status`, its states and transitions, written with `adminSql` (until D's factories
 * exist). A published version becomes the workflow's `published_version_id`.
 */
export async function makeWorkflowFixture(ws: string, opts: WorkflowFixtureOptions): Promise<WorkflowFixture> {
  const key = `wf_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const [wf] = await adminSql<{ id: string }>(`insert into public.workflows (workspace_id, key, name) values ($1, $2, $2) returning id`, [ws, key]);
  const [v] = await adminSql<{ id: string }>(
    `insert into public.workflow_versions (workspace_id, workflow_id, version, status, published_at)
     values ($1, $2, 1, 'draft', null) returning id`,
    [ws, wf.id],
  );
  const stateKeys = opts.states ?? ['draft', 'done'];
  const states: Record<string, string> = {};
  for (const [i, s] of stateKeys.entries()) {
    const [row] = await adminSql<{ id: string }>(
      `insert into public.states (workspace_id, version_id, key, name, kind) values ($1, $2, $3, $3, $4) returning id`,
      [ws, v.id, s, i === 0 ? 'initial' : 'normal'],
    );
    states[s] = row.id;
  }
  const transitions: Record<string, string> = {};
  for (const t of opts.transitions) {
    const from = t.from === undefined ? stateKeys[0] : t.from;
    const to = t.to ?? stateKeys[1] ?? stateKeys[0];
    const [row] = await adminSql<{ id: string }>(
      `insert into public.transitions (workspace_id, version_id, key, name, from_state_id, to_state_id, allowed_roles, condition, require_assignee, four_eyes, hub_scope)
       values ($1, $2, $3, $3, $4, $5, $6::text[], $7::jsonb, $8, $9::jsonb, $10::jsonb) returning id`,
      [
        ws,
        v.id,
        t.key,
        from === null ? null : states[from],
        states[to],
        t.allowedRoles,
        t.condition == null ? null : JSON.stringify(t.condition),
        t.requireAssignee ?? false,
        t.fourEyes == null ? null : JSON.stringify(t.fourEyes),
        t.hubScope == null ? null : JSON.stringify(t.hubScope),
      ],
    );
    transitions[t.key] = row.id;
  }
  // The version is locked once published/archived (Task 1 trigger), so its status flips after the graph is written.
  if (opts.status !== 'draft') {
    await adminSql(
      `update public.workflow_versions set status = $3, published_at = case when $3 = 'published' then now() end where workspace_id = $1 and id = $2`,
      [ws, v.id, opts.status],
    );
    if (opts.status === 'published') await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [wf.id, v.id]);
  }
  if (opts.bindTo) {
    await adminSql(
      `insert into public.table_workflows (workspace_id, table_id, workflow_id, status_column_id)
       select $1, $2, $3, c.id from public.data_columns c where c.workspace_id = $1 and c.table_id = $2 and c.key = $4`,
      [ws, opts.bindTo.tableId, wf.id, opts.bindTo.statusColumnKey],
    );
  }
  return { id: wf.id, versionId: v.id, states, transitions };
}

/**
 * A `running` run of `wf`'s fixture version (raw row; run_no from a per-call counter, no sequence). Track K Task 12:
 * `opts` additively ties the run to a row (`table_id`/`row_id`/`status_column_id`) and its current state (by key, via
 * `wf.states`) so `transitionAccess`'s row-scope, assignee and four-eyes checks have something real to read.
 */
export async function makeRunningRunRaw(
  ws: string,
  wf: WorkflowFixture,
  opts: { tableId?: string; rowId?: string; statusColumnId?: string; stateKey?: string } = {},
): Promise<{ id: string }> {
  const currentStateId = opts.stateKey ? (wf.states[opts.stateKey] ?? null) : null;
  const [r] = await adminSql<{ id: string }>(
    `insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status, table_id, row_id, status_column_id, current_state_id)
     values ($1, (select coalesce(max(run_no), 0) + 1 from public.workflow_runs where workspace_id = $1 and workflow_id = $2), $2, $3, 'running', $4, $5, $6, $7)
     returning id`,
    [ws, wf.id, wf.versionId, opts.tableId ?? null, opts.rowId ?? null, opts.statusColumnId ?? null, currentStateId],
  );
  return r;
}

/** A `run_history` row (Track K Task 12): `kind` defaults to `'transition'`; `actorId` sets `actor_kind = 'user'`. */
export async function addRunHistoryEntry(
  ws: string,
  runId: string,
  opts: { kind?: string; transitionKey?: string; actorId?: string | null } = {},
): Promise<void> {
  await adminSql(
    `insert into public.run_history (workspace_id, run_id, kind, transition_key, actor_kind, actor_id)
     values ($1, $2, $3, $4, $5, $6)`,
    [ws, runId, opts.kind ?? 'transition', opts.transitionKey ?? null, opts.actorId ? 'user' : null, opts.actorId ?? null],
  );
}

/** A form with one draft version whose `definition` is given, via `adminSql`. A missing `schema_version` is filled with 3 (the 0002 check constraint refuses anything else). */
export async function makeFormRaw(ws: string, definition: unknown): Promise<{ id: string; versionId: string }> {
  const key = `f_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const [f] = await adminSql<{ id: string }>(`insert into public.forms (workspace_id, key, name) values ($1, $2, $2) returning id`, [ws, key]);
  const [v] = await adminSql<{ id: string }>(
    `insert into public.form_versions (workspace_id, form_id, version, definition) values ($1, $2, 1, $3::jsonb) returning id`,
    [ws, f.id, JSON.stringify({ schema_version: 3, ...(definition as object) })],
  );
  return { id: f.id, versionId: v.id };
}

/** The definition of a new, empty form (what `POST /v1/workspaces/:ws/forms` seeds its first draft with). */
export const EMPTY_FORM_DEFINITION: FormDefinition = {
  schema_version: 3,
  settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
  sections: [],
  actions: [],
};

/**
 * A form with one version 1 via `adminSql` (Track O): a draft, or, with `publish`, published and pinned as the form's
 * `published_version_id`. `definition` defaults to `EMPTY_FORM_DEFINITION`; `tableId` sets `forms.table_id`.
 */
export async function makeForm(
  ws: string,
  opts: { tableId?: string; definition?: FormDefinition; publish?: boolean } = {},
): Promise<{ formId: string; versionId: string }> {
  const key = `f_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const [f] = await adminSql<{ id: string }>(
    `insert into public.forms (workspace_id, key, name, table_id) values ($1, $2, $2, $3) returning id`,
    [ws, key, opts.tableId ?? null],
  );
  const [v] = await adminSql<{ id: string }>(
    `insert into public.form_versions (workspace_id, form_id, version, status, definition, published_at)
     values ($1, $2, 1, $3, $4::jsonb, $5) returning id`,
    [ws, f.id, opts.publish ? 'published' : 'draft', JSON.stringify(opts.definition ?? EMPTY_FORM_DEFINITION), opts.publish ? new Date().toISOString() : null],
  );
  if (opts.publish) await adminSql(`update public.forms set published_version_id = $2 where workspace_id = $1 and id = $3`, [ws, v.id, f.id]);
  return { formId: f.id, versionId: v.id };
}

/** One `integration_calls` row as stored (Track O). */
export type IntegrationCallRow = Selectable<IntegrationCalls>;

/** A connector via `adminSql` (no secret; use `PUT /v1/connectors/:id/secret` to add one). `over` overrides `ConnectorInput` fields. */
export async function makeConnector(ws: string, over: Partial<ConnectorInput> = {}): Promise<ConnectorDTO> {
  const key = over.key ?? `c_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const [r] = await adminSql<{ id: string }>(
    `insert into public.connectors (workspace_id, key, name, description, base_url, auth_type, auth_config, default_headers, timeout_ms, enabled)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10) returning id`,
    [
      ws,
      key,
      over.name ?? key,
      over.description ?? null,
      over.baseUrl ?? 'https://api.example.test/v1',
      over.authType ?? 'none',
      JSON.stringify(over.authConfig ?? {}),
      JSON.stringify(over.defaultHeaders ?? {}),
      over.timeoutMs ?? 10000,
      over.enabled ?? true,
    ],
  );
  return {
    id: r.id,
    key,
    name: over.name ?? key,
    description: over.description ?? null,
    baseUrl: over.baseUrl ?? 'https://api.example.test/v1',
    authType: over.authType ?? 'none',
    authConfig: over.authConfig ?? {},
    defaultHeaders: over.defaultHeaders ?? {},
    timeoutMs: over.timeoutMs ?? 10000,
    hasSecret: false,
    enabled: over.enabled ?? true,
  };
}

/** An operation of `connectorId` via `adminSql`; `inputSchema` is derived from `inputs` exactly as the endpoint does. */
export async function makeOperation(connectorId: string, over: Partial<OperationInput> = {}): Promise<IntegrationOperation> {
  const [c] = await adminSql<{ workspace_id: string }>(`select workspace_id from public.connectors where id = $1`, [connectorId]);
  const key = over.key ?? `op_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const op: OperationInput = {
    key,
    name: over.name ?? key,
    description: over.description ?? null,
    method: over.method ?? 'GET',
    path: over.path ?? '',
    query: over.query ?? {},
    headers: over.headers ?? {},
    body: over.body ?? null,
    inputs: over.inputs ?? [],
    outputMapping: over.outputMapping ?? {},
    outputSchema: over.outputSchema ?? null,
    successCondition: over.successCondition ?? null,
    errorMessage: over.errorMessage ?? null,
    readOnly: over.readOnly ?? false,
    idempotent: over.idempotent ?? false,
  };
  const inputSchema = deriveInputSchema(op.inputs);
  const [r] = await adminSql<{ id: string }>(
    `insert into public.connector_operations (workspace_id, connector_id, key, name, description, method, path, query, headers, body, inputs,
       input_schema, output_mapping, output_schema, success_condition, error_message, read_only, idempotent)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb, $16, $17, $18)
     returning id`,
    [
      c.workspace_id,
      connectorId,
      op.key,
      op.name,
      op.description,
      op.method,
      op.path,
      JSON.stringify(op.query),
      JSON.stringify(op.headers),
      op.body === null ? null : JSON.stringify(op.body),
      JSON.stringify(op.inputs),
      JSON.stringify(inputSchema),
      JSON.stringify(op.outputMapping),
      JSON.stringify(op.outputSchema ?? {}),
      op.successCondition === null ? null : JSON.stringify(op.successCondition),
      op.errorMessage,
      op.readOnly,
      op.idempotent,
    ],
  );
  return { id: r.id, connectorId, ...op, inputSchema };
}

/** An `integration_calls` ledger row via `adminSql` (defaults: a successful `test` call); returns its id. */
export async function makeCall(ws: string, over: Partial<IntegrationCallRow> = {}): Promise<string> {
  const [r] = await adminSql<{ id: string }>(
    `insert into public.integration_calls (workspace_id, operation_id, connector_key, operation_key, actor_id, table_id, row_id, run_id,
       context, inputs, ok, status_code, output, error, duration_ms)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13::jsonb, $14, $15) returning id`,
    [
      ws,
      over.operation_id ?? null,
      over.connector_key ?? null,
      over.operation_key ?? null,
      over.actor_id ?? null,
      over.table_id ?? null,
      over.row_id ?? null,
      over.run_id ?? null,
      over.context ?? 'test',
      over.inputs === undefined ? null : JSON.stringify(over.inputs),
      over.ok ?? true,
      over.status_code ?? 200,
      over.output === undefined ? null : JSON.stringify(over.output),
      over.error ?? null,
      over.duration_ms ?? 5,
    ],
  );
  return r.id;
}

/** Deletes every workspace this test file created through the factories (call in `afterAll` to keep reruns clean). */
export async function dropCreatedWorkspaces(): Promise<void> {
  while (created.length) {
    const id = created.pop() as string;
    await adminSql(`drop schema if exists ${dataSchemaOf(id)} cascade`);
    await adminSql(`drop role if exists wb_ws_${id.replaceAll('-', '')}`);
    await adminSql(`delete from public.workspaces where id = $1`, [id]);
  }
}

/**
 * (Track X) Sets `user`'s platform role directly (upsert into `platform_members`, tests only). The seeded `pat` (owner),
 * `quinn` (admin) and `vera` (viewer) are restored by passing their seed role again; `removePlatformMember` deletes the row
 * (refused by the last-owner trigger for the only owner).
 */
export async function makePlatformMember(user: SeedUser, role: PlatformRole): Promise<void> {
  await adminSql(
    `insert into public.platform_members (user_id, role) values ($1, $2)
     on conflict (user_id) do update set role = excluded.role`,
    [SEED.users[user], role],
  );
}

/**
 * (Track X) A live break-glass grant for `user` on `ws`, inserted directly (tests only; the API path is
 * `POST /v1/platform/workspaces/:id/access-grants`). `minutes` is the length from now (default 60), `includeHidden` the
 * hidden-columns state (default `none`). Rows go with the workspace; for a seeded workspace call `dropAccessGrants`.
 */
export async function makeAccessGrant(
  user: SeedUser,
  ws: string,
  opts: { minutes?: number; includeHidden?: 'none' | 'pending' | 'approved' | 'refused'; reason?: string } = {},
): Promise<{ id: string }> {
  const state = opts.includeHidden ?? 'none';
  const [row] = await adminSql<{ id: string }>(
    `insert into public.platform_access_grants (workspace_id, user_id, reason, expires_at, include_hidden, include_hidden_requested_at)
     values ($1, $2, $3, now() + make_interval(mins => $4::int), $5, case when $5 <> 'none' then now() end) returning id`,
    [ws, SEED.users[user], opts.reason ?? 'ticket 4711 investigation', opts.minutes ?? 60, state],
  );
  return row;
}

/** Deletes every break-glass grant so the next test starts with no live grant. */
export async function dropAccessGrants(): Promise<void> {
  await adminSql(`delete from public.platform_access_grants`);
}

export async function removePlatformMember(user: SeedUser): Promise<void> {
  await adminSql(`delete from public.platform_members where user_id = $1`, [SEED.users[user]]);
}

function expectOk(r: Response, what: string): void {
  if (r.status < 200 || r.status >= 300) throw new Error(`${what} failed: ${r.status} ${JSON.stringify(r.body)}`);
}

/** A module through `POST /v1/workspaces/:ws/modules` as `as` (Task 4; name = key). Needs a running test app. */
export async function makeModule(ws: string, user: SeedUser, key: string): Promise<ModuleDTO> {
  const r = await as(user).post(`/v1/workspaces/${ws}/modules`).send({ key, name: key });
  expectOk(r, `makeModule ${key}`);
  return r.body as ModuleDTO;
}

/**
 * A table through the API as `as`: `POST /v1/modules/:id/tables` (in `opts.moduleId`, else a fresh module), then one
 * `POST /v1/tables/:id/columns` per column, then the final `GET /v1/tables/:id`. Needs a running test app; usable
 * once Tasks 4–6 land (modules, tables, columns endpoints). `opts.memberActions`: the `member` role's table grant
 * (default view/create/edit/delete; `null` = none, the module default applies).
 */
export async function makeTable(
  ws: string,
  user: SeedUser,
  key: string,
  columns: AddColumnRequest[] = [],
  opts: { moduleId?: string; name?: string; memberActions?: TableAction[] | null } = {},
): Promise<TableDTO> {
  const moduleId = opts.moduleId ?? (await makeModule(ws, user, `m_${key}`.slice(0, 63))).id;
  const created = await as(user).post(`/v1/modules/${moduleId}/tables`).send({ key, name: opts.name ?? key });
  expectOk(created, `makeTable ${key}`);
  const tableId = (created.body as TableDTO).id;
  // K's `AccessService` gives a plain member only the module default (view + comment). A's row/column suites were
  // written against the old fallback (a member views, creates, edits and deletes every row), so the table gets that
  // grant for the `member` role unless `memberActions: null` asks for the module default only.
  if (opts.memberActions !== null) await setGrant(ws, tableId, 'member', opts.memberActions ?? ['view', 'create', 'edit', 'delete']);
  for (const col of columns) {
    const r = await as(user).post(`/v1/tables/${tableId}/columns`).send(col);
    expectOk(r, `makeTable ${key}: column ${col.key}`);
  }
  const r = await as(user).get(`/v1/tables/${tableId}`);
  expectOk(r, `makeTable ${key}: get`);
  return r.body as TableDTO;
}

/** Every column type a builder may add through `POST /v1/tables/:id/columns` (status and the system types excluded). */
export const WRITABLE_COLUMN_TYPES = [
  'text', 'long_text', 'email', 'url', 'phone', 'number', 'currency', 'date', 'datetime', 'checkbox',
  'single_select', 'multi_select', 'member', 'link', 'file', 'photo_checklist', 'location',
] as const satisfies readonly ColumnType[];
export type WritableColumnType = (typeof WRITABLE_COLUMN_TYPES)[number];

/**
 * A minimal valid `AddColumnRequest` of `type` (key = type unless given): select types get the choices `a`, `b`, `c`;
 * a link column needs `linkTableId`.
 */
export function colReq(type: WritableColumnType | 'sensitive', over: Partial<AddColumnRequest> = {}): AddColumnRequest {
  const base: AddColumnRequest = { key: type, label: type, type };
  if (type === 'single_select' || type === 'multi_select') {
    base.options = { choices: ['a', 'b', 'c'].map((v) => ({ value: v, label: v.toUpperCase() })) };
  }
  if (type === 'photo_checklist') base.options = { checklist: { groups: [{ id: 'g1', title: 'Group', shots: [{ id: 's1', label: 'Shot' }] }] } };
  if (type === 'link' && !over.linkTableId) throw new Error('colReq(link) needs linkTableId');
  return { ...base, ...over };
}

async function liveSchemaVersion(tableId: string): Promise<number> {
  const row = (await adminSql<{ v: string }>(`select schema_version v from public.data_tables where id = $1`, [tableId]))[0];
  if (!row) throw new Error(`toTableMeta: unknown table ${tableId}`);
  return Number(row.v);
}

/**
 * Builds the `TableMeta` of an API-returned `TableDTO`, the way `TableCatalog.load` would: `TableDTO` never carries
 * `physicalName` (it stays server-side), so this READS the stored `data_tables` / `data_columns` physical names
 * (system types keep their fixed name). Lets factories work with `makeRowsBulk` (and anything else keyed on
 * `TableMeta`) without a `TableCatalog`/`DbService` instance at hand.
 */
export async function toTableMeta(table: TableDTO): Promise<TableMeta> {
  const schema = dataSchemaOf(table.workspaceId);
  const physicalName = await physicalOf(adminSql, table.id);
  const stored = new Map(
    (await adminSql<{ id: string; physical_name: string }>(`select id, physical_name from public.data_columns where table_id = $1`, [table.id])).map(
      (r) => [r.id, r.physical_name],
    ),
  );
  const physicalNameOf = (c: ColumnDTO): string => {
    if (isSystemType(c.type)) return SYSTEM_PHYSICAL[c.type];
    const name = stored.get(c.id);
    if (!name) throw new Error(`toTableMeta: column ${c.id} (${c.key}) has no stored physical name`);
    return name;
  };
  const columnsByKey = new Map(table.columns.map((c) => [c.key, { ...c, physicalName: physicalNameOf(c) }]));
  return {
    table,
    schema,
    physicalName,
    columnsByKey,
    schemaVersion: await liveSchemaVersion(table.id),
    hasRowSubscribers: true,
    rowSequence: `${schema}.${sequenceName(table.id)}`,
  };
}

/** 20 `opt_<n>` choices (single_select) / 10 `tag_<n>` choices (multi_select), for `makeTableWithEveryType`. */
const SINGLE_SELECT_CHOICES = Array.from({ length: 20 }, (_, i) => ({ value: `opt_${i + 1}`, label: `Opt ${i + 1}` }));
const MULTI_SELECT_CHOICES = Array.from({ length: 10 }, (_, i) => ({ value: `tag_${i + 1}`, label: `Tag ${i + 1}` }));

/**
 * A table with every `WRITABLE_COLUMN_TYPES` column (key = type), through the API (`makeTable`). Its `link` column
 * targets a fresh table seeded with 1200 rows first (`makeRowsBulk`), so a caller can immediately `makeRowsBulk` the
 * returned table and expect `link` values to resolve. `single_select`/`multi_select` get 20/10 choices (not `colReq`'s
 * default 3) so index-design tests see realistic selectivity.
 */
export async function makeTableWithEveryType(ws: string, user: SeedUser): Promise<TableMeta> {
  const suffix = randomUUID().slice(0, 8);
  const target = await makeTable(ws, user, `link_target_${suffix}`, []);
  await makeRowsBulk(await toTableMeta(target), 1200);
  const columns = WRITABLE_COLUMN_TYPES.map((type) => {
    if (type === 'link') return colReq(type, { linkTableId: target.id });
    if (type === 'single_select') return colReq(type, { options: { choices: SINGLE_SELECT_CHOICES } });
    if (type === 'multi_select') return colReq(type, { options: { choices: MULTI_SELECT_CHOICES } });
    return colReq(type);
  });
  const table = await makeTable(ws, user, `every_type_${suffix}`, columns);
  return await toTableMeta(table);
}

/** A Knuth-style multiplicative hash of `g` (the `generate_series` counter), salted, cast to `int`. */
function hashExpr(salt: number): string {
  return `(((g * 2654435761 + ${salt}) % 2147483647))::int`;
}

type BulkColumnDTO = ColumnDTO & { physicalName: string };

/**
 * The SQL value expression for one column of `makeRowsBulk`'s `insert … select … from generate_series(1, n) g`.
 * Each column gets its own `salt` (its position) so columns do not all move in lockstep off the same hash. Every
 * distribution is deterministic in `g` and `seed` only (no `random()`), so a repeat run with the same `seed` produces
 * the same rows. `bind` appends a query parameter and returns its `$n` placeholder.
 */
function bulkValueExpr(
  c: BulkColumnDTO,
  salt: number,
  seed: number,
  bind: (v: unknown) => string,
  memberIds: readonly string[],
  linkTargets: ReadonlyMap<string, readonly string[]>,
): string {
  const h = hashExpr(seed + salt * 104729); // 104729 is prime; keeps salts well separated
  switch (c.type) {
    case 'text':
      return `('w' || (g % 50000))`;
    case 'email':
      return `('user' || g || '@x.io')`;
    case 'long_text':
      return `('long text body ' || (g % 1000))`;
    case 'url':
      return `('https://x.example/item/' || (g % 10000))`;
    case 'phone':
      return `('+1555' || lpad((g % 10000000)::text, 7, '0'))`;
    case 'number':
      return `((${h} % 100000))::numeric`;
    case 'currency':
      // right-skewed on purpose (low selectivity for a high `>` threshold): most values are small.
      return `(((${h} % 100000000)::numeric / 100))::numeric(18,2)`;
    case 'date':
      return `(date '2024-01-01' + ((${h} % 1096)))`;
    case 'datetime':
      return `(timestamptz '2024-01-01 00:00:00+00' + make_interval(days => (${h} % 1096), secs => (g % 86400)::int))`;
    case 'checkbox':
      return `((g % 10) = 0)`; // 10% true
    case 'single_select': {
      const choices = c.options?.choices ?? [];
      if (choices.length === 0) throw new Error(`makeRowsBulk: single_select column ${c.key} has no choices`);
      const p = bind(choices.map((ch) => ch.value));
      return `((${p}::text[])[(${h} % ${choices.length}) + 1])`;
    }
    case 'multi_select': {
      const choices = c.options?.choices ?? [];
      if (choices.length === 0) throw new Error(`makeRowsBulk: multi_select column ${c.key} has no choices`);
      const count = Math.min(3, choices.length);
      const p = bind(choices.map((ch) => ch.value));
      const base = `(${h} % ${choices.length})`;
      return `(array(select (${p}::text[])[((${base} + s.i) % ${choices.length}) + 1] from generate_series(0, (g % ${count})::int) as s(i)))`;
    }
    case 'member': {
      // sparse on purpose: only ~1/1000 rows land on any one member, so an equality filter stays low-selectivity
      // regardless of how many members the workspace has.
      const p = bind(memberIds);
      const idx = `(${h} % 1000)`;
      return `(case when ${idx} < ${memberIds.length} then (${p}::uuid[])[${idx} + 1] else null end)`;
    }
    case 'link': {
      const ids = linkTargets.get(c.id) ?? [];
      if (ids.length === 0) throw new Error(`makeRowsBulk: link column ${c.key} has no target rows yet (seed the target table first)`);
      const p = bind(ids);
      return `((${p}::uuid[])[(${h} % ${ids.length}) + 1])`;
    }
    case 'file':
    case 'photo_checklist':
    case 'location':
      return `null::jsonb`;
    default:
      throw new Error(`makeRowsBulk: no value generator for column type ${JSON.stringify(c.type)}`);
  }
}

/**
 * `n` rows of known-selectivity data for every live column of `meta`, inserted directly as `postgres`
 * (`session_replication_role = replica`, so `wb_row_before`/`wb_row_after` never fire): `created_by`/`updated_by` and
 * `search_text` (`private.row_search_text`) are set by this function instead, and `row_no` is left to the table's
 * sequence default. Ends with `analyze` so the planner has fresh stats. A `link` column's target table must already
 * have rows (`makeTableWithEveryType` seeds it first); `opts.seed` (default 42) makes the distribution repeatable.
 */
export async function makeRowsBulk(meta: TableMeta, n: number, opts: { seed?: number } = {}): Promise<void> {
  const seed = opts.seed ?? 42;
  const ws = meta.table.workspaceId;
  const rel = `${quoteIdent(meta.schema)}.${quoteIdent(meta.physicalName)}`;
  const cfg = rowTriggerConfig(meta);

  const memberIds = (
    await adminSql<{ user_id: string }>(
      `select user_id from public.workspace_members where workspace_id = $1 and status = 'active' order by user_id`,
      [ws],
    )
  ).map((r) => r.user_id);
  if (memberIds.length === 0) throw new Error(`makeRowsBulk: workspace ${ws} has no active members`);

  const liveCols = [...meta.columnsByKey.values()].filter((c) => !c.isSystem && !isSystemType(c.type) && c.deletedAt == null);

  const linkTargets = new Map<string, string[]>();
  for (const c of liveCols) {
    if (c.type !== 'link') continue;
    if (!c.linkTableId) throw new Error(`makeRowsBulk: link column ${c.key} has no linkTableId`);
    const targetRel = await relOf(adminSql, c.linkTableId);
    const ids = (await adminSql<{ id: string }>(`select id from ${targetRel} order by id limit 1000`)).map((r) => r.id);
    if (ids.length === 0) throw new Error(`makeRowsBulk: link target of column ${c.key} has no rows yet (seed it first)`);
    linkTargets.set(c.id, ids);
  }

  const params: unknown[] = [];
  const bind = (v: unknown): string => {
    params.push(v);
    return `$${params.length}`;
  };

  const innerSelect = liveCols.map(
    (c, i) => `  ${bulkValueExpr(c, i + 1, seed, bind, memberIds, linkTargets)} as ${quoteIdent(c.physicalName)}`,
  );
  const createdByIdx = `(${hashExpr(seed)} % ${memberIds.length})`;
  const createdByParam = bind(memberIds);
  innerSelect.push(`  (${createdByParam}::uuid[])[${createdByIdx} + 1] as created_by`);

  const nParam = bind(n);
  const cfgParam = bind(JSON.stringify(cfg));

  const insertCols = [...liveCols.map((c) => quoteIdent(c.physicalName)), 'created_by', 'updated_by', 'search_text'];
  const outerSelect = [
    ...liveCols.map((c) => `v.${quoteIdent(c.physicalName)}`),
    'v.created_by',
    'v.created_by', // updated_by = created_by: this is a fresh insert, never yet updated
    `private.row_search_text(${cfgParam}::jsonb, to_jsonb(v))`,
  ];

  const stmt = [
    `insert into ${rel} (${insertCols.join(', ')})`,
    `select ${outerSelect.join(', ')}`,
    `from (`,
    `  select`,
    innerSelect.join(',\n'),
    `  from generate_series(1, ${nParam}::bigint) as g`,
    `) v`,
  ].join('\n');

  await adminTx(async (query) => {
    await query('set local session_replication_role = replica');
    await query(stmt, params);
    await query(`analyze ${rel}`);
  });
}

/**
 * (Track D, Task 3) The graph `makeWorkflow` builds: states, transitions (by state key), emitters and timers, plus an
 * optional table binding. Access fields of a transition (`allowedRoles`, …) are K's `PUT /v1/transitions/:id/access`.
 */
export interface GraphSpec {
  key: string;
  name?: string;
  states: StateInput[];
  transitions: TransitionInput[];
  emitters?: EmitterInput[];
  timers?: StateTimerInput[];
  binding?: { tableId: string; statusColumn: { key: string; label: string }; startPolicy?: StartPolicy; restartPolicy?: RestartPolicy; startChecks?: NamedCheck[]; startEffects?: CommitEffect[] };
  /** (Task 12b) A standalone workflow's own start checks/effects (`PATCH /v1/workflow-versions/:id` before the publish). */
  version?: { startChecks?: NamedCheck[]; startEffects?: CommitEffect[] };
}

/**
 * A published workflow built through the API as `user` (needs a running test app): create (a bound spec goes through
 * `POST /v1/tables/:id/workflows`, which creates the workflow with its status column), replace the default
 * `start → done` graph with `spec`'s, then publish.
 */
export async function makeWorkflow(ws: string, user: SeedUser, spec: GraphSpec): Promise<{ workflowId: string; versionId: string }> {
  let workflow: WorkflowDTO;
  if (spec.binding) {
    const b = spec.binding;
    const bound = await as(user).post(`/v1/tables/${b.tableId}/workflows`).send({
      workflowKey: spec.key,
      workflowName: spec.name ?? spec.key,
      statusColumn: b.statusColumn,
      startPolicy: b.startPolicy ?? 'manual',
      restartPolicy: b.restartPolicy ?? 'never',
      ...(b.startChecks ? { startChecks: b.startChecks } : {}),
      ...(b.startEffects ? { startEffects: b.startEffects } : {}),
    });
    expectOk(bound, `makeWorkflow ${spec.key}: bind`);
    const got = await as(user).get(`/v1/workflows/${(bound.body as TableWorkflowDTO).workflowId}`);
    expectOk(got, `makeWorkflow ${spec.key}: get`);
    workflow = got.body as WorkflowDTO;
  } else {
    const r = await as(user).post(`/v1/workspaces/${ws}/workflows`).send({ key: spec.key, name: spec.name ?? spec.key });
    expectOk(r, `makeWorkflow ${spec.key}: create`);
    workflow = r.body as WorkflowDTO;
  }
  const versionId = (workflow.versions.find((v) => v.status === 'draft') ?? workflow.versions[0]).id;

  const graph = (await as(user).get(`/v1/workflow-versions/${versionId}`)).body as WorkflowGraphDTO;
  for (const st of graph.states) expectOk(await as(user).delete(`/v1/states/${st.id}`), `makeWorkflow ${spec.key}: clear state ${st.key}`);
  for (const st of spec.states) expectOk(await as(user).post(`/v1/workflow-versions/${versionId}/states`).send(st), `makeWorkflow ${spec.key}: state ${st.key}`);
  for (const t of spec.transitions) expectOk(await as(user).post(`/v1/workflow-versions/${versionId}/transitions`).send(t), `makeWorkflow ${spec.key}: transition ${t.key}`);
  for (const e of spec.emitters ?? []) expectOk(await as(user).post(`/v1/workflow-versions/${versionId}/emitters`).send(e), `makeWorkflow ${spec.key}: emitter`);
  for (const t of spec.timers ?? []) expectOk(await as(user).post(`/v1/workflow-versions/${versionId}/timers`).send(t), `makeWorkflow ${spec.key}: timer ${t.key}`);

  if (spec.version) expectOk(await as(user).patch(`/v1/workflow-versions/${versionId}`).send(spec.version), `makeWorkflow ${spec.key}: version start checks`);
  expectOk(await as(user).post(`/v1/workflow-versions/${versionId}/publish`), `makeWorkflow ${spec.key}: publish`);
  return { workflowId: workflow.id, versionId };
}

// Track E: Inflow test support lives in ./inflow.ts; re-exported here per 02-interfaces.md §10.
export { makeConnection, makeSync } from './inflow';

/**
 * LIM-UNPUBLISH test helper: what an unpublish to "none" leaves behind, written by SQL (the service lands in T4). The version becomes
 * `retired` (a status flip is allowed on a locked version) and the workflow's pointer, if it was this version, becomes null.
 */
export async function retireForTest(versionId: string): Promise<void> {
  await adminSql(`update public.workflows set published_version_id = null where published_version_id = $1`, [versionId]);
  await adminSql(`update public.workflow_versions set status = 'retired' where id = $1`, [versionId]);
}
