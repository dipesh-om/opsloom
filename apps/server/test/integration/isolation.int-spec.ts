import { randomUUID } from 'node:crypto';
import { ErrorEnvelopeSchema, type TableDTO, type TableMeta, type TransitionAccessInput, uuidv7 } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { CircuitBreaker } from '../../src/modules/integrations/circuit-breaker';
import { StorageService } from '../../src/common/storage/storage.service';
import { signBody } from '../../src/modules/inflow/webhook/webhook-auth';
import { newInviteToken } from '../../src/modules/workspace/invite-token';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminSql } from '../support/db';
import { colReq, dataSchemaOf, dropCreatedWorkspaces, makeRunningRunRaw, makeTable, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { as, http, type HttpMethod } from '../support/http';
import { daysFromToday } from '../support/dates';
import { ensureBucket, uploadWithToken } from '../support/storage';
import { SEED } from '../support/tokens';
import { newTablePhysicalName } from '../support/physical';
import { deleteSecrets } from '../support/secrets';

// Track L (functions bindings): a fixed id (computed once, not DB-returned) so the static case body below and the
// `data_tables` row `beforeAll` inserts agree on the same table id.
const WS_A_BINDINGS_TABLE_ID = randomUUID();
// Track L Task 8: likewise — `POST /v1/workspaces/:ws/functions/run`'s body (and so `CrossTenantCase.body`, evaluated once, at
// module load, long before `beforeAll` populates `ids`) needs a fixed version id to insert a matching
// `function_versions` row under later.
const WS_A_RUN_VERSION_ID = randomUUID();

/** Ids of Acme resources the attacker (zed, Globex owner) targets. Later tracks add keys (wsTable, …). */
export interface CrossTenantIds {
  wsA: string;
  /** Track K (Task 14): a catalogue-only table/column/row and a bound published workflow/transition in Acme. */
  wsTable?: string;
  /** Track E (Task 6): a webhook sync of `wsTable`. */
  wsSync?: string;
  /** Track H (Task 4): a Razorpay payment connector (with its O connector) in Acme. */
  wsPayment?: string;
  /** Track H (Task 9): a payment request of that connector, linked to `wsTable` with one event. */
  wsPaymentRequest?: string;
  wsRun?: string;
  wsModule?: string;
  wsColumn?: string;
  wsRow?: string;
  wsWorkflow?: string;
  wsTransition?: string;
  wsInvitation?: string;
  /** Track B (Task 13): a shared saved view of `wsTable`. */
  wsView?: string;
  /** A table in Globex — zed's own workspace — used by the "wrong workspace" cases below. */
  globexTable?: string;
  /** Track P (Task 9): a comment, a registered attachment (with a real Storage object behind it) and an unread notification on `wsTable`/`wsRow`. */
  wsComment?: string;
  wsAttachment?: string;
  wsNotification?: string;
  /** A second, uploaded-but-unregistered Storage path under the Acme collab row: the register cases name it. */
  wsRegisterPath?: string;
  /** The real Acme table/row that comment, attachment and notification hang on (`wsTable` is catalogue-only). */
  wsCollabTable?: string;
  wsCollabRow?: string;
  /** Track P (Task 9): a REAL (API-created) Globex table and one of its rows, so collaboration routes under zed's own workspace reach the row lookup. */
  globexCollabTable?: string;
  globexRow?: string;
  [key: string]: string | undefined;
}

export interface CrossTenantCase {
  method: HttpMethod;
  path: (ids: CrossTenantIds) => string;
  body?: unknown;
}

/** A well-formed uuidv7 for request bodies that name a row id but never resolve it (the table 404s first). */
const DUMMY_ROW_ID = uuidv7();

/** Every workspace or entity endpoint, called from another workspace, must answer 404 not_found. Tracks append. */
export const CROSS_TENANT_CASES: CrossTenantCase[] = [
  // Wave 0
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/me` },
  { method: 'get', path: () => '/v1/workspaces/acme/me' },
  // K: GET /v1/workspaces/:ws (human decision 2026-09-28)
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}` },
  { method: 'get', path: () => '/v1/workspaces/acme' },
  // Track A: modules
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/modules` },
  { method: 'get', path: () => '/v1/workspaces/acme/modules' },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/modules`, body: { key: 'zeds', name: 'Zed' } },
  { method: 'patch', path: (i) => `/v1/modules/${i.wsModule}`, body: { name: 'Zed' } },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/modules/reorder`, body: { ids: [] } },
  { method: 'delete', path: (i) => `/v1/modules/${i.wsModule}` },
  // Track A: tables
  { method: 'post', path: (i) => `/v1/modules/${i.wsModule}/tables`, body: { key: 'zeds', name: 'Zed' } },
  { method: 'get', path: (i) => `/v1/tables/${i.wsTable}` },
  { method: 'patch', path: (i) => `/v1/tables/${i.wsTable}`, body: { name: 'Zed' } },
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/archive` },
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/purge` },
  // Track A: columns
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/columns`, body: { key: 'zeds', label: 'Zed', type: 'text' } },
  { method: 'patch', path: (i) => `/v1/columns/${i.wsColumn}`, body: { label: 'Zed' } },
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/columns/reorder`, body: { ids: [] } },
  { method: 'put', path: (i) => `/v1/columns/${i.wsColumn}/options`, body: { choices: [{ value: 'zed', label: 'Zed' }] } },
  { method: 'put', path: (i) => `/v1/columns/${i.wsColumn}/required`, body: { value: true } },
  { method: 'put', path: (i) => `/v1/columns/${i.wsColumn}/unique`, body: { value: true, dryRun: true } },
  { method: 'post', path: (i) => `/v1/columns/${i.wsColumn}/change-type`, body: { type: 'number', dryRun: true } },
  { method: 'delete', path: (i) => `/v1/columns/${i.wsColumn}` },
  // Track A: rows (Task 13)
  { method: 'get', path: (i) => `/v1/tables/${i.wsTable}/rows/${i.wsRow}` },
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/rows`, body: { values: {} } },
  { method: 'patch', path: (i) => `/v1/tables/${i.wsTable}/rows/${i.wsRow}`, body: { values: {}, expectedVersion: 1 } },
  { method: 'patch', path: (i) => `/v1/tables/${i.wsTable}/rows`, body: { rowIds: [DUMMY_ROW_ID], values: {} } },
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/rows/${i.wsRow}/archive` },
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/rows/${i.wsRow}/restore` },
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/rows/archive`, body: { rowIds: [DUMMY_ROW_ID] } },
  // Track A: files (Task 15) — `columnId` is a bare string (no uuid refine); the table 404s before it is ever read.
  {
    method: 'post',
    path: (i) => `/v1/tables/${i.wsTable}/files/upload-url`,
    body: { columnId: 'dummy', rowId: DUMMY_ROW_ID, name: 'a.txt', size: 5, mime: 'text/plain' },
  },
  // Track L (functions)
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/functions` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/functions`, body: { key: 'zed_fn', name: 'Zed' } },
  { method: 'get', path: (i) => `/v1/functions/${i.wsFunction}` },
  { method: 'post', path: (i) => `/v1/functions/${i.wsFunction}/draft` },
  {
    method: 'put',
    path: (i) => `/v1/function-versions/${i.wsFunctionVersion}`,
    body: { inputSchema: { type: 'object', 'x-wb-type': 'object' }, outputSchema: { type: 'object', 'x-wb-type': 'object' }, code: '() => ({})', tests: [] },
  },
  // Track L Task 6: test/publish on a Acme version.
  { method: 'post', path: (i) => `/v1/function-versions/${i.wsFunctionVersion}/test` },
  { method: 'post', path: (i) => `/v1/function-versions/${i.wsFunctionVersion}/publish` },
  // Track L Task 9: GET .../types on a Acme version.
  { method: 'get', path: (i) => `/v1/function-versions/${i.wsFunctionVersion}/types` },
  // Track L Task 7 (routes moved under `/v1/workspaces/:ws` by decision Q5, 2026-09-29): a rowRef naming a real Acme table.
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/functions/bindings`, body: { rowRef: { tableId: WS_A_BINDINGS_TABLE_ID, rowId: randomUUID() }, bindings: [] } },
  // Track L Task 8 (Q5): run a Acme version.
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/functions/run`, body: { versionId: WS_A_RUN_VERSION_ID, bindings: [], context: 'form' } },
  // Track O Task 7: forms library.
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/forms` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/forms`, body: { key: 'zeds_form', name: 'Zed' } },
  { method: 'get', path: (i) => `/v1/forms/${i.wsForm}` },
  { method: 'post', path: (i) => `/v1/forms/${i.wsForm}/draft` },
  { method: 'post', path: (i) => `/v1/forms/${i.wsForm}/archive` },
  { method: 'get', path: (i) => `/v1/form-versions/${i.wsFormVersion}` },
  { method: 'post', path: (i) => `/v1/form-versions/${i.wsFormVersion}/check` },
  { method: 'post', path: (i) => `/v1/form-versions/${i.wsFormVersion}/publish` },
  {
    method: 'put',
    path: (i) => `/v1/form-versions/${i.wsFormVersion}`,
    body: { definition: { schema_version: 3, settings: { store_at: null, submit_label: 'Submit', layout: 'single' }, sections: [], actions: [] } },
  },
  // Track O Task 13: connectors, operations and secrets (every entity resolves its tenant from the row)
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/connectors` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/connectors`, body: { key: 'zeds_api', name: 'Zed', description: null, baseUrl: 'https://zed.test', authType: 'none', authConfig: {}, defaultHeaders: {}, timeoutMs: 1000 } },
  { method: 'get', path: (i) => `/v1/connectors/${i.wsConnector}` },
  { method: 'patch', path: (i) => `/v1/connectors/${i.wsConnector}`, body: { name: 'Zed' } },
  { method: 'delete', path: (i) => `/v1/connectors/${i.wsConnector}` },
  { method: 'put', path: (i) => `/v1/connectors/${i.wsConnector}/secret`, body: { secret: 'zed-secret' } },
  { method: 'delete', path: (i) => `/v1/connectors/${i.wsConnector}/secret` },
  { method: 'get', path: (i) => `/v1/connectors/${i.wsConnector}/operations` },
  {
    method: 'post',
    path: (i) => `/v1/connectors/${i.wsConnector}/operations`,
    body: { key: 'zeds_op', name: 'Zed', description: null, method: 'GET', path: '', query: {}, headers: {}, body: null, inputs: [], outputMapping: {}, outputSchema: null, successCondition: null, errorMessage: null, readOnly: true, idempotent: false },
  },
  { method: 'patch', path: (i) => `/v1/operations/${i.wsOperation}`, body: { name: 'Zed' } },
  { method: 'delete', path: (i) => `/v1/operations/${i.wsOperation}` },
  // Track O Task 16: the workspace comes from the body (404, no existence leak) and the calls route from the connector
  { method: 'post', path: () => `/v1/integrations/execute`, body: { workspace_id: SEED.ws.acme, operation: 'isolation_conn.ping', inputs: {} } },
  { method: 'get', path: (i) => `/v1/connectors/${i.wsConnector}/calls` },
  // Track H Task 4: payment connectors (the workspace in the path is Acme's; zed is no member)
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/payments/connectors` },
  {
    method: 'post',
    path: (i) => `/v1/workspaces/${i.wsA}/payments/connectors`,
    body: { provider: 'razorpay', environment: 'sandbox', name: 'Zed', keyId: 'rzp_test_ZedZedZed1', secret: 'zed-secret' },
  },
  { method: 'put', path: (i) => `/v1/workspaces/${i.wsA}/payments/connectors/${i.wsPayment}/secret`, body: { secret: 'zed-secret' } },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/payments/connectors/${i.wsPayment}/webhook-secret`, body: {} },
  { method: 'delete', path: (i) => `/v1/workspaces/${i.wsA}/payments/connectors/${i.wsPayment}` },
  // Track H Task 6: imported Cashfree terminals
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/payments/terminals` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/payments/terminals/import`, body: { connectorId: '00000000-0000-4000-8000-000000000001', cfTerminalId: 'zed' } },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/payments/terminals/00000000-0000-4000-8000-000000000002/sync`, body: {} },
  { method: 'patch', path: (i) => `/v1/workspaces/${i.wsA}/payments/terminals/00000000-0000-4000-8000-000000000002`, body: { tableId: '00000000-0000-4000-8000-000000000003', rowId: '00000000-0000-4000-8000-000000000004' } },
  { method: 'delete', path: (i) => `/v1/workspaces/${i.wsA}/payments/terminals/00000000-0000-4000-8000-000000000002` },
  // Track H Task 9: payment requests, events and bindings (real request, connector and table ids)
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/payments/requests` },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/payments/requests/${i.wsPaymentRequest}` },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/payments/requests/${i.wsPaymentRequest}/events` },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/payments/connectors/${i.wsPayment}/bindings` },
  {
    method: 'put',
    path: (i) => `/v1/workspaces/${i.wsA}/payments/connectors/${i.wsPayment}/bindings/${i.wsTable}`,
    body: { columnMap: {}, statusMap: {} },
  },
];

/** `PUT /v1/transitions/:id/access` (Task 12): a valid body — irrelevant to the cross-tenant 404, TenantGuard
 * resolves and refuses before the body is ever validated, but a well-formed one keeps the case honest. */
const approveAccess: TransitionAccessInput = {
  allowedRoles: ['member'],
  condition: null,
  requireAssignee: false,
  fourEyes: null,
  escalateAfterHours: null,
  escalationRoles: [],
};

// Task 14: every K endpoint of 02-interfaces.md §3 WorkspaceModule + AccessModule, called by zed (Globex) against a
// Acme resource. GET/PATCH /v1/profile is not workspace-scoped (no tenant id to spoof); covered instead by Task
// 5's own-profile test.
CROSS_TENANT_CASES.push(
  { method: 'patch', path: (i) => `/v1/workspaces/${i.wsA}`, body: { name: 'x' } },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/transfer-ownership`, body: { userId: SEED.users.zed } },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/members` },
  { method: 'patch', path: (i) => `/v1/workspaces/${i.wsA}/members/${SEED.users.carol}`, body: { roleKeys: [] } },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/members/${SEED.users.carol}/status`, body: { status: 'suspended' } },
  { method: 'delete', path: (i) => `/v1/workspaces/${i.wsA}/members/${SEED.users.carol}` },
  // POST …/join is deliberately NOT here: it has no @TenantWorkspace() (the caller isn't a member yet, so
  // TenantGuard can't resolve/refuse it) and answers 403 domain_not_allowed instead of 404 (03-interface-resolutions
  // "Task 5"; plan Task 14 human note) — asserted separately below.
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/invitations` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/invitations`, body: { emails: ['q@example.com'], role: 'member', roleKeys: [], attributes: {} } },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/invitations/${i.wsInvitation}/revoke` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/invitations/${i.wsInvitation}/resend` },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/roles` },
  { method: 'put', path: (i) => `/v1/workspaces/${i.wsA}/roles/clerk`, body: { name: 'c', permissions: [] } },
  { method: 'delete', path: (i) => `/v1/workspaces/${i.wsA}/roles/clerk` },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/attributes` },
  { method: 'put', path: (i) => `/v1/workspaces/${i.wsA}/attributes/region`, body: { label: 'r', type: 'text', options: null, position: 0 } },
  { method: 'delete', path: (i) => `/v1/workspaces/${i.wsA}/attributes/region` },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/audit` },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/quotas` },
  { method: 'get', path: (i) => `/v1/tables/${i.wsTable}/my-access` },
  { method: 'get', path: (i) => `/v1/tables/${i.wsTable}/access` },
  { method: 'put', path: (i) => `/v1/tables/${i.wsTable}/access/member`, body: { actions: ['view'], scopes: {} } },
  { method: 'delete', path: (i) => `/v1/tables/${i.wsTable}/access/member` },
  { method: 'put', path: (i) => `/v1/tables/${i.wsTable}/column-access`, body: [] },
  { method: 'get', path: (i) => `/v1/modules/${i.wsModule}/access` },
  { method: 'put', path: (i) => `/v1/modules/${i.wsModule}/access/member`, body: { actions: ['view'], scopes: {} } },
  { method: 'get', path: (i) => `/v1/workflows/${i.wsWorkflow}/access` },
  { method: 'put', path: (i) => `/v1/workflows/${i.wsWorkflow}/access/member`, body: { canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false } },
  { method: 'put', path: (i) => `/v1/transitions/${i.wsTransition}/access`, body: approveAccess },
  { method: 'put', path: (i) => `/v1/workflows/${i.wsWorkflow}/state-locks`, body: [] },
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/explain`, body: { as: { roleKey: 'member' } } },
);

// Track D Task 14: invokers and event types. The public webhook delivery is not tenant-routed (the invoker id alone names
// the workspace and a wrong secret is 401), so it is covered in engine_invokers instead.
CROSS_TENANT_CASES.push(
  { method: 'get', path: (i) => `/v1/workflows/${i.wsWorkflow}/invokers` },
  { method: 'post', path: (i) => `/v1/workflows/${i.wsWorkflow}/invokers`, body: { kind: 'manual', mode: 'start', config: {} } },
  { method: 'patch', path: (i) => `/v1/invokers/${i.wsInvoker}`, body: { enabled: false } },
  { method: 'delete', path: (i) => `/v1/invokers/${i.wsInvoker}` },
  { method: 'post', path: (i) => `/v1/invokers/${i.wsInvoker}/secret` },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/event-types` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/event-types`, body: { key: 'zed', name: 'Zed', payloadSchema: null } },
);

// Track B Task 13: saved views.
CROSS_TENANT_CASES.push(
  { method: 'get', path: (i) => `/v1/tables/${i.wsTable}/views` },
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/views`, body: { name: 'Zed', scope: 'personal', filters: [], sort: null, search: null, columns: [] } },
  { method: 'patch', path: (i) => `/v1/views/${i.wsView}`, body: { name: 'Zed', scope: 'shared', filters: [], sort: null, search: null, columns: [] } },
  { method: 'delete', path: (i) => `/v1/views/${i.wsView}` },
  // Track B Task 8: rows list.
  { method: 'get', path: (i) => `/v1/tables/${i.wsTable}/rows` },
  // Track B Task 11: CSV export (its positive control is in query_export_search: this fixture table is catalogue-only, no physical table to read).
  { method: 'get', path: (i) => `/v1/tables/${i.wsTable}/export` },
  // Track B Tasks 9/10: facets and group counts (positive control: query_facets, this fixture table is catalogue-only).
  { method: 'get', path: (i) => `/v1/tables/${i.wsTable}/facets/${i.wsColumn}` },
  { method: 'get', path: (i) => `/v1/tables/${i.wsTable}/group-counts/${i.wsColumn}` },
  // Track B Task 12: global search (positive control: query_export_search).
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/search?q=acme` },
  // Track B Task 14: per-user table state.
  { method: 'get', path: (i) => `/v1/tables/${i.wsTable}/user-state` },
  { method: 'put', path: (i) => `/v1/tables/${i.wsTable}/user-state`, body: { filters: [], sort: null, search: null, columns: [], groupBy: null, viewId: null } },
);

// Track E Task 5: Inflow connections.
CROSS_TENANT_CASES.push(
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/inflow/connections` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/inflow/connections`, body: { connectorKey: 'csv', name: 'Zed', config: {} } },
  { method: 'patch', path: (i) => `/v1/inflow/connections/${i.wsConnection}`, body: { name: 'Zed' } },
  { method: 'delete', path: (i) => `/v1/inflow/connections/${i.wsConnection}` },
  { method: 'put', path: (i) => `/v1/inflow/connections/${i.wsConnection}/secret`, body: { secret: 'zed-secret-1' } },
  { method: 'post', path: (i) => `/v1/inflow/connections/${i.wsConnection}/test` },
  // Track H Task 1: OAuth start names the connection in the query string (the callback is public, signed state).
  { method: 'get', path: (i) => `/v1/inflow/oauth/google/start?connectionId=${i.wsConnection}` },
);

// Track E Task 6: Inflow syncs. The bodies are valid, so a 404 comes from the tenant wall, not from validation.
const ZED_SYNC_BODY = {
  connectionId: null, name: 'Zed', stream: 'endpoint', params: {}, filters: null, trigger: 'manual', scheduleCron: null,
  mapping: [], upsertKeyColumnId: null, mode: 'full', cursorField: null, onDelete: 'keep', enabled: true,
};
CROSS_TENANT_CASES.push(
  { method: 'get', path: (i) => `/v1/tables/${i.wsTable}/inflow/syncs` },
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/inflow/syncs`, body: ZED_SYNC_BODY },
  { method: 'patch', path: (i) => `/v1/inflow/syncs/${i.wsSync}`, body: { name: 'Zed' } },
  { method: 'delete', path: (i) => `/v1/inflow/syncs/${i.wsSync}` },
  { method: 'post', path: (i) => `/v1/inflow/syncs/${i.wsSync}/webhook-secret` },
  { method: 'post', path: (i) => `/v1/inflow/syncs/${i.wsSync}/run` }, // Track E Task 8 (Run now)
  { method: 'get', path: (i) => `/v1/inflow/syncs/${i.wsSync}/runs` }, // Track E Task 11
  { method: 'get', path: (i) => `/v1/inflow/runs/${i.wsRun}` },
  { method: 'post', path: (i) => `/v1/inflow/runs/${i.wsRun}/cancel` },
  // Track E Task 12: the import route names the sync in the path (a path inside the caller's own workspace would not help either)
  { method: 'post', path: (i) => `/v1/inflow/syncs/${i.wsSync}/preview`, body: { sample: [{ a: 1 }] } }, // Track E Task 14
  { method: 'post', path: (i) => `/v1/inflow/syncs/${i.wsSync}/csv`, body: { path: `${SEED.ws.acme}/00000000-0000-4000-8000-000000000000/x.csv` } },
);

// Track P Task 9: every CollabModule endpoint of 02-interfaces.md §3, called by zed (Globex) against a Acme id. The ids are the
// REAL collab fixture (API-created table and row, a comment, an uploaded attachment, a notification), so a 404 means "not yours",
// never "not there"; the positive control 'alice replays the same collaboration requests' proves the identical requests answer
// 2xx for Acme's owner. POST /v1/notifications/read has no
// workspace or entity in its route, so it has no 404 to assert: its cross-tenant case is the [security] "changes nothing" test.
CROSS_TENANT_CASES.push(
  { method: 'post', path: (i) => `/v1/tables/${i.wsCollabTable}/rows/${i.wsCollabRow}/comments`, body: { kind: 'comment', body: 'x', mentions: [] } },
  { method: 'patch', path: (i) => `/v1/comments/${i.wsComment}`, body: { body: 'x' } },
  { method: 'delete', path: (i) => `/v1/comments/${i.wsComment}` },
  { method: 'get', path: (i) => `/v1/tables/${i.wsCollabTable}/rows/${i.wsCollabRow}/comments` },
  { method: 'post', path: (i) => `/v1/tables/${i.wsCollabTable}/rows/${i.wsCollabRow}/attachments/upload-url`, body: { name: 'a.pdf', size: 1, mime: 'application/pdf' } },
  {
    method: 'post',
    path: (i) => `/v1/tables/${i.wsCollabTable}/rows/${i.wsCollabRow}/attachments`,
    body: { path: 'set-register-path', name: 'a.pdf', size: 1, mime: 'application/pdf' },
  },
  { method: 'get', path: (i) => `/v1/attachments/${i.wsAttachment}/download-url` },
  { method: 'delete', path: (i) => `/v1/attachments/${i.wsAttachment}` },
  { method: 'put', path: (i) => `/v1/tables/${i.wsCollabTable}/rows/${i.wsCollabRow}/assignees`, body: { userIds: [] } },
  { method: 'put', path: (i) => `/v1/tables/${i.wsCollabTable}/rows/${i.wsCollabRow}/follow` },
  { method: 'delete', path: (i) => `/v1/tables/${i.wsCollabTable}/rows/${i.wsCollabRow}/follow` },
  { method: 'get', path: (i) => `/v1/tables/${i.wsCollabTable}/rows/${i.wsCollabRow}/activity` },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/notifications` },
  { method: 'delete', path: (i) => `/v1/notifications/${i.wsNotification}` },
);

// Track R Task 31: every Rules route (spec §9), called by zed (Globex) against Acme. The rule and the comparison report are
// REAL (inserted below), so a 404 means "not yours", never "not there"; the positive control (the owner reaching every one
// of these routes with an exact non-404 status) is in rules-sweep.int-spec.ts. `rule_usages` and `rule_compare_reports`
// have no bare-id route (they hang off a workspace path), so there is nothing to resolve by id for them: the pgTAP file
// rules_cross_tenant.test.sql proves their wall at the table level.
CROSS_TENANT_CASES.push(
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/rules` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/rules`, body: { key: 'zed_rule', name: 'Zed', kind: 'expression' } },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/rules/${i.wsRule}` },
  { method: 'put', path: (i) => `/v1/workspaces/${i.wsA}/rules/${i.wsRule}/draft`, body: { inputs: {}, params: {}, body: 1, output: { type: 'number' }, tests: [] } },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/rules/${i.wsRule}/archive` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/rules/${i.wsRule}/draft/try`, body: { input: {}, asOf: '2026-10-02' } },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/rules/${i.wsRule}/draft/tests/run`, body: {} },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/rules/${i.wsRule}/draft/impact`, body: { inputs: [{}] } },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/rules/${i.wsRule}/usages` },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/rules/${i.wsRule}/versions/1/diff/draft` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/rules/${i.wsRule}/publish`, body: { effectiveFrom: daysFromToday(1100) } },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/rules/${i.wsRule}/versions/1/retire`, body: {} },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/rules/explain`, body: { tableId: DUMMY_ROW_ID, rowId: DUMMY_ROW_ID, columnKey: 'fuel' } },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/rules/compare?tableId=${i.wsTable}` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/rules/compare`, body: { tableId: DUMMY_ROW_ID, columnKey: 'fuel' } },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/rules/compare/${i.wsRuleReport}` },
  { method: 'put', path: (i) => `/v1/workspaces/${i.wsA}/rules/compare/${i.wsRuleReport}/notes`, body: { rowId: DUMMY_ROW_ID, note: 'zed' } },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/rules/compare/${i.wsRuleReport}/sign-off` },
  { method: 'get', path: (i) => `/v1/tables/${i.wsTable}/rules` },
);

export interface WrongWorkspaceCase {
  name: string;
  method: HttpMethod;
  path: (ids: CrossTenantIds) => string;
  body?: unknown;
  expect: { status: number; code?: string };
}

/**
 * Task 14 (plan's WRONG_WORKSPACE_CASES table): Acme ids used under zed's *own* Globex routes/tables. Unlike
 * `CROSS_TENANT_CASES` (a foreign workspace id in the route), these prove the same isolation one level down — a
 * foreign id passed as a *parameter value* inside a route zed legitimately owns.
 */
export const WRONG_WORKSPACE_CASES: WrongWorkspaceCase[] = [
  {
    name: 'member of Acme via Globex path',
    method: 'patch',
    path: () => `/v1/workspaces/globex-test/members/${SEED.users.carol}`,
    body: { roleKeys: [] },
    expect: { status: 404, code: 'not_found' },
  },
  {
    name: 'Acme invitation via Globex path',
    method: 'post',
    path: (i) => `/v1/workspaces/globex-test/invitations/${i.wsInvitation}/revoke`,
    expect: { status: 404, code: 'not_found' },
  },
  {
    name: 'transfer to a non-member',
    method: 'post',
    path: () => '/v1/workspaces/globex-test/transfer-ownership',
    body: { userId: SEED.users.alice },
    expect: { status: 422, code: 'not_active_member' },
  },
  {
    name: 'Acme column on a Globex table',
    method: 'put',
    path: (i) => `/v1/tables/${i.globexTable}/column-access`,
    body: undefined, // filled in below (needs i.wsColumn, built after this array's ids exist)
    expect: { status: 422, code: 'validation_failed' },
  },
  {
    name: 'Acme user as view-as subject',
    method: 'post',
    path: (i) => `/v1/tables/${i.globexTable}/explain`,
    body: { as: { userId: SEED.users.carol } },
    expect: { status: 404, code: 'not_found' },
  },
  {
    name: 'explain row of another tenant',
    method: 'post',
    path: (i) => `/v1/tables/${i.globexTable}/explain`,
    body: undefined, // filled in below (needs i.wsRow)
    expect: { status: 200 },
  },
  {
    // Track B Task 14: a foreign view id as the active view of zed's own table state.
    name: 'Acme view as the viewId of a Globex user state',
    method: 'put',
    path: (i) => `/v1/tables/${i.globexTable}/user-state`,
    body: undefined, // filled in below (needs i.wsView)
    expect: { status: 404, code: 'not_found' },
  },
  // Track P Task 9: collaboration routes under zed's own (real) Globex table with Acme ids / users.
  {
    name: 'Acme row on a Globex table: activity feed',
    method: 'get',
    path: (i) => `/v1/tables/${i.globexCollabTable}/rows/${i.wsCollabRow}/activity`,
    expect: { status: 404, code: 'not_found' },
  },
  {
    name: 'Acme row on a Globex table: comments list',
    method: 'get',
    path: (i) => `/v1/tables/${i.globexCollabTable}/rows/${i.wsCollabRow}/comments`,
    expect: { status: 404, code: 'not_found' },
  },
  {
    name: 'Acme row on a Globex table: new comment',
    method: 'post',
    path: (i) => `/v1/tables/${i.globexCollabTable}/rows/${i.wsCollabRow}/comments`,
    body: { kind: 'comment', body: 'x', mentions: [] },
    expect: { status: 404, code: 'not_found' },
  },
  {
    name: 'Acme row on a Globex table: follow',
    method: 'put',
    path: (i) => `/v1/tables/${i.globexCollabTable}/rows/${i.wsCollabRow}/follow`,
    expect: { status: 404, code: 'not_found' },
  },
  {
    name: 'Acme row on a Globex table: unfollow',
    method: 'delete',
    path: (i) => `/v1/tables/${i.globexCollabTable}/rows/${i.wsCollabRow}/follow`,
    expect: { status: 404, code: 'not_found' },
  },
  {
    name: 'Acme row on a Globex table: set assignees',
    method: 'put',
    path: (i) => `/v1/tables/${i.globexCollabTable}/rows/${i.wsCollabRow}/assignees`,
    body: { userIds: [] },
    expect: { status: 404, code: 'not_found' },
  },
  {
    name: 'Acme row on a Globex table: attachment upload-url',
    method: 'post',
    path: (i) => `/v1/tables/${i.globexCollabTable}/rows/${i.wsCollabRow}/attachments/upload-url`,
    body: { name: 'a.pdf', size: 1, mime: 'application/pdf' },
    expect: { status: 404, code: 'not_found' },
  },
  {
    name: 'Acme row on a Globex table: register attachment',
    method: 'post',
    path: (i) => `/v1/tables/${i.globexCollabTable}/rows/${i.wsCollabRow}/attachments`,
    body: { path: 'set-register-path', name: 'a.pdf', size: 1, mime: 'application/pdf' },
    expect: { status: 404, code: 'not_found' },
  },
  {
    name: 'mention of a Acme user in Globex',
    method: 'post',
    path: (i) => `/v1/tables/${i.globexCollabTable}/rows/${i.globexRow}/comments`,
    body: { kind: 'comment', body: 'x', mentions: [SEED.users.alice] },
    expect: { status: 422, code: 'not_active_member' },
  },
  {
    name: 'assignment of a Acme user in Globex',
    method: 'put',
    path: (i) => `/v1/tables/${i.globexCollabTable}/rows/${i.globexRow}/assignees`,
    body: { userIds: [SEED.users.alice] },
    expect: { status: 422, code: 'not_active_member' },
  },
  {
    name: 'Acme storage path registered on a Globex row',
    method: 'post',
    path: (i) => `/v1/tables/${i.globexCollabTable}/rows/${i.globexRow}/attachments`,
    body: { path: 'set-in-beforeAll', name: 'a.pdf', size: 1, mime: 'application/pdf' },
    expect: { status: 422, code: 'bad_path' },
  },
];

const COLLAB_TABLES = ['row_comments', 'row_attachments', 'row_assignees', 'row_followers', 'notifications', 'row_history'];

/**
 * Every collaboration row of Acme (workspace-wide) and of the Globex collab fixture table (scoped to its table id, so other
 * suites' Globex data cannot move it), plus audit_log rows that name any fixture id: ordered and hashed, so a cross-tenant or
 * wrong-workspace call that wrote anything changes it. zed's own 'globex control' notification is the one deliberate write.
 */
async function collabDigest(ids: CrossTenantIds): Promise<string> {
  const parts: string[] = [];
  const hash = `coalesce(md5(string_agg(x::text, '|' order by x::text)), '') || ':' || count(*)::text`;
  for (const tbl of COLLAB_TABLES) {
    const [c] = await adminSql<{ d: string }>(`select ${hash} as d from public.${tbl} x where workspace_id = $1`, [SEED.ws.acme]);
    const [g] = await adminSql<{ d: string }>(
      `select ${hash} as d from public.${tbl} x where workspace_id = $1 and table_id = $2 and ${tbl === 'notifications' ? `title <> 'globex control'` : 'true'}`,
      [SEED.ws.globex, ids.globexCollabTable],
    );
    parts.push(`acme.${tbl}=${c.d}`, `globex.${tbl}=${g.d}`);
  }
  const fixture = [ids.wsCollabTable, ids.wsCollabRow, ids.wsComment, ids.wsAttachment, ids.wsNotification, ids.globexCollabTable, ids.globexRow];
  const [a] = await adminSql<{ d: string }>(
    `select ${hash} as d from public.audit_log x where workspace_id in ($1, $2) and (target_id = any($3::text[]) or exists (select 1 from unnest($3::text[]) f where x.data::text like '%' || f || '%'))`,
    [SEED.ws.acme, SEED.ws.globex, fixture],
  );
  parts.push(`audit=${a.d}`);
  return parts.join(';');
}

describe('[security] cross-tenant access for every endpoint', () => {
  let t: TestApp;
  const ids: CrossTenantIds = { wsA: SEED.ws.acme };
  let wsTable: TableMeta;
  let globexTable: TableMeta;
  let wsWf: WorkflowFixture;
  let globexCollab: TableDTO;
  let wsCollab: TableDTO;
  let wsInvitationToken: string;
  /** Storage paths (bucket `table-files`) this suite uploaded; afterAll removes each. */
  const fixtureObjects: string[] = [];

  beforeAll(async () => {
    t = await createTestApp();

    // A catalogue-only table/column/row in Acme (interim `access-tables.ts`, 03 "Track K notes").
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
    wsTable = await makeAccessTable(SEED.ws.acme, `iso_c_${suffix}`, { note: 'text' });
    const [wsRowId] = await insertAccessRows(wsTable, [{ values: { note: 'acme row' } }]);

    // A table in Globex (zed's own workspace) for the "wrong workspace" cases.
    globexTable = await makeAccessTable(SEED.ws.globex, `iso_g_${suffix}`, { note: 'text' });

    // A published workflow + transition in Acme (not bound to any table — cross-tenant resolution doesn't need it).
    wsWf = await makeWorkflowFixture(SEED.ws.acme, {
      status: 'published',
      transitions: [{ key: 'approve', allowedRoles: ['member'] }],
    });

    // A pending Acme invitation, for an email that is neither zed's nor a real Acme member's.
    const { token, hash } = newInviteToken();
    wsInvitationToken = token;
    const [inv] = await adminSql<{ id: string }>(
      `insert into public.workspace_invitations (workspace_id, email, role, token_hash, invited_by)
       values ($1, $2, 'member', $3, $4) returning id`,
      [SEED.ws.acme, `zed-isolation-${suffix}@example.com`, hash, SEED.users.alice],
    );

    ids.wsTable = wsTable.table.id;
    ids.wsModule = wsTable.table.moduleId;
    ids.wsColumn = wsTable.columnsByKey.get('note')!.id;
    ids.wsRow = wsRowId;
    ids.wsWorkflow = wsWf.id;
    ids.wsTransition = wsWf.transitions.approve;
    // Track D Task 14: an invoker of that workflow (cascades with it)
    const [inv14] = await adminSql<{ id: string }>(
      `insert into public.invokers (workspace_id, workflow_id, kind, mode, config) values ($1, $2, 'manual', 'start', '{}'::jsonb) returning id`,
      [SEED.ws.acme, wsWf.id],
    );
    ids.wsInvoker = inv14.id;
    ids.wsInvitation = inv.id;
    const [view] = await adminSql<{ id: string }>(
      `insert into public.table_views (workspace_id, table_id, name, scope) values ($1, $2, 'Shared', 'shared') returning id`,
      [SEED.ws.acme, wsTable.table.id],
    );
    ids.wsView = view.id;
    ids.globexTable = globexTable.table.id;

    // Track P Task 9: collaboration fixture on a REAL Acme table + row (API-created, so alice's positive controls can
    // reach them): a comment, an attachment row naming a path with NO Storage object behind it, and an unread notification.
    wsCollab = await makeTable(SEED.ws.acme, 'alice', `iso_cc_${suffix}`, [colReq('text', { key: 'note' })]);
    const cr = await as('alice').post(`/v1/tables/${wsCollab.id}/rows`).send({ values: { note: 'acme collab row' } });
    if (cr.status !== 201) throw new Error(`acme collab row: ${cr.status} ${JSON.stringify(cr.body)}`);
    ids.wsCollabTable = wsCollab.id;
    ids.wsCollabRow = cr.body.id as string;
    const wsPath = `${SEED.ws.acme}/${wsCollab.id}/${cr.body.id}/${uuidv7()}-x-a.pdf`;
    const registerPath = `${SEED.ws.acme}/${wsCollab.id}/${cr.body.id}/${uuidv7()}-x-b.pdf`;
    // Real Storage objects (a registered one and an unregistered one), so download-url's 404 for zed is not just "no object".
    await ensureBucket('table-files', 26_214_400);
    const storage = t.app.get(StorageService);
    for (const path of [wsPath, registerPath]) {
      await uploadWithToken(await storage.signedUploadUrl('table-files', path, { maxBytes: 1024, mime: 'application/pdf' }), '%PDF-1.4 test', 'application/pdf');
      fixtureObjects.push(path);
    }
    ids.wsRegisterPath = registerPath;
    const cm = await as('alice').post(`/v1/tables/${wsCollab.id}/rows/${cr.body.id}/comments`).send({ kind: 'comment', body: 'acme comment', mentions: [] });
    if (cm.status !== 201) throw new Error(`acme comment: ${cm.status} ${JSON.stringify(cm.body)}`);
    const [att] = await adminSql<{ id: string }>(
      `insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size, mime, uploaded_by) values ($1, $2, $3, $4, 'a.pdf', 13, 'application/pdf', $5) returning id`,
      [SEED.ws.acme, wsCollab.id, cr.body.id, wsPath, SEED.users.alice],
    );
    const [nt] = await adminSql<{ id: string }>(
      `insert into public.notifications (workspace_id, user_id, kind, title, table_id, row_id) values ($1, $2, 'notify', 'acme secret', $3, $4) returning id`,
      [SEED.ws.acme, SEED.users.alice, wsCollab.id, cr.body.id],
    );
    ids.wsComment = cm.body.id as string;
    ids.wsAttachment = att.id;
    ids.wsNotification = nt.id;
    for (const c of [...CROSS_TENANT_CASES, ...WRONG_WORKSPACE_CASES]) {
      const b = c.body as { path?: string } | undefined;
      if (b?.path === 'set-in-beforeAll') b.path = wsPath;
      if (b?.path === 'set-register-path') b.path = registerPath;
    }
    // A real Globex table with one row (zed owns Globex): collaboration routes under his own workspace.
    globexCollab = await makeTable(SEED.ws.globex, 'zed', `iso_gc_${suffix}`, [colReq('text', { key: 'note' })]);
    const gr = await as('zed').post(`/v1/tables/${globexCollab.id}/rows`).send({ values: { note: 'globex row' } });
    if (gr.status !== 201) throw new Error(`globex row: ${gr.status} ${JSON.stringify(gr.body)}`);
    ids.globexCollabTable = globexCollab.id;
    ids.globexRow = gr.body.id as string;

    // The two WRONG_WORKSPACE_CASES whose body needs an id only available after the fixtures above exist.
    const columnCase = WRONG_WORKSPACE_CASES.find((c) => c.name === 'Acme column on a Globex table')!;
    columnCase.body = [{ columnId: ids.wsColumn, roleKey: 'member', level: 'read' }];
    const explainCase = WRONG_WORKSPACE_CASES.find((c) => c.name === 'explain row of another tenant')!;
    explainCase.body = { rowId: ids.wsRow, as: { roleKey: 'member' } };
    const stateCase = WRONG_WORKSPACE_CASES.find((c) => c.name === 'Acme view as the viewId of a Globex user state')!;
    stateCase.body = { filters: [], sort: null, search: null, columns: [], groupBy: null, viewId: ids.wsView };
    // Track L: a Acme function with a draft version
    const [fn] = await adminSql<{ id: string }>(
      `insert into public.functions (workspace_id, key, name) values ($1, $2, 'Isolation') returning id`,
      [SEED.ws.acme, `isolation_${Date.now()}`],
    );
    const [fv] = await adminSql<{ id: string }>(
      `insert into public.function_versions (workspace_id, function_id, version) values ($1, $2, 1) returning id`,
      [SEED.ws.acme, fn.id],
    );
    ids.wsFunction = fn.id;
    ids.wsFunctionVersion = fv.id;
    // Track L Task 8: a second version at the fixed id the `/v1/workspaces/:ws/functions/run` case body names (cascades with `fn`).
    // `status = 'archived'`, not the default 'draft': `fv` above already holds this function's one allowed draft
    // (`function_versions_one_draft`).
    await adminSql(`insert into public.function_versions (workspace_id, id, function_id, version, status) values ($1, $2, $3, 2, 'archived')`, [
      SEED.ws.acme,
      WS_A_RUN_VERSION_ID,
      fn.id,
    ]);

    // Track L Task 7: a real data_tables row for the bindings rowRef case above.
    const bindingsKey = `isolation_bindings_${Date.now()}`;
    const [mod] = await adminSql<{ id: string }>(
      `insert into public.modules (workspace_id, key, name) values ($1, $2, 'Isolation') returning id`,
      [SEED.ws.acme, bindingsKey],
    );
    await adminSql(
      `insert into public.data_tables (workspace_id, id, module_id, key, name, physical_name) values ($1, $2, $3, $4, 'Isolation', $5)`,
      [SEED.ws.acme, WS_A_BINDINGS_TABLE_ID, mod.id, bindingsKey, newTablePhysicalName(bindingsKey)],
    );
    ids.wsBindingsModule = mod.id;

    // Track O Task 7: a Acme form with a draft version
    const [form] = await adminSql<{ id: string }>(
      `insert into public.forms (workspace_id, key, name) values ($1, $2, 'Isolation') returning id`,
      [SEED.ws.acme, `isolation_${Date.now()}`],
    );
    const [formVersion] = await adminSql<{ id: string }>(
      `insert into public.form_versions (workspace_id, form_id, version, definition) values ($1, $2, 1, $3) returning id`,
      [SEED.ws.acme, form.id, JSON.stringify({ schema_version: 3, settings: { store_at: null, submit_label: 'Submit', layout: 'single' }, sections: [], actions: [] })],
    );
    ids.wsForm = form.id;
    ids.wsFormVersion = formVersion.id;

    // Track R Task 31: a Acme rule (draft + one report on the catalogue-only table); the report cascades with the rule
    const [rule] = await adminSql<{ id: string }>(
      `insert into public.rules (workspace_id, key, name, kind) values ($1, $2, 'Isolation', 'expression') returning id`,
      [SEED.ws.acme, `isolation_rule_${Date.now()}`],
    );
    await adminSql(
      `insert into public.rule_versions (workspace_id, rule_id, status, inputs, params, body, output, tests, content_hash) values ($1, $2, 'draft', '{}', '{}', '1', '{"type":"number"}', '[]', 'iso')`,
      [SEED.ws.acme, rule.id],
    );
    // A published version 1, so `versions/1/...` paths resolve for the owner: a 404 for zed is then the tenancy wall, not "no such version".
    await adminSql(
      `insert into public.rule_versions (workspace_id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash) values ($1, $2, 1, 'published', '2020-01-01', '{}', '{}', '1', '{"type":"number"}', '[]', 'iso1')`,
      [SEED.ws.acme, rule.id],
    );
    const [report] = await adminSql<{ id: string }>(
      `insert into public.rule_compare_reports (workspace_id, table_id, column_key, rule_id, version_no, status) values ($1, $2, 'fuel', $3, 1, 'ready') returning id`,
      [SEED.ws.acme, ids.wsTable, rule.id],
    );
    ids.wsRule = rule.id;
    ids.wsRuleReport = report.id;

    // Track O Task 13: a Acme connector with one operation
    const [conn] = await adminSql<{ id: string }>(
      `insert into public.connectors (workspace_id, key, name, base_url) values ($1, $2, 'Isolation', 'https://isolation.test') returning id`,
      [SEED.ws.acme, 'isolation_conn'],
    );
    const [oper] = await adminSql<{ id: string }>(
      `insert into public.connector_operations (workspace_id, connector_id, key, name) values ($1, $2, 'ping', 'Ping') returning id`,
      [SEED.ws.acme, conn.id],
    );
    ids.wsConnector = conn.id;
    // Track H Task 4: a Acme payment connector (its own O connector row)
    const [payConn] = await adminSql<{ id: string }>(
      `insert into public.connectors (workspace_id, key, name, base_url) values ($1, 'isolation_pay', 'Isolation pay', 'https://isolation.test') returning id`,
      [SEED.ws.acme],
    );
    await adminSql(`insert into public.payment_connectors (workspace_id, connector_id, provider, environment, config) values ($1, $2, 'razorpay', 'sandbox', '{"keyId":"rzp_test_Iso000001"}')`, [SEED.ws.acme, payConn.id]);
    ids.wsPayment = payConn.id;
    const [payReq] = await adminSql<{ id: string }>(
      `insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor, table_id, customer)
       values ($1, $2, 'iso-ref', 'wb_' || replace(gen_random_uuid()::text, '-', ''), 12300, $3, '{"email":"acme-payer@example.test"}') returning id`,
      [SEED.ws.acme, payConn.id, ids.wsTable],
    );
    ids.wsPaymentRequest = payReq.id;
    await adminSql(`insert into public.payment_events (workspace_id, connector_id, event_key, request_id, outcome, payload) values ($1, $2, 'iso-evt', $3, 'applied', '{"status":"paid"}')`, [SEED.ws.acme, payConn.id, payReq.id]);
    ids.wsOperation = oper.id;
    // Track E Task 5: a Acme Inflow connection.
    const [inflowConn] = await adminSql<{ id: string }>(
      `insert into public.inflow_connections (workspace_id, connector_key, name, config) values ($1, 'csv', 'Isolation', '{}') returning id`,
      [SEED.ws.acme],
    );
    ids.wsConnection = inflowConn.id;
    // Track E Task 6: a Acme sync on the fixture table (a webhook one, so the webhook-secret case has a real target).
    const [sync] = await adminSql<{ id: string }>(
      `insert into public.inflow_syncs (workspace_id, table_id, connection_id, name, stream, trigger, mode)
       values ($1, $2, $3, 'Isolation', 'payload', 'webhook', 'incremental') returning id`,
      [SEED.ws.acme, ids.wsTable, inflowConn.id],
    );
    ids.wsSync = sync.id;
    // Track E Task 11: a finished run of that sync (deleted with it).
    const [run] = await adminSql<{ id: string }>(
      `insert into public.inflow_runs (workspace_id, sync_id, trigger, status) values ($1, $2, 'manual', 'succeeded') returning id`,
      [SEED.ws.acme, sync.id],
    );
    ids.wsRun = run.id;
  });

  afterAll(async () => {
    // Track E: the sync references the fixture table, so it goes first.
    if (ids.wsSync) {
      await deleteSecrets(`inflow:%:webhook:${ids.wsSync}`);
      await adminSql(`delete from public.inflow_syncs where id = $1`, [ids.wsSync]);
    }
    // Physical table + catalogue rows (data_columns cascades from data_tables; data_tables/modules do not cascade
    // from each other — Task 14, cleaning up fixtures created directly in the seeded Acme/Globex workspaces).
    for (const table of [wsTable, globexTable]) {
      await adminSql(`drop table if exists "${table.schema}"."${table.physicalName}" cascade`);
      await adminSql(`delete from public.data_tables where workspace_id = $1 and id = $2`, [table.table.workspaceId, table.table.id]);
      await adminSql(`delete from public.modules where workspace_id = $1 and id = $2`, [table.table.workspaceId, table.table.moduleId]);
    }
    // Storage objects: the two fixture paths, then anything left under the fixture table's prefix (the suite leaves none).
    if (fixtureObjects.length) await t?.app.get(StorageService).remove('table-files', fixtureObjects);
    if (wsCollab) await t?.app.get(StorageService).removePrefix('table-files', `${SEED.ws.acme}/${wsCollab.id}/`);
    // Track P Task 9 (comments/attachments cascade from data_tables; notifications only detach, so delete them first)
    await adminSql(`delete from public.notifications where (workspace_id = $1 and title = 'acme secret') or (workspace_id = $2 and title = 'globex control')`, [SEED.ws.acme, SEED.ws.globex]);
    for (const [ws, tbl] of [[SEED.ws.globex, globexCollab], [SEED.ws.acme, wsCollab]] as const) {
      if (!tbl) continue;
      const [meta] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where workspace_id = $1 and id = $2`, [ws, tbl.id]);
      if (meta) await adminSql(`drop table if exists "${dataSchemaOf(ws)}"."${meta.physical_name}" cascade`);
      await adminSql(`delete from public.data_tables where workspace_id = $1 and id = $2`, [ws, tbl.id]);
      await adminSql(`delete from public.modules where workspace_id = $1 and id = $2`, [ws, tbl.moduleId]);
    }
    // workflow_versions/states/transitions cascade from workflows (workflow_id / version_id FKs, on delete cascade).
    await adminSql(`delete from public.workflows where workspace_id = $1 and id = $2`, [SEED.ws.acme, wsWf.id]);
    await adminSql(`delete from public.workspace_invitations where workspace_id = $1 and id = $2`, [SEED.ws.acme, ids.wsInvitation]);
    // Track L
    if (ids.wsFunction) await adminSql(`delete from public.functions where id = $1`, [ids.wsFunction]);
    await adminSql(`delete from public.data_tables where id = $1`, [WS_A_BINDINGS_TABLE_ID]);
    if (ids.wsBindingsModule) await adminSql(`delete from public.modules where id = $1`, [ids.wsBindingsModule]);
    // Track O (form_versions cascade from forms)
    if (ids.wsForm) await adminSql(`delete from public.forms where id = $1`, [ids.wsForm]);
    // Track R (rule_versions and rule_compare_reports cascade from rules; the positive control may have audited)
    if (ids.wsRule) await adminSql(`delete from public.rules where id = $1`, [ids.wsRule]);
    // Track O Task 13 (connector_operations cascade from connectors)
    if (ids.wsConnector) await adminSql(`delete from public.connectors where id = $1`, [ids.wsConnector]);
    if (ids.wsPayment) await adminSql(`delete from public.connectors where id = $1`, [ids.wsPayment]);
    await adminSql(`delete from public.integration_calls where workspace_id = $1 and connector_key = 'isolation_conn'`, [SEED.ws.acme]);
    await adminSql(`delete from public.circuit_breakers where workspace_id = $1 and operation_key like 'isolation_conn.%'`, [SEED.ws.acme]);
    // the positive PATCH control audited a connector_operation.updated row in the seeded workspace
    if (ids.wsOperation) await adminSql(`delete from public.audit_log where workspace_id = $1 and target_id = $2`, [SEED.ws.acme, ids.wsOperation]);
    if (ids.wsConnection) await adminSql(`delete from public.inflow_connections where id = $1`, [ids.wsConnection]);
    await t?.close();
  });

  // Task 14 review: a 404 only proves isolation if the resource behind the path is real. `alice` (Acme's owner)
  // hits a representative sample of the same paths/ids `zed` is refused on and must get a genuine 2xx — otherwise a
  // dangling route or a stale fixture id would make the cross-tenant 404s below meaningless.
  test('positive control: alice (Acme owner) gets a real 2xx on a sample of the same paths', async () => {
    const samples: { method: HttpMethod; path: string; body?: unknown }[] = [
      { method: 'get', path: `/v1/workspaces/${ids.wsA}` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/members` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/roles` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/attributes` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/audit` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/inflow/connections` },
      { method: 'get', path: `/v1/tables/${ids.wsTable}/inflow/syncs` },
      { method: 'post', path: `/v1/inflow/syncs/${ids.wsSync}/webhook-secret` },
      { method: 'get', path: `/v1/inflow/syncs/${ids.wsSync}/runs` },
      { method: 'get', path: `/v1/inflow/runs/${ids.wsRun}` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/quotas` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/rules` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/rules/${ids.wsRule}` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/rules/${ids.wsRule}/usages` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/rules/${ids.wsRule}/versions/1/diff/draft` },
      { method: 'post', path: `/v1/workspaces/${ids.wsA}/rules/${ids.wsRule}/draft/tests/run`, body: {} },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/invitations` },
      { method: 'get', path: `/v1/tables/${ids.wsTable}/my-access` },
      { method: 'get', path: `/v1/tables/${ids.wsTable}/access` },
      { method: 'get', path: `/v1/tables/${ids.wsTable}/views` },
      { method: 'get', path: `/v1/tables/${ids.wsTable}/user-state` },
      { method: 'put', path: `/v1/tables/${ids.wsTable}/user-state`, body: { filters: [], sort: null, search: null, columns: [], groupBy: null, viewId: ids.wsView } },
      { method: 'get', path: `/v1/modules/${ids.wsModule}/access` },
      { method: 'get', path: `/v1/workflows/${ids.wsWorkflow}/access` },
      { method: 'get', path: `/v1/workflows/${ids.wsWorkflow}/invokers` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/event-types` },
      { method: 'post', path: `/v1/tables/${ids.wsTable}/explain`, body: { as: { roleKey: 'member' } } },
      // Track A: metadata only. Not GET /v1/workspaces/:ws/modules (Track L's metadata-only bindings table above has
      // no physical table or system columns, which the module list's per-table access/catalog load cannot read), and
      // not GET …/rows/:rowId (the interim `makeAccessTable` physical table lives in a seeded-workspace schema wb_app
      // has no usage on); A's own suites cover the row routes' 2xx on real `makeTable` tables.
      { method: 'get', path: `/v1/tables/${ids.wsTable}` },
      // Track O Task 13: the connector and its operation are real
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/connectors` },
      { method: 'get', path: `/v1/connectors/${ids.wsConnector}` },
      { method: 'get', path: `/v1/connectors/${ids.wsConnector}/operations` },
      { method: 'get', path: `/v1/connectors/${ids.wsConnector}/calls` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/payments/connectors` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/payments/terminals` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/payments/requests` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/payments/requests/${ids.wsPaymentRequest}` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/payments/requests/${ids.wsPaymentRequest}/events` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/payments/connectors/${ids.wsPayment}/bindings` },
      { method: 'post', path: `/v1/integrations/execute`, body: { workspace_id: SEED.ws.acme, operation: 'isolation_conn.ping', inputs: {} } },
      { method: 'patch', path: `/v1/operations/${ids.wsOperation}`, body: { name: 'Ping' } },
      // Track P Task 9: the collaboration fixture ids are real — alice reads them where zed is refused below.
      { method: 'get', path: `/v1/tables/${ids.wsCollabTable}/rows/${ids.wsCollabRow}/comments` },
      { method: 'get', path: `/v1/tables/${ids.wsCollabTable}/rows/${ids.wsCollabRow}/activity` },
      { method: 'get', path: `/v1/workspaces/${ids.wsA}/notifications` },
    ];
    // Exact status for the rule diff route: v1 vs draft is a real 200 body for the owner (the path the attacks above use).
    const diffOk = await as('alice').get(`/v1/workspaces/${ids.wsA}/rules/${ids.wsRule}/versions/1/diff/draft`);
    expect(diffOk.status).toBe(200);
    for (const { method, path, body } of samples) {
      const r = await as('alice')[method](path).send((body ?? {}) as object);
      expect(r.status).toBeGreaterThanOrEqual(200);
      expect(r.status).toBeLessThan(300);
    }
  });

  // Track E Task 12: `POST /v1/inflow/csv/upload-url` names the sync in the JSON body (`@TenantFromBody`), so its case
  // needs the fixture id and lives outside the static table. A foreign, malformed or missing syncId is 404 before any
  // URL is signed; the owner gets a real signed URL scoped to `<ws>/<syncId>/` (the positive control).
  test('POST /v1/inflow/csv/upload-url: a foreign, malformed or missing syncId is 404 for zed; alice gets a URL under her own workspace', async () => {
    for (const body of [{ syncId: ids.wsSync, name: 'a.csv', size: 1 }, { syncId: 'not-a-uuid', name: 'a.csv', size: 1 }, { name: 'a.csv', size: 1 }, { syncId: [ids.wsSync], name: 'a.csv', size: 1 }]) {
      const r = await as('zed').post('/v1/inflow/csv/upload-url').send(body);
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    }
    const ok = await as('alice').post('/v1/inflow/csv/upload-url').send({ syncId: ids.wsSync, name: 'a.csv', size: 1 });
    expect(ok.status).toBe(201);
    expect((ok.body as { path: string }).path.startsWith(`${SEED.ws.acme}/${ids.wsSync}/`)).toBe(true);
  });

  // Track E Task 14: `POST /v1/inflow/infer-schema` names its workspace through `connectionId` in the body. A foreign,
  // malformed or missing id is 404 for zed (and for a caller that names none); alice gets a real schema, and a foreign
  // sync's preview is 404 for zed while alice previews her own sample.
  test('POST /v1/inflow/infer-schema and /syncs/:id/preview: zed gets 404 for acme ids; alice gets 201', async () => {
    for (const body of [{ connectionId: ids.wsConnection, sample: [{ a: 1 }] }, { connectionId: 'nope', sample: [{ a: 1 }] }, { sample: [{ a: 1 }] }]) {
      const r = await as('zed').post('/v1/inflow/infer-schema').send(body);
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    }
    const zedPreview = await as('zed').post(`/v1/inflow/syncs/${ids.wsSync}/preview`).send({ sample: [{ a: 1 }] });
    expect([zedPreview.status, zedPreview.body.code]).toEqual([404, 'not_found']);
    const ok = await as('alice').post('/v1/inflow/infer-schema').send({ connectionId: ids.wsConnection, sample: [{ a: 1 }] });
    expect(ok.status).toBe(201);
    expect(ok.body.properties.a['x-wb-type']).toBe('number');
    expect((await as('alice').post(`/v1/inflow/syncs/${ids.wsSync}/preview`).send({ sample: [{ a: 1 }] })).status).toBe(201);
  });

  // Track E Task 13: `POST /v1/inflow/webhooks/:syncId` is public, so "another workspace" is "someone without the secret".
  // The sync id alone decides the workspace: Acme's sync HAS a secret here. A signed-in member of another workspace
  // (zed), an anonymous caller and the valid secret of a DIFFERENT sync (one of zed's own) all get 401 `invalid_signature`
  // and never a write; a workspace id in the body or a header changes nothing; an unknown id is 404. The positive
  // control is Acme's own secret.
  test('POST /v1/inflow/webhooks/:syncId: zed, anonymous, another sync\'s valid secret and a body-claimed workspace get nothing; the right secret works', async () => {
    const secret = ((await as('alice').post(`/v1/inflow/syncs/${ids.wsSync}/webhook-secret`).expect(201)).body as { secret: string }).secret;
    const body = JSON.stringify({ id: 'x', workspaceId: ids.wsA });
    const sign = (b: string, s: string): string => `sha256=${signBody(Buffer.from(b), s)}`;
    // a second webhook sync with its OWN valid secret: it must not open the first
    const [sync2] = await adminSql<{ id: string }>(
      `insert into public.inflow_syncs (workspace_id, table_id, connection_id, name, stream, trigger, mode)
       values ($1, $2, $3, 'Isolation 2', 'payload', 'webhook', 'incremental') returning id`,
      [SEED.ws.acme, ids.wsTable, ids.wsConnection],
    );
    const foreignSecret = ((await as('alice').post(`/v1/inflow/syncs/${sync2.id}/webhook-secret`).expect(201)).body as { secret: string }).secret;
    try {
      for (const who of [as('zed'), null]) {
        for (const creds of [{ 'x-wb-secret': 'guess' }, { 'x-wb-signature': sign(body, foreignSecret) }, { 'x-wb-signature': sign(body, 'guess') }]) {
          const req = who ? who.post(`/v1/inflow/webhooks/${ids.wsSync}`) : http().post(`/v1/inflow/webhooks/${ids.wsSync}`);
          const r = await req.set('content-type', 'application/json').set('x-wb-workspace', ids.wsA).set(creds).send(body);
          expect([r.status, r.body.code]).toEqual([401, 'invalid_signature']);
        }
      }
      expect(await adminSql(`select 1 from public.inflow_runs where sync_id = $1 and trigger = 'webhook'`, [ids.wsSync])).toHaveLength(0);
      const unknown = await http().post('/v1/inflow/webhooks/00000000-0000-4000-8000-000000000000').set('content-type', 'application/json').send(body);
      expect([unknown.status, unknown.body.code]).toEqual([404, 'not_found']);
      // the owner's secret opens it: the route is live, so the 401s above mean something
      const bad = JSON.stringify({ not: 'mapped' });
      const ok = await http().post(`/v1/inflow/webhooks/${ids.wsSync}`).set('content-type', 'application/json').set('x-wb-signature', sign(bad, secret)).send(bad);
      expect(ok.status).toBe(202);
    } finally {
      await deleteSecrets(`inflow:%:webhook:${sync2.id}`);
      await adminSql(`delete from public.inflow_syncs where id = $1`, [sync2.id]);
    }
  });

  // Track H Task 7: `POST /v1/integrations/webhooks/:connectorId` is public. The connector id alone decides the workspace; zed, an
  // anonymous caller, a body-claimed workspace and the VALID secret of zed's own connector all get 401 `invalid_signature` and
  // store nothing. The positive control is Acme's own webhook secret. An unknown id is 404.
  test('POST /v1/integrations/webhooks/:connectorId: zed, anonymous, another connector\'s valid secret and a body-claimed workspace get nothing; the right secret works', async () => {
    const url = `/v1/integrations/webhooks/${ids.wsPayment}`;
    const secret = ((await as('alice').post(`/v1/workspaces/${ids.wsA}/payments/connectors/${ids.wsPayment}/webhook-secret`).send({}).expect(201)).body as { secret: string }).secret;
    const foreign = await as('zed').post(`/v1/workspaces/${SEED.ws.globex}/payments/connectors`).send({ provider: 'razorpay', environment: 'sandbox', name: 'Iso foreign', keyId: `rzp_test_IsoF${randomUUID().slice(0, 8)}`, secret: 'iso-api-secret' });
    expect(foreign.status).toBe(201);
    const foreignSecret = foreign.body.webhook.secret as string;
    const body = JSON.stringify({ event: 'payment_link.paid', workspaceId: ids.wsA, payload: {} });
    const sig = (b: string, s2: string): string => signBody(Buffer.from(b), s2);
    const before = await adminSql(`select 1 from public.payment_events where workspace_id = $1`, [ids.wsA]);
    try {
      for (const who of [as('zed'), null]) {
        for (const signature of [sig(body, foreignSecret), sig(body, 'guess'), 'nope']) {
          const req = who ? who.post(url) : http().post(url);
          const r = await req.set('content-type', 'application/json').set('x-wb-workspace', ids.wsA).set('x-razorpay-signature', signature).send(body);
          expect([r.status, r.body.code]).toEqual([401, 'invalid_signature']);
        }
      }
      expect(await adminSql(`select 1 from public.payment_events where workspace_id = $1`, [ids.wsA])).toHaveLength(before.length);
      const unknown = await http().post('/v1/integrations/webhooks/00000000-0000-4000-8000-000000000000').set('content-type', 'application/json').send(body);
      expect([unknown.status, unknown.body.code]).toEqual([404, 'not_found']);
      const ok = await http().post(url).set('content-type', 'application/json').set('x-razorpay-signature', sig(body, secret)).send(body);
      expect([ok.status, ok.body]).toEqual([200, { ok: true }]);
    } finally {
      await as('zed').delete(`/v1/workspaces/${SEED.ws.globex}/payments/connectors/${foreign.body.id}`);
    }
  });

  // Track H Task 9: zed under HIS OWN workspace path, naming Acme's connector, table and request: 404 on every read and write,
  // an empty list, and nothing of Acme's payer data in any body. alice reads the same ids (the 404s mean something).
  test('[integrations] payment reads and bindings: zed in his own workspace gets 404 on acme ids, empty lists, no payer data', async () => {
    const zedBase = `/v1/workspaces/${SEED.ws.globex}/payments`;
    const probes = [
      { method: 'get' as const, path: `${zedBase}/requests/${ids.wsPaymentRequest}` },
      { method: 'get' as const, path: `${zedBase}/requests/${ids.wsPaymentRequest}/events` },
      { method: 'get' as const, path: `${zedBase}/connectors/${ids.wsPayment}/bindings` },
      { method: 'put' as const, path: `${zedBase}/connectors/${ids.wsPayment}/bindings/${ids.wsTable}`, body: { columnMap: {}, statusMap: {} } },
      { method: 'put' as const, path: `${zedBase}/connectors/${ids.wsPayment}/bindings/${ids.globexTable}`, body: { columnMap: {}, statusMap: {} } },
    ];
    for (const { method, path, body } of probes) {
      const r = await as('zed')[method](path).send((body ?? {}) as object);
      expect([method, path, r.status, r.body.code]).toEqual([method, path, 404, 'not_found']);
      expect(JSON.stringify(r.body)).not.toContain('acme-payer');
    }
    const list = await as('zed').get(`${zedBase}/requests?limit=200`);
    expect([list.status, list.body.items]).toEqual([200, []]);
    expect((await as('zed').get(`${zedBase}/requests?connectorId=${ids.wsPayment}&rowId=${randomUUID()}`)).body.items).toEqual([]);
    // a Acme table cannot be bound to a connector of zed's own workspace either (the connector would be his; the table is not)
    const own = await as('zed').post(`${zedBase}/connectors`).send({ provider: 'razorpay', environment: 'sandbox', name: 'Iso zed own', keyId: `rzp_test_IsoZ${randomUUID().slice(0, 8)}`, secret: 'iso-zed-secret' });
    expect(own.status).toBe(201);
    try {
      const bind = await as('zed').put(`${zedBase}/connectors/${own.body.id}/bindings/${ids.wsTable}`).send({ columnMap: {}, statusMap: {} });
      expect([bind.status, bind.body.code]).toEqual([404, 'not_found']);
      expect(await adminSql(`select 1 from public.payment_bindings where table_id = $1`, [ids.wsTable])).toHaveLength(0);
    } finally {
      await as('zed').delete(`${zedBase}/connectors/${own.body.id}`);
    }
    const ok = await as('alice').get(`/v1/workspaces/${ids.wsA}/payments/requests/${ids.wsPaymentRequest}`);
    expect([ok.status, ok.body.id]).toEqual([200, ids.wsPaymentRequest]);
    expect(JSON.stringify(ok.body)).not.toContain('acme-payer');
    expect((await as('alice').get(`/v1/workspaces/${ids.wsA}/payments/requests/${ids.wsPaymentRequest}/events`)).body).toHaveLength(1);
  });

  test('positive control: the collaboration fixture (comment, attachment, notification) is real and visible to alice', async () => {
    const comments = await as('alice').get(`/v1/tables/${ids.wsCollabTable}/rows/${ids.wsCollabRow}/comments`);
    expect((comments.body as { id: string }[]).map((c) => c.id)).toContain(ids.wsComment);
    const inbox = await as('alice').get(`/v1/workspaces/${ids.wsA}/notifications`);
    expect((inbox.body.items as { id: string }[]).map((n) => n.id)).toContain(ids.wsNotification);
    const [att] = await adminSql<{ n: string }>(`select count(*)::text as n from public.row_attachments where workspace_id = $1 and id = $2 and deleted_at is null`, [SEED.ws.acme, ids.wsAttachment]);
    expect(att.n).toBe('1');
  });

  // The very requests CROSS_TENANT_CASES sends as zed, replayed as alice (Acme's owner) on the same ids: each must succeed,
  // otherwise zed's 404s prove nothing. The destructive ones (delete comment / attachment / notification) run on disposables.
  test('positive control: alice replays the same collaboration requests on the same ids and they succeed', async () => {
    const base = `/v1/tables/${ids.wsCollabTable}/rows/${ids.wsCollabRow}`;
    const alice = as('alice');
    const ok = async (m: HttpMethod, path: string, status: number, body?: unknown) => {
      const r = await alice[m](path).send((body ?? {}) as object);
      expect([m, path, r.status]).toEqual([m, path, status]);
      return r;
    };
    await ok('post', `${base}/comments`, 201, { kind: 'comment', body: 'x', mentions: [] });
    await ok('patch', `/v1/comments/${ids.wsComment}`, 200, { body: 'x' });
    await ok('get', `${base}/comments`, 200);
    await ok('post', `${base}/attachments/upload-url`, 201, { name: 'a.pdf', size: 1, mime: 'application/pdf' });
    const dl = await ok('get', `/v1/attachments/${ids.wsAttachment}/download-url`, 200);
    expect(typeof dl.body.url).toBe('string');
    expect(typeof dl.body.expiresAt).toBe('string');
    await ok('put', `${base}/assignees`, 200, { userIds: [] });
    await ok('put', `${base}/follow`, 204);
    await ok('delete', `${base}/follow`, 204);
    await ok('get', `${base}/activity`, 200);
    await ok('get', `/v1/workspaces/${ids.wsA}/notifications`, 200);
    // the register case names an uploaded, unregistered path under this very row
    const reg = await ok('post', `${base}/attachments`, 201, { path: ids.wsRegisterPath, name: 'b.pdf', size: 13, mime: 'application/pdf' });
    // deletes, on disposables
    await ok('delete', `/v1/attachments/${reg.body.id as string}`, 204);
    const cm = await ok('post', `${base}/comments`, 201, { kind: 'comment', body: 'disposable', mentions: [] });
    await ok('delete', `/v1/comments/${cm.body.id as string}`, 204);
    const [nt] = await adminSql<{ id: string }>(
      `insert into public.notifications (workspace_id, user_id, kind, title, table_id, row_id) values ($1, $2, 'notify', 'acme secret', $3, $4) returning id`,
      [SEED.ws.acme, SEED.users.alice, ids.wsCollabTable, ids.wsCollabRow],
    );
    await ok('delete', `/v1/notifications/${nt.id}`, 204);
  });

  let wsCollabBefore: string;
  test('snapshot of Acme collaboration data before the cross-tenant cases', async () => {
    wsCollabBefore = await collabDigest(ids);
  });

  test.each(CROSS_TENANT_CASES)('$method $path from another workspace → 404', async ({ method, path, body }) => {
    const r = await as('zed')[method](path(ids)).send((body ?? {}) as object);
    expect(r.status).toBe(404);
    expect(ErrorEnvelopeSchema.parse(r.body).code).toBe('not_found');
  });

  // POST /v1/workspaces/:ws/join has no @TenantWorkspace() (join runs before membership exists, so TenantGuard has
  // nothing to resolve against); MembersService.join answers domain_not_allowed for a workspace zed's email domain
  // doesn't match, not not_found — a deliberate deviation from the other cross-tenant cases (03-interface-resolutions
  // "Task 5"; plan Task 14 human note), asserted on its own rather than folded into CROSS_TENANT_CASES.
  test('POST /v1/workspaces/:ws/join for a workspace zed cannot join → 403 domain_not_allowed (not 404)', async () => {
    const r = await as('zed').post(`/v1/workspaces/${ids.wsA}/join`);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('domain_not_allowed');
  });

  describe('[security] functions routes are workspace-scoped (Q5, 2026-09-29)', () => {
    test('a member of two workspaces cannot use B\'s rowRef.tableId or versionId under A', async () => {
      // alice owns B (a real table, row and function made through the API) and is also a member of Acme (A).
      const b = await makeWorkspace('alice');
      try {
        const table = await makeTable(b.id, 'alice', 'iso_two_ws', [colReq('text', { key: 'name' })]);
        const row = await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { name: 'x' } });
        expect(row.status).toBe(201);
        const fn = await as('alice').post(`/v1/workspaces/${b.id}/functions`).send({ key: 'iso_two_ws', name: 'Two' });
        expect(fn.status).toBe(201);
        const draft = await as('alice').post(`/v1/functions/${fn.body.id}/draft`);
        expect(draft.status).toBeLessThan(300);
        const rowRef = { tableId: table.id, rowId: row.body.id as string };
        const runBody = { versionId: draft.body.id as string, bindings: [], context: 'form' };

        // Positive control: under B the row and the (draft) version are real and usable...
        const bindB = await as('alice').post(`/v1/workspaces/${b.id}/functions/bindings`).send({ rowRef, bindings: [{ name: 'row', kind: 'row' }] });
        expect(bindB.status).toBe(200);
        expect(bindB.body.values.row.id).toBe(rowRef.rowId);
        expect((await as('alice').post(`/v1/workspaces/${b.id}/functions/run`).send({ ...runBody, rowRef })).status).toBe(200);

        // ...and the very same bodies under A are the plain 404 of an unknown row / version.
        const bindA = await as('alice').post(`/v1/workspaces/${ids.wsA}/functions/bindings`).send({ rowRef, bindings: [{ name: 'row', kind: 'row' }] });
        expect([bindA.status, bindA.body.code]).toEqual([404, 'not_found']);
        const runA = await as('alice').post(`/v1/workspaces/${ids.wsA}/functions/run`).send(runBody);
        expect([runA.status, runA.body.code]).toEqual([404, 'not_found']);
        // An A version with B's row: the version is found in A (a draft alice may run), the row is not.
        const runRowA = await as('alice')
          .post(`/v1/workspaces/${ids.wsA}/functions/run`)
          .send({ ...runBody, versionId: ids.wsFunctionVersion!, rowRef });
        expect([runRowA.status, runRowA.body.code]).toEqual([404, 'not_found']);
      } finally {
        await dropCreatedWorkspaces();
      }
    });

    test('the old un-prefixed routes are gone', async () => {
      const r = await as('alice').post('/v1/functions/bindings').send({ bindings: [] });
      expect(r.status).toBe(404);
      const r2 = await as('alice').post('/v1/functions/run').send({ versionId: randomUUID(), bindings: [], context: 'form' });
      expect(r2.status).toBe(404);
    });
  });

  describe(`[security] Acme ids under zed's own Globex routes`, () => {
    test.each(WRONG_WORKSPACE_CASES)('$name', async ({ method, path, body, expect: exp }) => {
      const r = await as('zed')[method](path(ids)).send((body ?? {}) as object);
      expect(r.status).toBe(exp.status);
      if (r.status >= 400) ErrorEnvelopeSchema.parse(r.body);
      if (exp.code) expect(r.body.code).toBe(exp.code);
      if (exp.status === 200) {
        const viewReason = (r.body.reasons as { key: string; allowed: boolean }[]).find((x) => x.key === 'view');
        expect(viewReason?.allowed).toBe(false);
      }
    });

    test('positive control: zed can save the state of his own Globex table (the viewId is what is refused)', async () => {
      const r = await as('zed').put(`/v1/tables/${ids.globexTable}/user-state`).send({ filters: [], sort: null, search: null, columns: [], groupBy: null, viewId: null });
      expect(r.status).toBe(200);
    });

    test("invitation token of Acme cannot be accepted into Globex; preview shows Acme only to the token holder", async () => {
      // Preview is public and keyed only by the token: any holder sees Acme's own card, never Globex's.
      const preview = await http().get(`/v1/invitations/${wsInvitationToken}`);
      expect(preview.status).toBe(200);
      expect(preview.body.workspaceName).toBe('Acme Field Services');

      const globexBefore = await adminSql(`select status from public.workspace_members where workspace_id = $1 and user_id = $2`, [
        SEED.ws.globex,
        SEED.users.zed,
      ]);

      // zed's confirmed auth email doesn't match the invitation's email, so accept fails before any membership
      // is touched — it neither joins Acme nor changes zed's own Globex membership.
      const r = await as('zed').post(`/v1/invitations/${wsInvitationToken}/accept`);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('email_mismatch');

      const wsAfter = await adminSql(`select 1 from public.workspace_members where workspace_id = $1 and user_id = $2`, [SEED.ws.acme, SEED.users.zed]);
      expect(wsAfter).toHaveLength(0);
      const globexAfter = await adminSql(`select status from public.workspace_members where workspace_id = $1 and user_id = $2`, [
        SEED.ws.globex,
        SEED.users.zed,
      ]);
      expect(globexAfter).toEqual(globexBefore);
    });
  });

  describe("[security] collaboration with foreign ids under zed's own workspace", () => {
    test('Globex table route with a Acme row id → 404', async () => {
      const r = await as('zed').get(`/v1/tables/${ids.globexCollabTable}/rows/${ids.wsCollabRow}/activity`);
      expect([r.status, ErrorEnvelopeSchema.parse(r.body).code]).toEqual([404, 'not_found']);
    });

    test('mentioning or assigning a Acme user in Globex → not_active_member (422)', async () => {
      const m = await as('zed').post(`/v1/tables/${ids.globexCollabTable}/rows/${ids.globexRow}/comments`).send({ kind: 'comment', body: 'x', mentions: [SEED.users.alice] });
      expect([m.status, ErrorEnvelopeSchema.parse(m.body).code]).toEqual([422, 'not_active_member']);
      const a = await as('zed').put(`/v1/tables/${ids.globexCollabTable}/rows/${ids.globexRow}/assignees`).send({ userIds: [SEED.users.alice] });
      expect([a.status, ErrorEnvelopeSchema.parse(a.body).code]).toEqual([422, 'not_active_member']);
      // nothing was written
      const rows = await adminSql<{ n: string }>(`select (select count(*) from public.row_comments where workspace_id = $1 and row_id = $2)::text || '/' || (select count(*) from public.row_assignees where workspace_id = $1 and row_id = $2)::text as n`, [SEED.ws.globex, ids.globexRow]);
      expect(rows[0].n).toBe('0/0');
    });

    test('registering a Acme storage path on a Globex row → bad_path', async () => {
      const [{ path }] = await adminSql<{ path: string }>(`select path from public.row_attachments where workspace_id = $1 and id = $2`, [SEED.ws.acme, ids.wsAttachment]);
      const r = await as('zed').post(`/v1/tables/${ids.globexCollabTable}/rows/${ids.globexRow}/attachments`).send({ path, name: 'a.pdf', size: 1, mime: 'application/pdf' });
      expect([r.status, ErrorEnvelopeSchema.parse(r.body).code]).toEqual([422, 'bad_path']);
      const n = await adminSql(`select 1 from public.row_attachments where workspace_id = $1 and path = $2`, [SEED.ws.globex, path]);
      expect(n).toHaveLength(0);
    });

    test('marking Acme notification ids read from Globex changes nothing; his own is marked', async () => {
      const [own] = await adminSql<{ id: string }>(
        `insert into public.notifications (workspace_id, user_id, kind, title) values ($1, $2, 'notify', 'globex control') returning id`,
        [SEED.ws.globex, SEED.users.zed],
      );
      const r = await as('zed').post('/v1/notifications/read').send({ ids: [ids.wsNotification!, own.id] });
      expect(r.status).toBe(204);
      const readAt = async (id: string): Promise<unknown> => (await adminSql<{ read_at: unknown }>(`select read_at from public.notifications where id = $1`, [id]))[0]?.read_at;
      expect(await readAt(ids.wsNotification!)).toBeNull();
      expect(await readAt(own.id)).not.toBeNull();
      // { all: true } only touches zed's own inbox as well
      expect((await as('zed').post('/v1/notifications/read').send({ all: true })).status).toBe(204);
      expect(await readAt(ids.wsNotification!)).toBeNull();
    });

    test("zed's own notification inserted in Acme (where he is not a member) stays unread and cannot be deleted", async () => {
      const [odd] = await adminSql<{ id: string }>(
        `insert into public.notifications (workspace_id, user_id, kind, title, table_id, row_id) values ($1, $2, 'notify', 'acme secret', $3, $4) returning id`,
        [SEED.ws.acme, SEED.users.zed, ids.wsCollabTable, ids.wsCollabRow],
      );
      const readAt = async (): Promise<unknown> => (await adminSql<{ read_at: unknown }>(`select read_at from public.notifications where id = $1`, [odd.id]))[0]?.read_at;
      try {
        expect((await as('zed').post('/v1/notifications/read').send({ ids: [odd.id] })).status).toBe(204);
        expect(await readAt()).toBeNull();
        expect((await as('zed').post('/v1/notifications/read').send({ all: true })).status).toBe(204);
        expect(await readAt()).toBeNull();
        const del = await as('zed').delete(`/v1/notifications/${odd.id}`);
        expect([del.status, ErrorEnvelopeSchema.parse(del.body).code]).toEqual([404, 'not_found']);
        expect((await adminSql(`select 1 from public.notifications where id = $1`, [odd.id])).length).toBe(1);
      } finally {
        await adminSql(`delete from public.notifications where id = $1`, [odd.id]);
      }
    });
  });

  // Track O Task 16b: circuit_breakers has no endpoint; the tenant wall and the (workspace, operation) keying are checked directly.
  describe('[integrations] circuit breaker tenant wall', () => {
    test('a breaker opened in Globex for mock.pincode is invisible to carol and does not refuse a Acme call', async () => {
      const breaker = t.app.get(CircuitBreaker);
      const dbs = t.app.get(DbService);
      await adminSql(`delete from public.circuit_breakers where operation_key = 'mock.pincode'`);
      try {
        await adminSql(
          `insert into public.circuit_breakers (workspace_id, operation_key, state, consecutive_failures, opened_at) values ($1, 'mock.pincode', 'open', 5, now())`,
          [SEED.ws.globex],
        );
        expect(await breaker.check(SEED.ws.globex, 'mock.pincode')).toMatchObject({ allowed: false });
        expect(await breaker.check(SEED.ws.acme, 'mock.pincode')).toEqual({ allowed: true, probe: false });
        await breaker.record(SEED.ws.acme, 'mock.pincode', false); // creates carol's own Acme row
        const carol = { workspaceId: SEED.ws.acme, requestId: 'iso-breaker', actor: { kind: 'user' as const, userId: SEED.users.carol, roles: [], attributes: {} } };
        const seen = await dbs.withTenant(carol, (tx) => tx.selectFrom('circuit_breakers').select(['workspace_id', 'operation_key']).execute());
        expect(seen.filter((r) => r.workspace_id === SEED.ws.acme && r.operation_key === 'mock.pincode')).toHaveLength(1);
        expect(seen.filter((r) => r.workspace_id === SEED.ws.globex)).toHaveLength(0);
        expect((await adminSql<{ consecutive_failures: number }>(`select consecutive_failures from public.circuit_breakers where workspace_id = $1`, [SEED.ws.globex]))[0].consecutive_failures).toBe(5);
      } finally {
        await adminSql(`delete from public.circuit_breakers where operation_key = 'mock.pincode'`);
      }
    });
  });

  // Must stay the LAST block in the file: it asserts a digest over everything the blocks above did, and jest runs describe/test
  // blocks in declaration order.
  describe('[security] side effects', () => {
    test('no cross-tenant or wrong-workspace case changed Acme collaboration data', async () => {
      expect(await collabDigest(ids)).toBe(wsCollabBefore);
    });
  });
});

// Track D Task 18: every EngineModule / TransitionsModule endpoint that exists on this branch, called by zed (Globex)
// against Acme ids (workflows, versions, states, transitions, emitters, timers, bindings, runs, fire, cancel, jobs
// retry, ledgers, my-tasks, recent-runs). Expected: 404 not_found (TenantGuard resolves the owner before any body is read).
// SKIPPED because their controllers do not exist on this branch (another parallel part owns them; add cases when they land):
// invokers (incl. the secret endpoint), event types, connector-call and inflow-run ledgers.
const ENGINE_CROSS_TENANT_CASES: CrossTenantCase[] = [
  // workflows (definitions)
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/workflows` },
  { method: 'post', path: (i) => `/v1/workspaces/${i.wsA}/workflows`, body: { key: 'zed_wf', name: 'Zed' } },
  { method: 'get', path: (i) => `/v1/workflows/${i.engWorkflow}` },
  { method: 'patch', path: (i) => `/v1/workflows/${i.engWorkflow}`, body: { name: 'Zed' } },
  { method: 'post', path: (i) => `/v1/workflows/${i.engWorkflow}/draft` },
  // versions
  { method: 'get', path: (i) => `/v1/workflow-versions/${i.engDraftVersion}` },
  { method: 'patch', path: (i) => `/v1/workflow-versions/${i.engDraftVersion}`, body: { startChecks: [] } },
  { method: 'post', path: (i) => `/v1/workflow-versions/${i.engDraftVersion}/validate` },
  { method: 'post', path: (i) => `/v1/workflow-versions/${i.engDraftVersion}/publish` },
  // states
  { method: 'post', path: (i) => `/v1/workflow-versions/${i.engDraftVersion}/states`, body: { key: 'zed', name: 'Zed', kind: 'normal' } },
  { method: 'patch', path: (i) => `/v1/states/${i.engState}`, body: { name: 'Zed' } },
  { method: 'delete', path: (i) => `/v1/states/${i.engState}` },
  // transitions (definition)
  { method: 'post', path: (i) => `/v1/workflow-versions/${i.engDraftVersion}/transitions`, body: { key: 'zed', name: 'Zed', fromStateKey: 'draft', toStateKey: 'done' } },
  { method: 'patch', path: (i) => `/v1/transitions/${i.engTransition}`, body: { name: 'Zed' } },
  { method: 'delete', path: (i) => `/v1/transitions/${i.engTransition}` },
  // emitters
  {
    method: 'post',
    path: (i) => `/v1/workflow-versions/${i.engDraftVersion}/emitters`,
    body: { emitOn: 'transition', target: 'notify', config: {}, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true, transitionKey: 'go' },
  },
  { method: 'patch', path: (i) => `/v1/emitters/${i.engEmitter}`, body: { enabled: false } },
  { method: 'delete', path: (i) => `/v1/emitters/${i.engEmitter}` },
  // timers
  { method: 'post', path: (i) => `/v1/workflow-versions/${i.engDraftVersion}/timers`, body: { key: 'zt', stateKey: 'draft', afterMinutes: 5, businessHours: false, action: 'notify', transitionKey: null, roles: [] } },
  { method: 'patch', path: (i) => `/v1/timers/${i.engTimer}`, body: { afterMinutes: 6 } },
  { method: 'delete', path: (i) => `/v1/timers/${i.engTimer}` },
  // bindings
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/workflows`, body: { workflowKey: 'zed_bound', workflowName: 'Zed', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', restartPolicy: 'never' } },
  { method: 'patch', path: (i) => `/v1/table-workflows/${i.engBinding}`, body: { restartPolicy: 'when_final' } },
  // runs
  { method: 'post', path: (i) => `/v1/workflows/${i.engWorkflow}/runs`, body: { input: {} } },
  { method: 'post', path: (i) => `/v1/tables/${i.wsTable}/rows/${i.wsRow}/runs/${i.wsColumn}`, body: { input: {} } },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/runs` },
  { method: 'get', path: (i) => `/v1/runs/${i.engRun}` },
  { method: 'post', path: (i) => `/v1/runs/${i.engRun}/cancel`, body: {} },
  // transitions: available, fire
  { method: 'get', path: (i) => `/v1/runs/${i.engRun}/available-transitions` },
  { method: 'post', path: (i) => `/v1/runs/${i.engRun}/transitions/go`, body: { input: {} } },
  // ledgers and jobs
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/events` },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/jobs` },
  { method: 'post', path: (i) => `/v1/jobs/${i.engJob}/retry` },
  // tasks
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/my-tasks` },
  { method: 'get', path: (i) => `/v1/workspaces/${i.wsA}/recent-runs` },
];

describe('[security] cross-tenant access for the engine endpoints', () => {
  let t: TestApp;
  const ids: CrossTenantIds = { wsA: SEED.ws.acme };
  let table: TableMeta;
  let wf: WorkflowFixture;

  beforeAll(async () => {
    t = await createTestApp();
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
    table = await makeAccessTable(SEED.ws.acme, `iso_e_${suffix}`, { stage: 'status', note: 'text' });
    const [row] = await insertAccessRows(table, [{ values: { note: 'acme row' } }]);
    // a draft workflow (graph still editable) bound to the table, with a run, an emitter, a timer and a job
    wf = await makeWorkflowFixture(SEED.ws.acme, {
      status: 'draft',
      transitions: [{ key: 'go', allowedRoles: ['member'] }],
      bindTo: { tableId: table.table.id, statusColumnKey: 'stage' },
    });
    const run = await makeRunningRunRaw(SEED.ws.acme, wf, { stateKey: 'draft' });
    const [emitter] = await adminSql<{ id: string }>(
      `insert into public.emitters (workspace_id, version_id, emit_on, transition_id, target) values ($1, $2, 'transition', $3, 'notify') returning id`,
      [SEED.ws.acme, wf.versionId, wf.transitions.go],
    );
    const [timer] = await adminSql<{ id: string }>(
      `insert into public.state_timers (workspace_id, version_id, state_id, key, after_minutes, action) values ($1, $2, $3, 'iso_t', 5, 'notify') returning id`,
      [SEED.ws.acme, wf.versionId, wf.states.draft],
    );
    const [binding] = await adminSql<{ id: string }>(`select id from public.table_workflows where workspace_id = $1 and workflow_id = $2`, [SEED.ws.acme, wf.id]);
    const [job] = await adminSql<{ id: string }>(
      `insert into public.jobs (workspace_id, kind, queue, status, idempotency_key) values ($1, 'notify', 'wb_jobs', 'dead', $2) returning id`,
      [SEED.ws.acme, `iso-${suffix}`],
    );
    ids.wsTable = table.table.id;
    ids.wsRow = row;
    ids.wsColumn = table.columnsByKey.get('stage')!.id;
    ids.engWorkflow = wf.id;
    ids.engDraftVersion = wf.versionId;
    ids.engState = wf.states.draft;
    ids.engTransition = wf.transitions.go;
    ids.engEmitter = emitter.id;
    ids.engTimer = timer.id;
    ids.engBinding = binding.id;
    ids.engRun = run.id;
    ids.engJob = job.id;
  }, 60_000);

  afterAll(async () => {
    await adminSql(`delete from public.jobs where workspace_id = $1 and id = $2`, [SEED.ws.acme, ids.engJob]);
    await adminSql(`delete from public.workflow_runs where workspace_id = $1 and id = $2`, [SEED.ws.acme, ids.engRun]);
    await adminSql(`delete from public.table_workflows where workspace_id = $1 and id = $2`, [SEED.ws.acme, ids.engBinding]);
    await adminSql(`delete from public.workflows where workspace_id = $1 and id = $2`, [SEED.ws.acme, wf.id]);
    await adminSql(`drop table if exists "${table.schema}"."${table.physicalName}" cascade`);
    await adminSql(`delete from public.data_tables where workspace_id = $1 and id = $2`, [table.table.workspaceId, table.table.id]);
    await adminSql(`delete from public.modules where workspace_id = $1 and id = $2`, [table.table.workspaceId, table.table.moduleId]);
    await t?.close();
  });

  test('positive control: alice (Acme owner) resolves the same ids (2xx)', async () => {
    const samples = [
      `/v1/workflows/${ids.engWorkflow}`,
      `/v1/workflow-versions/${ids.engDraftVersion}`,
      `/v1/runs/${ids.engRun}`,
      `/v1/runs/${ids.engRun}/available-transitions`,
      `/v1/workspaces/${ids.wsA}/workflows`,
      `/v1/workspaces/${ids.wsA}/runs`,
      `/v1/workspaces/${ids.wsA}/events`,
      `/v1/workspaces/${ids.wsA}/jobs`,
      `/v1/workspaces/${ids.wsA}/my-tasks`,
      `/v1/workspaces/${ids.wsA}/recent-runs`,
    ];
    for (const path of samples) {
      const r = await as('alice').get(path);
      expect([path, r.status]).toEqual([path, 200]);
    }
  });

  test.each(ENGINE_CROSS_TENANT_CASES)('$method $path from another workspace → 404', async ({ method, path, body }) => {
    const r = await as('zed')[method](path(ids)).send((body ?? {}) as object);
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
  });

  test('nothing of Acme changed: the draft graph, run and job are as fixtured', async () => {
    const [counts] = await adminSql<{ states: string; transitions: string; run: string; job: string }>(
      `select (select count(*) from public.states where version_id = $1)::text as states,
              (select count(*) from public.transitions where version_id = $1)::text as transitions,
              (select status from public.workflow_runs where id = $2) as run,
              (select status from public.jobs where id = $3) as job`,
      [ids.engDraftVersion, ids.engRun, ids.engJob],
    );
    expect(counts).toEqual({ states: '2', transitions: '1', run: 'running', job: 'dead' });
  });
});

describe('[tenancy] workspaces whose slugs differ only by a trailing dash: orbit and orbit-', () => {
  let t: TestApp;
  const wsOf: { a?: string; b?: string } = {};
  const tbl: { a?: TableDTO; b?: TableDTO } = {};

  beforeAll(async () => {
    t = await createTestApp();
    // `orbit-` slugifies to the taken `orbit`, so its slug is `orbit-2` and its key candidate `orbit_2` (`data_orbit_2`)
    const a = await makeWorkspace('alice', {}, 'orbit');
    const b = await makeWorkspace('alice', {}, 'orbit-');
    wsOf.a = a.id;
    wsOf.b = b.id;
    // the same table key and the same column keys in both
    for (const [k, id, label] of [['a', a.id, 'in orbit'], ['b', b.id, 'in orbit-']] as const) {
      tbl[k] = await makeTable(id, 'alice', 'orders', [colReq('text', { key: 'note' }), colReq('number', { key: 'qty' })]);
      for (const n of [1, 2]) {
        const r = await as('alice').post(`/v1/tables/${tbl[k]!.id}/rows`).send({ values: { note: `${label} ${n}`, qty: n } });
        expect(r.status).toBe(201);
      }
    }
  }, 60_000);
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the schemas are data_orbit and data_orbit_2, each holding one orders table', async () => {
    expect(await adminSql<{ key: string; slug: string }>(`select key, slug from public.workspaces where id = any($1::uuid[]) order by key`, [[wsOf.a, wsOf.b]])).toEqual([
      { key: 'orbit', slug: 'orbit' },
      { key: 'orbit_2', slug: 'orbit-2' },
    ]);
    expect(dataSchemaOf(wsOf.a!)).toBe('data_orbit');
    expect(dataSchemaOf(wsOf.b!)).toBe('data_orbit_2');
    for (const s of ['data_orbit', 'data_orbit_2']) {
      expect((await adminSql(`select 1 from information_schema.tables where table_schema = $1 and table_name = 'orders'`, [s])).length).toBe(1);
    }
  });

  test('each workspace reads only its own rows through the API and in SQL', async () => {
    for (const [k, label] of [['a', 'in orbit'], ['b', 'in orbit-']] as const) {
      const r = await as('alice').get(`/v1/tables/${tbl[k]!.id}/rows`);
      expect(r.status).toBe(200);
      const notes = (r.body.rows as { values: { note: string } }[]).map((x) => x.values.note).sort();
      expect(notes).toEqual([`${label} 1`, `${label} 2`]);
    }
    expect(await adminSql(`select note from data_orbit.orders order by note`)).toEqual([{ note: 'in orbit 1' }, { note: 'in orbit 2' }]);
    expect(await adminSql(`select note from data_orbit_2.orders order by note`)).toEqual([{ note: 'in orbit- 1' }, { note: 'in orbit- 2' }]);
  });
});
