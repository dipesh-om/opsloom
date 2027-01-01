import { z } from 'zod';
import { ErrorCodeEnum } from './errors.ts';
import { JobDTOSchema } from './engine.ts';
import { QueueNameEnum } from './events.ts';
// WorkspaceStatusEnum and IncludeHiddenStateEnum live in workspace.ts (MeDTO uses them at module load; avoids an import cycle).
import { AuditExportFormatEnum, IncludeHiddenStateEnum, WorkspaceQuotasDTOSchema, WorkspaceStatusEnum } from './workspace.ts';

// 02-interfaces.md §12.3 (Revision 8, Track X). Platform roles and permissions are separate from the workspace
// permission catalog: GET /v1/permissions never lists them and the key sets are disjoint from PERMISSION_KEYS.

export const PLATFORM_ROLES = ['platform_owner', 'platform_admin', 'platform_viewer'] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];
export const PlatformRoleEnum = z.enum(PLATFORM_ROLES);

export const PLATFORM_PERMISSION_KEYS = [
  'view_platform', 'manage_platform_workspaces', 'delete_workspaces', 'manage_platform_jobs',
  'manage_platform_members', 'request_break_glass', 'manage_db_roles',
] as const;
export type PlatformPermissionKey = (typeof PLATFORM_PERMISSION_KEYS)[number];
export const PlatformPermissionKeyEnum = z.enum(PLATFORM_PERMISSION_KEYS);

export const PLATFORM_ROLE_PERMISSIONS: Record<PlatformRole, readonly PlatformPermissionKey[]> = {
  platform_viewer: ['view_platform'],
  platform_admin: ['view_platform', 'manage_platform_workspaces', 'manage_platform_jobs', 'request_break_glass', 'manage_db_roles'],
  platform_owner: [...PLATFORM_PERMISSION_KEYS],
};

export function platformPermissionsFor(role: PlatformRole | null): PlatformPermissionKey[] {
  return role ? [...PLATFORM_ROLE_PERMISSIONS[role]] : [];
}

/** Lowest role holding each key (derived; mirrored by private.platform_rank). */
export const PLATFORM_PERMISSION_MIN_ROLE: Record<PlatformPermissionKey, PlatformRole> = Object.fromEntries(
  PLATFORM_PERMISSION_KEYS.map((k) => [
    k,
    [...PLATFORM_ROLES].reverse().find((r) => PLATFORM_ROLE_PERMISSIONS[r].includes(k)) as PlatformRole,
  ]),
) as Record<PlatformPermissionKey, PlatformRole>;

/** Name of the per-workspace break-glass cookie. */
export const WB_BG_COOKIE = (workspaceId: string): string => `wb_bg_${workspaceId}`;

const ts = z.string();
const reason = z.string().trim().min(10).max(500);
const limit = z.coerce.number().int().min(1).max(200).optional();

export const PlatformMeDTOSchema = z.object({
  userId: z.string(),
  role: PlatformRoleEnum.nullable(),
  permissions: z.array(PlatformPermissionKeyEnum),
  mfa: z.enum(['aal1', 'aal2']),
});
export type PlatformMeDTO = z.infer<typeof PlatformMeDTOSchema>;

export const AccessGrantDTOSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  workspaceSlug: z.string(),
  userId: z.string(),
  userEmail: z.string(),
  scope: z.literal('read'),
  reason: z.string(),
  ticket: z.string().nullable(),
  createdAt: ts,
  expiresAt: ts,
  revokedAt: ts.nullable(),
  revokedBy: z.string().nullable(),
  state: z.enum(['active', 'expired', 'revoked']),
  includeHidden: IncludeHiddenStateEnum,
  includeHiddenDecidedBy: z.string().nullable(),
  includeHiddenDecidedAt: ts.nullable(),
  includeHiddenReason: z.string().nullable(),
});
export type AccessGrantDTO = z.infer<typeof AccessGrantDTOSchema>;

export const PlatformAuditEntryDTOSchema = z.object({
  id: z.string(),
  actorId: z.string().nullable(),
  actorEmail: z.string().nullable(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  workspaceSlug: z.string().nullable(),
  reason: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
  requestId: z.string(),
  createdAt: ts,
});
export type PlatformAuditEntryDTO = z.infer<typeof PlatformAuditEntryDTOSchema>;

// X2: per-workspace database roles
export const DbRoleStatusEnum = z.enum(['unknown', 'healthy', 'drifted', 'missing_role', 'error']);
export type DbRoleStatus = z.infer<typeof DbRoleStatusEnum>;

export const DbRoleProblemSchema = z.object({
  kind: z.enum(['role_missing', 'schema_owner', 'table_not_granted', 'stray_grant', 'foreign_grant', 'default_privileges']),
  object: z.string(),
  expected: z.string(),
  actual: z.string(),
});
export type DbRoleProblem = z.infer<typeof DbRoleProblemSchema>;

export const WorkspaceDbRoleHealthDTOSchema = z.object({
  workspaceId: z.string(),
  workspaceSlug: z.string(),
  roleName: z.string(),
  schemaName: z.string(),
  tableCount: z.number(),
  status: DbRoleStatusEnum,
  problems: z.array(DbRoleProblemSchema),
  checkedAt: ts.nullable(),
  repairedAt: ts.nullable(),
});
export type WorkspaceDbRoleHealthDTO = z.infer<typeof WorkspaceDbRoleHealthDTOSchema>;

export const DbRoleGrantRowDTOSchema = z.object({
  table: z.string(),
  tableId: z.string().nullable(),
  expected: z.array(z.string()),
  actual: z.array(z.string()),
  ok: z.boolean(),
});
export type DbRoleGrantRowDTO = z.infer<typeof DbRoleGrantRowDTOSchema>;

export const WorkspaceDbRoleDetailDTOSchema = WorkspaceDbRoleHealthDTOSchema.extend({
  grants: z.array(DbRoleGrantRowDTOSchema),
  recentAudit: z.array(PlatformAuditEntryDTOSchema),
});
export type WorkspaceDbRoleDetailDTO = z.infer<typeof WorkspaceDbRoleDetailDTOSchema>;

export const DbRolesQuerySchema = z.object({
  status: z.union([DbRoleStatusEnum, z.literal('unhealthy')]).optional(),
  before: z.string().optional(),
  limit,
});
export type DbRolesQuery = z.infer<typeof DbRolesQuerySchema>;

export const DbRoleActionRequestSchema = z.strictObject({ reason });
export type DbRoleActionRequest = z.infer<typeof DbRoleActionRequestSchema>;

/** recreate-role also needs the role name typed back (a destructive-action confirm, like the workspace delete). */
export const DbRoleRecreateRequestSchema = z.strictObject({ reason, confirmRole: z.string().min(1) });
export type DbRoleRecreateRequest = z.infer<typeof DbRoleRecreateRequestSchema>;

export const DbRoleActionResultDTOSchema = z.object({ health: WorkspaceDbRoleHealthDTOSchema, changed: z.array(z.string()) });
export type DbRoleActionResultDTO = z.infer<typeof DbRoleActionResultDTOSchema>;

// Workspaces
export const PlatformWorkspaceSummaryDTOSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  status: WorkspaceStatusEnum,
  statusReason: z.string().nullable(),
  statusChangedAt: ts.nullable(),
  purgeAfter: ts.nullable(),
  ownerId: z.string(),
  ownerEmail: z.string(),
  memberCount: z.number(),
  createdAt: ts,
  quotas: WorkspaceQuotasDTOSchema,
  usage: z.object({ rowsToday: z.number(), runsLastHour: z.number(), syncs: z.number() }),
  queueDepth: z.number(),
});
export type PlatformWorkspaceSummaryDTO = z.infer<typeof PlatformWorkspaceSummaryDTOSchema>;

export const PlatformWorkspaceDetailDTOSchema = PlatformWorkspaceSummaryDTOSchema.extend({
  counts: z.object({
    owners: z.number(), admins: z.number(), members: z.number(), suspendedMembers: z.number(), modules: z.number(),
    tables: z.number(), estimatedRows: z.number(), workflows: z.number(), syncs: z.number(),
  }),
  activeGrants: z.array(AccessGrantDTOSchema),
  dbRole: WorkspaceDbRoleHealthDTOSchema.nullable(),
  recentActions: z.array(PlatformAuditEntryDTOSchema),
  /** X OQ1: the immutable workspace key (schema `data_<key>`); detail only. */
  key: z.string().optional(),
});
export type PlatformWorkspaceDetailDTO = z.infer<typeof PlatformWorkspaceDetailDTOSchema>;

export const PlatformWorkspacesQuerySchema = z.object({
  q: z.string().optional(),
  status: WorkspaceStatusEnum.optional(),
  before: z.string().optional(),
  limit,
});
export type PlatformWorkspacesQuery = z.infer<typeof PlatformWorkspacesQuerySchema>;

export const SuspendWorkspaceRequestSchema = z.strictObject({ reason });
export type SuspendWorkspaceRequest = z.infer<typeof SuspendWorkspaceRequestSchema>;
export const ResumeWorkspaceRequestSchema = z.strictObject({ reason });
export type ResumeWorkspaceRequest = z.infer<typeof ResumeWorkspaceRequestSchema>;

export const UpdateWorkspaceQuotasRequestSchema = z.strictObject({
  rowsPerDay: z.number().int().min(0).max(100_000_000).optional(),
  maxSyncs: z.number().int().min(0).max(10_000).optional(),
  runsPerHour: z.number().int().min(0).max(1_000_000).optional(),
  reason,
});
export type UpdateWorkspaceQuotasRequest = z.infer<typeof UpdateWorkspaceQuotasRequestSchema>;

export const DeleteWorkspaceRequestSchema = z.strictObject({ confirmSlug: z.string().min(1), reason });
export type DeleteWorkspaceRequest = z.infer<typeof DeleteWorkspaceRequestSchema>;
export const RestoreWorkspaceRequestSchema = z.strictObject({ reason });
export type RestoreWorkspaceRequest = z.infer<typeof RestoreWorkspaceRequestSchema>;

// Platform members and users
export const PlatformMemberDTOSchema = z.object({
  userId: z.string(),
  email: z.string(),
  fullName: z.string(),
  role: PlatformRoleEnum,
  grantedBy: z.string().nullable(),
  grantedAt: ts,
});
export type PlatformMemberDTO = z.infer<typeof PlatformMemberDTOSchema>;

export const SetPlatformMemberRequestSchema = z.strictObject({ role: PlatformRoleEnum, reason });
export type SetPlatformMemberRequest = z.infer<typeof SetPlatformMemberRequestSchema>;
export const RemovePlatformMemberRequestSchema = z.strictObject({ reason });
export type RemovePlatformMemberRequest = z.infer<typeof RemovePlatformMemberRequestSchema>;

export const PlatformUserLookupQuerySchema = z.object({ email: z.string().trim().min(1).max(320) });
export type PlatformUserLookupQuery = z.infer<typeof PlatformUserLookupQuerySchema>;

export const PlatformUserDTOSchema = z.object({
  userId: z.string(),
  email: z.string(),
  fullName: z.string(),
  platformRole: PlatformRoleEnum.nullable(),
  workspaceCount: z.number(),
});
export type PlatformUserDTO = z.infer<typeof PlatformUserDTOSchema>;

// Break-glass access grants
export const CreateAccessGrantRequestSchema = z.strictObject({
  reason,
  ticket: z.string().max(120).optional(),
  durationMinutes: z.number().int().min(15).max(240).default(60),
  includeHidden: z.boolean().default(false),
});
export type CreateAccessGrantRequest = z.infer<typeof CreateAccessGrantRequestSchema>;

export const HiddenColumnsDecisionRequestSchema = z
  .strictObject({ decision: z.enum(['approve', 'refuse', 'withdraw']), reason: z.string().max(500).optional() })
  .refine((v) => v.decision === 'approve' || (v.reason !== undefined && v.reason.trim().length > 0), {
    message: 'reason is required for refuse and withdraw',
    path: ['reason'],
  });
export type HiddenColumnsDecisionRequest = z.infer<typeof HiddenColumnsDecisionRequestSchema>;

export const RevokeAccessGrantRequestSchema = z.strictObject({ reason: z.string().max(500).optional() });
export type RevokeAccessGrantRequest = z.infer<typeof RevokeAccessGrantRequestSchema>;

export const AccessGrantsQuerySchema = z.object({
  state: z.enum(['active', 'expired', 'revoked']).optional(),
  workspace: z.string().optional(),
  before: z.string().optional(),
  limit,
});
export type AccessGrantsQuery = z.infer<typeof AccessGrantsQuerySchema>;

export const PlatformAuditQuerySchema = z.object({
  action: z.string().optional(), // a prefix when it ends with '.'
  actor: z.string().optional(),
  workspace: z.string().optional(),
  before: z.string().optional(),
  limit,
});
export type PlatformAuditQuery = z.infer<typeof PlatformAuditQuerySchema>;

/** SP1-05: the same filters as the viewer plus a required date range and a format; no cursor or limit (the export streams the whole range). */
export const PlatformAuditExportQuerySchema = z
  .strictObject({
    action: z.string().optional(),
    actor: z.string().optional(),
    workspace: z.string().optional(),
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
    format: AuditExportFormatEnum.default('csv'),
  })
  .refine((q) => Date.parse(q.from) <= Date.parse(q.to), { message: 'from must not be after to', path: ['to'] });
export type PlatformAuditExportQuery = z.infer<typeof PlatformAuditExportQuerySchema>;

// Queues and jobs
export const QueueStatsDTOSchema = z.object({
  queue: QueueNameEnum,
  depth: z.number(),
  oldestAgeSeconds: z.number().nullable(),
  dlqDepth: z.number(),
  pausedWorkspaces: z.number(),
});
export type QueueStatsDTO = z.infer<typeof QueueStatsDTOSchema>;

export const QueueWorkspaceDepthDTOSchema = z.object({
  workspaceId: z.string(),
  workspaceSlug: z.string(),
  queue: QueueNameEnum,
  depth: z.number(),
  sampledAt: ts,
});
export type QueueWorkspaceDepthDTO = z.infer<typeof QueueWorkspaceDepthDTOSchema>;

// SP1-07: outbox backlog per workspace and queue, and a workspace's 30 days of usage against its quotas
export const OutboxBacklogQuerySchema = z.strictObject({
  queue: QueueNameEnum.exclude(['wb_dlq', 'inflow_dlq']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type OutboxBacklogQuery = z.infer<typeof OutboxBacklogQuerySchema>;

/** Counts and ages only (no message bodies). Lag = the oldest pending message that is already due. */
export const OutboxBacklogDTOSchema = z.object({
  workspaceId: z.string(),
  workspaceSlug: z.string(),
  queue: QueueNameEnum,
  pending: z.number(),
  dispatched: z.number(),
  oldestPendingSeconds: z.number().nullable(),
  oldestDispatchedSeconds: z.number().nullable(),
});
export type OutboxBacklogDTO = z.infer<typeof OutboxBacklogDTOSchema>;

export const WorkspaceUsageDTOSchema = z.object({
  quotas: z.object({ rowsPerDay: z.number(), maxSyncs: z.number(), runsPerHour: z.number() }),
  syncs: z.number(),
  days: z.array(z.object({ day: z.string(), rows: z.number() })), // 30 UTC days, oldest first
  hours: z.array(z.object({ hour: ts, runs: z.number() })), // 720 hours, oldest first
});
export type WorkspaceUsageDTO = z.infer<typeof WorkspaceUsageDTOSchema>;

/** Deliberately no payload, result or idempotencyKey. */
export const PlatformJobDTOSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  workspaceSlug: z.string(),
  kind: z.string(),
  queue: QueueNameEnum,
  status: JobDTOSchema.shape.status,
  deadReason: JobDTOSchema.shape.deadReason,
  phase: JobDTOSchema.shape.phase,
  attempts: z.number(),
  maxAttempts: z.number(),
  runAfter: ts,
  errorCode: z.string().nullable(), // classification only
  errorExcerpt: z.string().max(500).nullable(), // only under a live grant with include_hidden 'approved'
  createdAt: ts,
  updatedAt: ts,
});
export type PlatformJobDTO = z.infer<typeof PlatformJobDTOSchema>;

export const PlatformJobsQuerySchema = z.object({
  workspace: z.string().optional(),
  status: JobDTOSchema.shape.status.optional(),
  queue: QueueNameEnum.optional(),
  kind: z.string().optional(),
  before: z.string().optional(),
  limit,
});
export type PlatformJobsQuery = z.infer<typeof PlatformJobsQuerySchema>;

export const RetryJobsRequestSchema = z.strictObject({ ids: z.array(z.string()).min(1).max(100), reason: z.string().trim().min(1).max(500) });
export type RetryJobsRequest = z.infer<typeof RetryJobsRequestSchema>;

export const RetryJobsResultDTOSchema = z.object({
  retried: z.array(z.string()),
  skipped: z.array(z.object({ id: z.string(), code: ErrorCodeEnum })),
});
export type RetryJobsResultDTO = z.infer<typeof RetryJobsResultDTOSchema>;

export const PlatformDeadLetterDTOSchema = z.object({
  msgId: z.string(),
  queue: z.enum(['wb_dlq', 'inflow_dlq']),
  workspaceId: z.string(),
  workspaceSlug: z.string(),
  kind: z.string(),
  jobId: z.string().nullable(),
  subscriber: z.string().nullable(),
  reason: z.string().nullable(),
  attempts: z.number(),
  deadAt: ts,
  errorCode: z.string().nullable(),
  errorExcerpt: z.string().max(500).nullable(),
});
export type PlatformDeadLetterDTO = z.infer<typeof PlatformDeadLetterDTOSchema>;

export const DeadLetterActionRequestSchema = z.strictObject({ reason: z.string().trim().min(1).max(500) });
export type DeadLetterActionRequest = z.infer<typeof DeadLetterActionRequestSchema>;

// Health and metrics
export const PlatformSignalDTOSchema = z.object({
  key: z.enum(['queue_paused', 'dead_jobs', 'replica_out', 'cron_failed', 'db_role_drift', 'config_drift', 'break_glass_active', 'purge_pending']),
  severity: z.enum(['info', 'warning', 'critical']),
  message: z.string(),
  count: z.number(),
  link: z.string(),
});
export type PlatformSignalDTO = z.infer<typeof PlatformSignalDTOSchema>;

export const SystemHealthDTOSchema = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  checkedAt: ts,
  db: z.object({
    primary: z.enum(['ok', 'down']),
    latencyMs: z.number(),
    replicas: z.array(z.object({ name: z.string(), inRotation: z.boolean(), lagSeconds: z.number().nullable() })),
  }),
  queues: z.array(QueueStatsDTOSchema),
  workers: z.object({ holders: z.number(), leases: z.number() }),
  cron: z.array(z.object({ job: z.string(), lastRunAt: ts.nullable(), lastStatus: z.enum(['succeeded', 'failed']).nullable() })),
  signals: z.array(PlatformSignalDTOSchema),
});
export type SystemHealthDTO = z.infer<typeof SystemHealthDTOSchema>;

export const PlatformMetricsDTOSchema = z.object({
  at: ts,
  http: z.object({ requestsPerMinute: z.number(), errorRate5xx: z.number(), p95Ms: z.number() }),
  jobs: z.object({ donePerMinute: z.number(), retriesPerMinute: z.number(), deadLastHour: z.number() }),
  queues: z.array(QueueStatsDTOSchema),
});
export type PlatformMetricsDTO = z.infer<typeof PlatformMetricsDTOSchema>;

// SP1-04: rate limits and job concurrency viewer (read only)
export const RateLimitScopeEnum = z.enum(['workspace', 'user', 'api_key']);
export type RateLimitScope = z.infer<typeof RateLimitScopeEnum>;

export const RateLimitConfigDTOSchema = z.object({
  scope: RateLimitScopeEnum,
  /** The bucket key class: `api` (every request of a workspace), `user`, `apikey`. */
  bucket: z.string(),
  capacity: z.number(),
  refillPerMinute: z.number(),
});
export type RateLimitConfigDTO = z.infer<typeof RateLimitConfigDTOSchema>;

export const JobLimitsDTOSchema = z.object({
  perWorkspaceConcurrency: z.number(),
  /** `JOBS_PER_WORKSPACE_CONCURRENCY`: `default`, a queue, or `<queue>/<kind>` → concurrent messages. */
  perWorkspaceConcurrencyOverrides: z.record(z.string(), z.number()),
  maxInFlight: z.number(),
  maxJobAgeSeconds: z.number(),
  queueDepthPause: z.number(),
});
export type JobLimitsDTO = z.infer<typeof JobLimitsDTOSchema>;

/** What kind of bucket answered 429: no user or key id is ever returned, only the class (and the route bucket name). */
export const RateLimitedBucketKindEnum = z.enum(['workspace', 'user', 'api_key', 'route', 'inflow', 'integration', 'host_verify']);
export type RateLimitedBucketKind = z.infer<typeof RateLimitedBucketKindEnum>;

export const RecentRateLimitedDTOSchema = z.object({
  at: ts,
  workspaceId: z.string(),
  kind: RateLimitedBucketKindEnum,
  /** The route bucket name for `route`, a short description for `inflow` / `integration` / `host_verify` (ids cut to six characters), else the class name. */
  label: z.string(),
  retryAfterSeconds: z.number(),
});
export type RecentRateLimitedDTO = z.infer<typeof RecentRateLimitedDTOSchema>;

export const PlatformLimitsDTOSchema = z.object({
  rateLimits: z.array(RateLimitConfigDTOSchema),
  jobs: JobLimitsDTOSchema,
  /** The newest 429s this API instance answered since it started (kept in memory, newest first, at most `capacity`). */
  recentRateLimited: z.object({ scope: z.literal('this_instance'), since: ts, capacity: z.number(), items: z.array(RecentRateLimitedDTOSchema) }),
});
export type PlatformLimitsDTO = z.infer<typeof PlatformLimitsDTOSchema>;

export const WorkspaceBucketDTOSchema = z.object({
  kind: RateLimitedBucketKindEnum,
  /** `workspace`, `user …a1b2c3` / `key …a1b2c3` (last six characters), a route bucket name, or a short description of an inflow / integration / host-verification bucket. */
  label: z.string(),
  /** Tokens left now (refill applied) when the capacity is known (`capacity` set), else the count as stored at `updatedAt`, which a refill since then has not been added to. */
  tokens: z.number(),
  capacity: z.number().nullable(),
  refillPerMinute: z.number().nullable(),
  /** 0-100 of the capacity still available; null for route buckets (their capacity is declared on the route). */
  fillPercent: z.number().nullable(),
  updatedAt: ts,
});
export type WorkspaceBucketDTO = z.infer<typeof WorkspaceBucketDTOSchema>;

export const WorkspaceLimitsDTOSchema = z.object({
  workspaceId: z.string(),
  at: ts,
  /** Buckets touched in the last day, lowest fill first (at most 100). */
  buckets: z.array(WorkspaceBucketDTOSchema),
});
export type WorkspaceLimitsDTO = z.infer<typeof WorkspaceLimitsDTOSchema>;
