import { randomUUID } from 'node:crypto';
import {
  AccessGrantDTOSchema,
  AuditExportJobDTOSchema,
  DbRoleActionResultDTOSchema,
  PageSchema,
  PlatformAuditEntryDTOSchema,
  PlatformDeadLetterDTOSchema,
  PlatformJobDTOSchema,
  PlatformMemberDTOSchema,
  PlatformMetricsDTOSchema,
  PlatformUserDTOSchema,
  OutboxBacklogDTOSchema,
  PlatformWorkspaceDetailDTOSchema,
  WorkspaceUsageDTOSchema,
  PlatformWorkspaceSummaryDTOSchema,
  QueueStatsDTOSchema,
  QueueWorkspaceDepthDTOSchema,
  RetryJobsResultDTOSchema,
  SystemHealthDTOSchema,
  WorkspaceDbRoleDetailDTOSchema,
  WorkspaceDbRoleHealthDTOSchema,
  PlatformLimitsDTOSchema,
  WorkspaceLimitsDTOSchema,
  WorkspaceQuotasDTOSchema,
  WorkspaceStatusEnum,
  type PlatformPermissionKey,
} from '@wb/types';
import { z } from 'zod';
import { adminSql } from './db';
import { makeAccessGrant, makePlatformMember, makeWorkspace, removePlatformMember } from './factories';
import { as, type HttpMethod } from './http';
import { SEED, type SeedUser } from './tokens';

/**
 * One row per `/v1/platform` route (02 §12.4), except `GET /v1/platform/me` and the test-only `_probe` routes. Each platform
 * task appends its routes here; Task 11 owns the final "equals the registered routes" test and the table-driven matrix over it.
 */
export interface PlatformGateCase {
  method: HttpMethod;
  /** The route template as registered, e.g. `/v1/platform/members/:userId`. */
  template: string;
  permission: PlatformPermissionKey;
  mutating: boolean;
  /** The `denied.platform.<action>` suffix: the `action` of the route's `@PlatformRoute`. */
  action: string;
  path: () => string;
  /** A request body that passes validation, so a refusal can only come from the gate. */
  body?: Record<string, unknown>;
  /** Task 11: the DTO schema of the success response (`null` for an empty 204). */
  response?: z.ZodType | null;
  /** Task 11: a success writes one workspace-side `audit_log` row (and `fixture().workspaceId` names the workspace). */
  targetsWorkspace?: boolean;
  /** Task 11: the platform user who may call it successfully (default `pat`, the platform owner). */
  caller?: SeedUser;
  /**
   * Task 11: fresh state for one successful call (a new workspace, a dead job, a live grant ...), so cases never depend on
   * order. `path` and `body` replace the static ones; without a fixture the static ones are used.
   */
  fixture?: () => Promise<PlatformCaseFixture>;
}

export interface PlatformCaseFixture {
  path: string;
  body?: Record<string, unknown>;
  /** The workspace the action targets, for the workspace-side audit count. */
  workspaceId?: string;
}

const VALID = { reason: 'gate matrix check' };
const EXPORT_JOB_BODY = { from: '2020-01-01T00:00:00Z', to: '2020-01-02T00:00:00Z' };
const EXPORT_JOB_ID = '00000000-0000-4000-8000-0000000005b0';
/** A finished export of pat's with one stored part, or an unfinished one, for the routes that act on an existing job. */
async function exportJobOf(status: 'done' | 'queued'): Promise<string> {
  const id = randomUUID();
  await adminSql(
    `insert into public.platform_audit_export_jobs (id, requested_by, format, range_from, range_to, status, seq, rows, bytes, expires_at)
     values ($1, $2, 'csv', '2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z', $3, $4, 0, $5, $6)`,
    [id, SEED.users.pat, status, status === 'done' ? 1 : 0, status === 'done' ? 3 : 0, status === 'done' ? new Date(Date.now() + 86_400_000).toISOString() : null],
  );
  if (status === 'done') await adminSql(`insert into public.platform_audit_export_files (job_id, seq, requested_by, data) values ($1, 0, $2, 'id\n')`, [id, SEED.users.pat]);
  return id;
}

const BASE_CASES: PlatformGateCase[] = [
  // Task 4: platform members
  { method: 'get', template: '/v1/platform/members', permission: 'view_platform', mutating: false, action: 'members.list', path: () => '/v1/platform/members' },
  {
    method: 'get',
    template: '/v1/platform/users',
    permission: 'manage_platform_members',
    mutating: false,
    action: 'users.lookup',
    path: () => '/v1/platform/users?email=carol@example.com',
  },
  {
    method: 'put',
    template: '/v1/platform/members/:userId',
    permission: 'manage_platform_members',
    mutating: true,
    action: 'members.set',
    path: () => `/v1/platform/members/${SEED.users.dave}`,
    body: { role: 'platform_viewer', ...VALID },
  },
  {
    method: 'delete',
    template: '/v1/platform/members/:userId',
    permission: 'manage_platform_members',
    mutating: true,
    action: 'members.remove',
    path: () => `/v1/platform/members/${SEED.users.dave}`,
    body: VALID,
  },
  // Task 8: break-glass grants
  {
    method: 'post',
    template: '/v1/platform/workspaces/:id/access-grants',
    permission: 'request_break_glass',
    mutating: true,
    action: 'access_grants.create',
    path: () => `/v1/platform/workspaces/${SEED.ws.acme}/access-grants`,
    body: { reason: 'gate matrix check (ticket 1)' },
  },
  { method: 'get', template: '/v1/platform/access-grants', permission: 'view_platform', mutating: false, action: 'access_grants.list', path: () => '/v1/platform/access-grants' },
  {
    method: 'post',
    template: '/v1/platform/access-grants/:id/revoke',
    permission: 'request_break_glass',
    mutating: true,
    action: 'access_grants.revoke',
    path: () => `/v1/platform/access-grants/${SEED.users.dave}/revoke`,
    body: {},
  },
  {
    method: 'post',
    template: '/v1/platform/access-grants/:id/request-hidden',
    permission: 'request_break_glass',
    mutating: true,
    action: 'access_grants.request_hidden',
    path: () => `/v1/platform/access-grants/${SEED.users.dave}/request-hidden`,
  },
  // Task 9: jobs, queues and dead letters
  { method: 'get', template: '/v1/platform/queues', permission: 'view_platform', mutating: false, action: 'queues.list', path: () => '/v1/platform/queues' },
  {
    method: 'get',
    template: '/v1/platform/queues/:queue/workspaces',
    permission: 'view_platform',
    mutating: false,
    action: 'queues.workspaces',
    path: () => '/v1/platform/queues/wb_jobs/workspaces',
  },
  { method: 'get', template: '/v1/platform/jobs', permission: 'view_platform', mutating: false, action: 'jobs.list', path: () => '/v1/platform/jobs' },
  {
    method: 'post',
    template: '/v1/platform/jobs/retry',
    permission: 'manage_platform_jobs',
    mutating: true,
    action: 'jobs.retry',
    path: () => '/v1/platform/jobs/retry',
    body: { ids: ['0190aaaa-0000-7000-8000-0000000000ee'], reason: 'gate matrix check' },
  },
  { method: 'get', template: '/v1/platform/dlq/:queue', permission: 'view_platform', mutating: false, action: 'dlq.list', path: () => '/v1/platform/dlq/wb_dlq' },
  {
    method: 'post',
    template: '/v1/platform/dlq/:queue/:msgId/replay',
    permission: 'manage_platform_jobs',
    mutating: true,
    action: 'dlq.replay',
    path: () => '/v1/platform/dlq/wb_dlq/0190ffff-0000-7000-8000-000000000999/replay',
    body: VALID,
  },
  {
    method: 'post',
    template: '/v1/platform/dlq/:queue/:msgId/discard',
    permission: 'manage_platform_jobs',
    mutating: true,
    action: 'dlq.discard',
    path: () => '/v1/platform/dlq/wb_dlq/0190ffff-0000-7000-8000-000000000999/discard',
    body: VALID,
  },
  // Task 10: system health and metrics
  { method: 'get', template: '/v1/platform/system/health', permission: 'view_platform', mutating: false, action: 'system.health', path: () => '/v1/platform/system/health' },
  { method: 'get', template: '/v1/platform/system/metrics', permission: 'view_platform', mutating: false, action: 'system.metrics', path: () => '/v1/platform/system/metrics' },
  // Task 6: suspend, resume, quotas
  {
    method: 'post',
    template: '/v1/platform/workspaces/:id/suspend',
    permission: 'manage_platform_workspaces',
    mutating: true,
    action: 'workspaces.suspend',
    path: () => `/v1/platform/workspaces/${SEED.ws.acme}/suspend`,
    body: { reason: 'gate matrix check' },
  },
  {
    method: 'post',
    template: '/v1/platform/workspaces/:id/resume',
    permission: 'manage_platform_workspaces',
    mutating: true,
    action: 'workspaces.resume',
    path: () => `/v1/platform/workspaces/${SEED.ws.acme}/resume`,
    body: { reason: 'gate matrix check' },
  },
  {
    method: 'post',
    template: '/v1/platform/workspaces/:id/delete',
    permission: 'delete_workspaces',
    mutating: true,
    action: 'workspaces.delete',
    path: () => `/v1/platform/workspaces/${SEED.ws.acme}/delete`,
    body: { confirmSlug: 'gate-matrix', reason: 'gate matrix check' },
  },
  {
    method: 'post',
    template: '/v1/platform/workspaces/:id/restore',
    permission: 'delete_workspaces',
    mutating: true,
    action: 'workspaces.restore',
    path: () => `/v1/platform/workspaces/${SEED.ws.acme}/restore`,
    body: { reason: 'gate matrix check' },
  },
  {
    method: 'put',
    template: '/v1/platform/workspaces/:id/quotas',
    permission: 'manage_platform_workspaces',
    mutating: true,
    action: 'workspaces.quotas',
    path: () => `/v1/platform/workspaces/${SEED.ws.acme}/quotas`,
    body: { maxSyncs: 5, reason: 'gate matrix check' },
  },
  {
    method: 'get',
    template: '/v1/platform/workspaces',
    permission: 'view_platform',
    mutating: false,
    action: 'workspaces.list',
    path: () => '/v1/platform/workspaces',
  },
  {
    method: 'get',
    template: '/v1/platform/workspaces/:id',
    permission: 'view_platform',
    mutating: false,
    action: 'workspaces.get',
    path: () => `/v1/platform/workspaces/${SEED.ws.acme}`,
  },
  {
    method: 'get',
    template: '/v1/platform/workspaces/:id/usage',
    permission: 'view_platform',
    mutating: false,
    action: 'workspaces.usage',
    path: () => `/v1/platform/workspaces/${SEED.ws.acme}/usage`,
  },
  { method: 'get', template: '/v1/platform/outbox', permission: 'view_platform', mutating: false, action: 'outbox.list', path: () => '/v1/platform/outbox' },
  // Track X2: per-workspace database roles
  { method: 'get', template: '/v1/platform/db-roles', permission: 'view_platform', mutating: false, action: 'db_roles.list', path: () => '/v1/platform/db-roles' },
  {
    method: 'get',
    template: '/v1/platform/db-roles/:id',
    permission: 'view_platform',
    mutating: false,
    action: 'db_roles.get',
    path: () => `/v1/platform/db-roles/${SEED.ws.acme}`,
  },
  ...(['check', 'resync'] as const).map(
    (verb): PlatformGateCase => ({
      method: 'post',
      template: `/v1/platform/db-roles/:id/${verb}`,
      permission: 'manage_db_roles',
      mutating: true,
      action: `db_roles.${verb}`,
      path: () => `/v1/platform/db-roles/${SEED.ws.acme}/${verb}`,
      body: VALID,
    }),
  ),
  {
    method: 'post',
    template: '/v1/platform/db-roles/:id/recreate-role',
    permission: 'manage_db_roles',
    mutating: true,
    action: 'db_roles.recreate',
    path: () => `/v1/platform/db-roles/${SEED.ws.acme}/recreate-role`,
    body: { ...VALID, confirmRole: 'wb_ws_00000000000000000000000000000000' },
  },
  // SP1-04: limits viewer
  { method: 'get', template: '/v1/platform/limits', permission: 'view_platform', mutating: false, action: 'limits.get', path: () => '/v1/platform/limits' },
  {
    method: 'get',
    template: '/v1/platform/limits/workspaces/:id',
    permission: 'view_platform',
    mutating: false,
    action: 'limits.workspace',
    path: () => `/v1/platform/limits/workspaces/${SEED.ws.acme}`,
  },
  {
    method: 'get',
    template: '/v1/platform/audit',
    permission: 'view_platform',
    mutating: false,
    action: 'audit.list',
    path: () => '/v1/platform/audit',
  },
  // SP1-05: a read that writes one audit row (platform.audit.exported), like users.lookup, so it is `mutating: false` here and has its own tests (platform_audit_export.int-spec.ts)
  {
    method: 'get',
    template: '/v1/platform/audit/export',
    permission: 'view_platform',
    mutating: false,
    action: 'audit.export',
    path: () => `/v1/platform/audit/export?from=${encodeURIComponent('2020-01-01T00:00:00Z')}&to=${encodeURIComponent('2020-01-02T00:00:00Z')}`,
  },
  // SP1-05b: the background export. POST and DELETE do audit (one row each, pinned by "every event is on the platform trail" in
  // platform_audit_export_jobs.int-spec.ts), but they are open to a viewer and need state of their own, which the `mutating` matrix tests
  // (viewer must get 403, a single stateless call) cannot express. So they are `mutating: false` here, the "other reads write nothing" test
  // skips the `audit.export_jobs.` actions, and the export spec carries their audit, role and owner tests.
  { method: 'post', template: '/v1/platform/audit/export-jobs', permission: 'view_platform', mutating: false, action: 'audit.export_jobs.request', path: () => '/v1/platform/audit/export-jobs', body: EXPORT_JOB_BODY },
  { method: 'get', template: '/v1/platform/audit/export-jobs', permission: 'view_platform', mutating: false, action: 'audit.export_jobs.list', path: () => '/v1/platform/audit/export-jobs' },
  { method: 'get', template: '/v1/platform/audit/export-jobs/:id', permission: 'view_platform', mutating: false, action: 'audit.export_jobs.get', path: () => `/v1/platform/audit/export-jobs/${EXPORT_JOB_ID}` },
  { method: 'get', template: '/v1/platform/audit/export-jobs/:id/download', permission: 'view_platform', mutating: false, action: 'audit.export_jobs.download', path: () => `/v1/platform/audit/export-jobs/${EXPORT_JOB_ID}/download` },
  { method: 'delete', template: '/v1/platform/audit/export-jobs/:id', permission: 'view_platform', mutating: false, action: 'audit.export_jobs.discard', path: () => `/v1/platform/audit/export-jobs/${EXPORT_JOB_ID}` },
];

// ---------------------------------------------------------------------------------------------------------------------
// Task 11: success fixtures and response schemas, keyed by `<method> <template>`. A row without an entry fails the contract spec.

const REASON = 'matrix check ticket 11';
const LifecycleResultSchema = z.object({
  id: z.string(),
  status: WorkspaceStatusEnum,
  statusReason: z.string().nullable(),
  details: z.object({ heldJobsOverMaxAge: z.number() }).optional(),
  purgeAfter: z.string().nullable().optional(),
});

const freshWs = async (): Promise<string> => (await makeWorkspace('alice')).id;
const slugOf = async (ws: string): Promise<string> => (await adminSql<{ slug: string }>(`select slug from public.workspaces where id = $1`, [ws]))[0].slug;
const wsPath = (ws: string, verb: string): string => `/v1/platform/workspaces/${ws}/${verb}`;
const suspended = async (): Promise<string> => {
  const ws = await freshWs();
  await as('quinn').post(wsPath(ws, 'suspend')).send({ reason: REASON }).expect(200);
  return ws;
};

async function makeDeadJob(ws: string): Promise<string> {
  const [row] = await adminSql<{ id: string }>(
    `insert into public.jobs (workspace_id, kind, queue, idempotency_key, payload, status, phase, dead_reason, attempts, last_error)
     values ($1, 'invoke', 'wb_jobs', $2, '{"n":1}'::jsonb, 'dead', 'failed', 'max_attempts', 10, 'boom') returning id`,
    [ws, `pj-${randomUUID()}`],
  );
  return row.id;
}

/** A listener dead letter as the EventBus writes it: an `event_deliveries` row `dead` and the message on wb_dlq. */
async function makeDeadLetter(ws: string): Promise<string> {
  const key = `evt-${randomUUID()}`;
  await adminSql(`insert into public.event_deliveries (workspace_id, idempotency_key, subscriber, status, attempts, last_error) values ($1, $2, 'collab.follows', 'dead', 5, 'boom')`, [ws, key]);
  const dead = {
    queue: 'wb_events',
    message: { workspaceId: ws, kind: 'row.created', jobId: '', idempotencyKey: key, depth: 0, rootRunId: null, payload: {} },
    error: 'boom',
    attempts: 5,
    deadAt: new Date().toISOString(),
    reason: 'max_attempts',
    subscriber: 'collab.follows',
  };
  const [{ id }] = await adminSql<{ id: string }>(
    `insert into public.dead_letters (workspace_id, queue, source_queue, message, error, subscriber) values ($1, 'wb_dlq', 'wb_events', $2::jsonb, 'boom', 'collab.follows') returning id::text as id`,
    [ws, JSON.stringify(dead)],
  );
  return id;
}

/** Removes what the fixtures leave outside the workspaces (queue messages); workspaces go with `dropCreatedWorkspaces`. */
export async function cleanPlatformFixtures(): Promise<void> {
  await adminSql(`delete from public.dead_letters where message ->> 'idempotencyKey' like 'evt-%'`);
  await adminSql(`delete from public.queue_outbox where queue = 'wb_events' and message ->> 'idempotencyKey' like 'evt-%'`);
  await adminSql(`delete from public.platform_audit_export_jobs`);
  await makePlatformMember('quinn', 'platform_admin');
  await removePlatformMember('dave');
}

const ENRICH: Record<string, Partial<PlatformGateCase>> = {
  'get /v1/platform/members': { response: z.array(PlatformMemberDTOSchema) },
  'get /v1/platform/users': { response: z.array(PlatformUserDTOSchema) },
  'put /v1/platform/members/:userId': {
    response: PlatformMemberDTOSchema,
    fixture: async () => {
      await removePlatformMember('dave');
      return { path: `/v1/platform/members/${SEED.users.dave}`, body: { role: 'platform_viewer', reason: REASON } };
    },
  },
  'delete /v1/platform/members/:userId': {
    response: null,
    fixture: async () => {
      await makePlatformMember('dave', 'platform_viewer');
      return { path: `/v1/platform/members/${SEED.users.dave}`, body: { reason: REASON } };
    },
  },
  'post /v1/platform/workspaces/:id/access-grants': {
    response: AccessGrantDTOSchema,
    targetsWorkspace: true,
    fixture: async () => {
      const ws = await freshWs();
      return { path: wsPath(ws, 'access-grants'), body: { reason: 'matrix check (ticket 11)' }, workspaceId: ws };
    },
  },
  'get /v1/platform/access-grants': { response: PageSchema(AccessGrantDTOSchema) },
  'post /v1/platform/access-grants/:id/revoke': {
    response: AccessGrantDTOSchema,
    targetsWorkspace: true,
    fixture: async () => {
      const ws = await freshWs();
      const g = await makeAccessGrant('quinn', ws);
      return { path: `/v1/platform/access-grants/${g.id}/revoke`, body: {}, workspaceId: ws };
    },
  },
  'post /v1/platform/access-grants/:id/request-hidden': {
    response: AccessGrantDTOSchema,
    targetsWorkspace: true,
    fixture: async () => {
      const ws = await freshWs();
      const g = await makeAccessGrant('pat', ws);
      return { path: `/v1/platform/access-grants/${g.id}/request-hidden`, workspaceId: ws };
    },
  },
  'get /v1/platform/queues': { response: z.array(QueueStatsDTOSchema) },
  'get /v1/platform/queues/:queue/workspaces': { response: z.array(QueueWorkspaceDepthDTOSchema) },
  'get /v1/platform/jobs': { response: PageSchema(PlatformJobDTOSchema) },
  'post /v1/platform/jobs/retry': {
    response: RetryJobsResultDTOSchema,
    targetsWorkspace: true,
    fixture: async () => {
      const ws = await freshWs();
      return { path: '/v1/platform/jobs/retry', body: { ids: [await makeDeadJob(ws)], reason: REASON }, workspaceId: ws };
    },
  },
  'get /v1/platform/dlq/:queue': { response: PageSchema(PlatformDeadLetterDTOSchema) },
  'post /v1/platform/dlq/:queue/:msgId/replay': {
    response: null,
    targetsWorkspace: true,
    fixture: async () => {
      const ws = await freshWs();
      return { path: `/v1/platform/dlq/wb_dlq/${await makeDeadLetter(ws)}/replay`, body: { reason: REASON }, workspaceId: ws };
    },
  },
  'post /v1/platform/dlq/:queue/:msgId/discard': {
    response: null,
    targetsWorkspace: true,
    fixture: async () => {
      const ws = await freshWs();
      return { path: `/v1/platform/dlq/wb_dlq/${await makeDeadLetter(ws)}/discard`, body: { reason: REASON }, workspaceId: ws };
    },
  },
  'get /v1/platform/system/health': { response: SystemHealthDTOSchema },
  'get /v1/platform/system/metrics': { response: PlatformMetricsDTOSchema },
  'post /v1/platform/workspaces/:id/suspend': {
    response: LifecycleResultSchema,
    targetsWorkspace: true,
    fixture: async () => {
      const ws = await freshWs();
      return { path: wsPath(ws, 'suspend'), body: { reason: REASON }, workspaceId: ws };
    },
  },
  'post /v1/platform/workspaces/:id/resume': {
    response: LifecycleResultSchema,
    targetsWorkspace: true,
    fixture: async () => {
      const ws = await suspended();
      return { path: wsPath(ws, 'resume'), body: { reason: REASON }, workspaceId: ws };
    },
  },
  'post /v1/platform/workspaces/:id/delete': {
    response: LifecycleResultSchema,
    targetsWorkspace: true,
    fixture: async () => {
      const ws = await suspended();
      return { path: wsPath(ws, 'delete'), body: { confirmSlug: await slugOf(ws), reason: REASON }, workspaceId: ws };
    },
  },
  'post /v1/platform/workspaces/:id/restore': {
    response: LifecycleResultSchema,
    targetsWorkspace: true,
    fixture: async () => {
      const ws = await suspended();
      await as('pat').post(wsPath(ws, 'delete')).send({ confirmSlug: await slugOf(ws), reason: REASON }).expect(200);
      return { path: wsPath(ws, 'restore'), body: { reason: REASON }, workspaceId: ws };
    },
  },
  'put /v1/platform/workspaces/:id/quotas': {
    response: WorkspaceQuotasDTOSchema,
    targetsWorkspace: true,
    fixture: async () => {
      const ws = await freshWs();
      return { path: wsPath(ws, 'quotas'), body: { maxSyncs: 5, reason: REASON }, workspaceId: ws };
    },
  },
  'get /v1/platform/workspaces': { response: PageSchema(PlatformWorkspaceSummaryDTOSchema) },
  'get /v1/platform/workspaces/:id': { response: PlatformWorkspaceDetailDTOSchema },
  'get /v1/platform/workspaces/:id/usage': { response: WorkspaceUsageDTOSchema },
  'get /v1/platform/outbox': { response: z.array(OutboxBacklogDTOSchema) },
  'get /v1/platform/audit': { response: PageSchema(PlatformAuditEntryDTOSchema) },
  'post /v1/platform/audit/export-jobs': { response: AuditExportJobDTOSchema },
  'get /v1/platform/audit/export-jobs': { response: z.array(AuditExportJobDTOSchema) },
  'get /v1/platform/audit/export-jobs/:id': { response: AuditExportJobDTOSchema, fixture: async () => ({ path: `/v1/platform/audit/export-jobs/${await exportJobOf('done')}` }) },
  'get /v1/platform/audit/export-jobs/:id/download': { response: z.any(), fixture: async () => ({ path: `/v1/platform/audit/export-jobs/${await exportJobOf('done')}/download` }) },
  'delete /v1/platform/audit/export-jobs/:id': { response: AuditExportJobDTOSchema, fixture: async () => ({ path: `/v1/platform/audit/export-jobs/${await exportJobOf('queued')}` }) },
  'get /v1/platform/audit/export': { response: z.any() }, // a CSV body: parsed text is not JSON, the content is checked in platform_audit_export.int-spec.ts
  'get /v1/platform/limits': { response: PlatformLimitsDTOSchema },
  'get /v1/platform/limits/workspaces/:id': { response: WorkspaceLimitsDTOSchema },
  'get /v1/platform/db-roles': { response: PageSchema(WorkspaceDbRoleHealthDTOSchema) },
  'get /v1/platform/db-roles/:id': {
    response: WorkspaceDbRoleDetailDTOSchema,
    fixture: async () => ({ path: `/v1/platform/db-roles/${await freshWs()}` }),
  },
  ...Object.fromEntries(
    (['check', 'resync', 'recreate-role'] as const).map((verb): [string, Partial<PlatformGateCase>] => [
      `post /v1/platform/db-roles/:id/${verb}`,
      {
        response: DbRoleActionResultDTOSchema,
        targetsWorkspace: true,
        fixture: async () => {
          const ws = await freshWs();
          const body = verb === 'recreate-role' ? { reason: REASON, confirmRole: `wb_ws_${ws.replaceAll('-', '')}` } : { reason: REASON };
          return { path: `/v1/platform/db-roles/${ws}/${verb}`, body, workspaceId: ws };
        },
      },
    ]),
  ),
};

export const PLATFORM_GATE_CASES: PlatformGateCase[] = BASE_CASES.map((c) => ({ ...c, ...ENRICH[`${c.method} ${c.template}`] }));

/** Whether the row has its Task 11 entry (the contract spec asserts it for every row). */
export const hasCaseEnrichment = (c: PlatformGateCase): boolean => `${c.method} ${c.template}` in ENRICH;

/** The request for one successful call: the row's fixture, else its static path and body. */
export const resolveCase = async (c: PlatformGateCase): Promise<PlatformCaseFixture> => (c.fixture ? c.fixture() : { path: c.path(), body: c.body });
