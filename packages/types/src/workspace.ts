import { z } from 'zod';
import { BrandingSchema } from './branding.ts';
import { SelectOptionSchema } from './columns.ts';
import { PermissionKeyEnum } from './permissions.ts';
import { smsPhone } from './phone.ts';

export type BaseRole = 'owner' | 'admin' | 'member';
export const BaseRoleEnum = z.enum(['owner', 'admin', 'member']);
export type MemberStatus = 'active' | 'suspended';
export const MemberStatusEnum = z.enum(['active', 'suspended']);
export type WorkspaceStatus = 'active' | 'suspended' | 'deleting';
export const WorkspaceStatusEnum = z.enum(['active', 'suspended', 'deleting']);
export type IncludeHiddenState = 'none' | 'pending' | 'approved' | 'refused';
export const IncludeHiddenStateEnum = z.enum(['none', 'pending', 'approved', 'refused']);
const InviteRoleEnum = z.enum(['admin', 'member']);

export const WorkspaceSummaryDTOSchema = z.object({ id: z.string(), name: z.string(), slug: z.string(), role: BaseRoleEnum, status: WorkspaceStatusEnum.optional() });
export type WorkspaceSummaryDTO = z.infer<typeof WorkspaceSummaryDTOSchema>;

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

export const WorkspaceSettingsSchema = z.looseObject({
  timezone: z.string().optional(), // IANA, default 'UTC'
  businessHours: z
    .object({
      days: z.array(z.number().int().min(1).max(7)), // 1 = Mon … 7 = Sun
      start: z.string().regex(HH_MM),
      end: z.string().regex(HH_MM),
    })
    .optional(), // default Mon–Fri 09:00–18:00 in timezone
  branding: BrandingSchema.optional(), // CE-A2: login look + portal tiles
  demoSeed: z.literal('complete').optional(), // set by I's demo seeder
  rules: z.object({ publisherMustDiffer: z.boolean().optional() }).optional(), // four-eyes on rule publish (R)
  reports: z
    .object({
      enabled: z.boolean().optional(), // the reports flag (AN, spec §11.1); off = report routes 404
      kMinFloor: z.number().int().min(2).max(100).optional(), // CE-L4: the smallest k a hidden-measure override may keep (default 5); only an owner or admin changes it
    })
    .optional(),
  mfaRequiredRoles: z.array(z.string().min(1).max(64)).max(20).optional(), // SP1-01c: members holding any of these role keys need a second factor (aal2) to act in the workspace
  bulkSeed: z.object({ profile: z.enum(['small', 'medium', 'large']), seed: z.number(), at: z.string() }).optional(), // S
});
export type WorkspaceSettings = z.infer<typeof WorkspaceSettingsSchema>;

export const WorkspaceDTOSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  ownerId: z.string(),
  allowedEmailDomains: z.array(z.string()),
  defaultRoleKeys: z.array(z.string()),
  settings: WorkspaceSettingsSchema,
  maxInvokeDepth: z.number(),
  status: WorkspaceStatusEnum.optional(), // default 'active' when absent
});
export type WorkspaceDTO = z.infer<typeof WorkspaceDTOSchema>;

export const WorkspaceQuotasDTOSchema = z.object({ rowsPerDay: z.number(), maxSyncs: z.number(), runsPerHour: z.number() });
export type WorkspaceQuotasDTO = z.infer<typeof WorkspaceQuotasDTOSchema>;

export const ProfileDTOSchema = z.object({ id: z.string(), email: z.string(), fullName: z.string(), avatarUrl: z.string().nullable() });
export type ProfileDTO = z.infer<typeof ProfileDTOSchema>;

export const UpdateProfileRequestSchema = z.strictObject({
  fullName: z.string().trim().min(1).max(120).optional(),
  email: z.email().optional(), // profile email (display); the auth email is unchanged
  avatarUrl: z.string().nullable().optional(),
});
export type UpdateProfileRequest = z.infer<typeof UpdateProfileRequestSchema>;

export const AuditEntryInputSchema = z.object({
  action: z.string(),
  targetType: z.string(),
  targetId: z.string().nullable(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type AuditEntryInput = z.infer<typeof AuditEntryInputSchema>;

export const MeDTOSchema = z.object({
  workspaceId: z.string(),
  userId: z.string(),
  role: BaseRoleEnum,
  roles: z.array(z.string()),
  permissions: z.array(PermissionKeyEnum),
  attributes: z.record(z.string(), z.unknown()),
  breakGlass: z.object({ grantId: z.string(), expiresAt: z.string(), includeHidden: IncludeHiddenStateEnum }).nullable().optional(),
  workspaceStatus: WorkspaceStatusEnum.optional(),
  /** Present only while the workspace's configuration is locked (config as code): the commit it is managed from and, while a break-glass window runs, when it ends and who opened it. */
  configLock: z.object({ mode: z.literal('locked'), commit: z.string().nullable(), unlockedUntil: z.string().nullable(), unlockedBy: z.string().nullable() }).strict().optional(),
});
export type MeDTO = z.infer<typeof MeDTOSchema>;

export const MemberDTOSchema = z.object({
  userId: z.string(),
  email: z.string(),
  fullName: z.string(),
  avatarUrl: z.string().nullable(),
  role: BaseRoleEnum,
  roleKeys: z.array(z.string()),
  attributes: z.record(z.string(), z.unknown()),
  status: MemberStatusEnum,
  joinedAt: z.string(),
  twoFactorEnabled: z.boolean().optional(), // SP1-01c: filled only for callers who manage members
});
export type MemberDTO = z.infer<typeof MemberDTOSchema>;

/** `GET /v1/workspaces/:ws/mfa-policy` (SP1-01c): who the second-factor policy covers and who still has to enrol. */
export const MfaPolicyDTOSchema = z.object({
  requiredRoles: z.array(z.string()),
  memberCount: z.number().int(), // active members holding a listed role
  enrolledCount: z.number().int(), // …of those, with a second factor
  pending: z.array(z.object({ userId: z.string(), role: BaseRoleEnum })),
});
export type MfaPolicyDTO = z.infer<typeof MfaPolicyDTOSchema>;

export const CreateWorkspaceRequestSchema = z.strictObject({ name: z.string().trim().min(1) });
export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequestSchema>;

export const UpdateWorkspaceRequestSchema = z.strictObject({
  name: z.string().trim().min(1).optional(),
  slug: z.string().min(1).optional(),
  allowedEmailDomains: z.array(z.string()).optional(),
  defaultRoleKeys: z.array(z.string()).optional(),
  // `branding: null` clears the theme (the service stores `{}`, which every reader takes as "no theme"; a stored null would break the config export).
  // Only the request takes null: the stored settings and the response keep the Branding shape.
  settings: WorkspaceSettingsSchema.extend({ branding: BrandingSchema.nullable().optional() }).optional(),
  maxInvokeDepth: z.number().int().positive().optional(),
});
export type UpdateWorkspaceRequest = z.infer<typeof UpdateWorkspaceRequestSchema>;

export const TransferOwnershipRequestSchema = z.strictObject({ userId: z.string() });
export type TransferOwnershipRequest = z.infer<typeof TransferOwnershipRequestSchema>;

/** SP-CB-07: the owner deletes the workspace. `confirmKey` must be the workspace key (immutable; not the slug or the name). */
export const OwnerDeleteWorkspaceRequestSchema = z.strictObject({ confirmKey: z.string().min(1).max(100), reason: z.string().trim().max(500).optional() });
export type OwnerDeleteWorkspaceRequest = z.infer<typeof OwnerDeleteWorkspaceRequestSchema>;
export const OwnerDeleteWorkspaceResultSchema = z.strictObject({ id: z.string(), status: z.literal('deleting'), revokedKeys: z.number().int() });
export type OwnerDeleteWorkspaceResult = z.infer<typeof OwnerDeleteWorkspaceResultSchema>;

export const UpdateMemberRequestSchema = z.strictObject({
  role: InviteRoleEnum.optional(),
  roleKeys: z.array(z.string()).optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
});
export type UpdateMemberRequest = z.infer<typeof UpdateMemberRequestSchema>;

/** SP-REQ-1: set and clear member attribute keys for several members in one all-or-nothing call (`manage_members`). */
export const BulkMemberAttributesRequestSchema = z.strictObject({
  dryRun: z.boolean().optional(),
  members: z
    .array(z.strictObject({ userId: z.string().min(1), set: z.record(z.string(), z.unknown()).optional(), clear: z.array(z.string()).optional() }))
    .min(1)
    .max(500),
});
export type BulkMemberAttributesRequest = z.infer<typeof BulkMemberAttributesRequestSchema>;

/** Counts and per-member status only: never an attribute value. */
export const BulkMemberAttributesResultSchema = z.strictObject({
  dryRun: z.boolean(),
  changed: z.number().int(),
  unchanged: z.number().int(),
  entries: z.array(z.strictObject({ userId: z.string(), status: z.enum(['changed', 'unchanged']) })),
});
export type BulkMemberAttributesResult = z.infer<typeof BulkMemberAttributesResultSchema>;

export const SetMemberStatusRequestSchema = z.strictObject({ status: MemberStatusEnum });
export type SetMemberStatusRequest = z.infer<typeof SetMemberStatusRequestSchema>;

export type InvitationState = 'pending' | 'expired' | 'accepted' | 'revoked';
export const InvitationStateEnum = z.enum(['pending', 'expired', 'accepted', 'revoked']);

export const InvitationDTOSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: InviteRoleEnum,
  roleKeys: z.array(z.string()),
  attributes: z.record(z.string(), z.unknown()),
  state: InvitationStateEnum,
  invitedBy: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type InvitationDTO = z.infer<typeof InvitationDTOSchema>;

export const CreateInvitationsRequestSchema = z
  .strictObject({
  emails: z.array(z.email().refine((e) => !e.toLowerCase().endsWith('@phone.invalid'), 'Use the phones list for phone-only members')).default([]),
  /** Indian mobile numbers (`smsPhone`) for phone-only members (CE-A1): they sign in with an SMS code, no mailbox needed. At least one of `emails` / `phones`. */
  phones: z.array(z.string().refine((v) => smsPhone(v) !== null, 'Use an Indian mobile number with its country code, e.g. +919000000008')).default([]),
  role: InviteRoleEnum,
  roleKeys: z.array(z.string()),
  attributes: z.record(z.string(), z.unknown()),
  })
  .refine((b) => b.emails.length + b.phones.length > 0, { path: ['emails'], message: 'Give at least one email or phone number' });
export type CreateInvitationsRequest = z.infer<typeof CreateInvitationsRequestSchema>;

export const CreateInvitationResultDTOSchema = z.object({ invitation: InvitationDTOSchema, link: z.string(), emailSent: z.boolean() });
export type CreateInvitationResultDTO = z.infer<typeof CreateInvitationResultDTOSchema>;

export const InvitationPreviewDTOSchema = z.object({
  workspaceName: z.string(),
  inviterName: z.string().nullable(),
  email: z.string(),
  role: InviteRoleEnum,
  roleNames: z.array(z.string()),
  state: InvitationStateEnum,
  expiresAt: z.string(),
});
export type InvitationPreviewDTO = z.infer<typeof InvitationPreviewDTOSchema>;

export const AcceptInvitationResultDTOSchema = z.object({ workspaceId: z.string(), workspaceSlug: z.string(), role: BaseRoleEnum });
export type AcceptInvitationResultDTO = z.infer<typeof AcceptInvitationResultDTOSchema>;

export const JoinableWorkspaceDTOSchema = z.object({ id: z.string(), name: z.string(), slug: z.string() });
export type JoinableWorkspaceDTO = z.infer<typeof JoinableWorkspaceDTOSchema>;

export const RoleDTOSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  permissions: z.array(PermissionKeyEnum),
  isSystem: z.boolean(),
  position: z.number(),
  /** SP-CB-05: the `member` attribute that confines this role's `manage_members` to the holder's team; null = the whole workspace. */
  memberScope: z.string().nullable().optional(),
});
export type RoleDTO = z.infer<typeof RoleDTOSchema>;

export const UpsertRoleRequestSchema = z.strictObject({
  name: z.string().trim().min(1),
  description: z.string().nullable().optional(),
  permissions: z.array(PermissionKeyEnum),
});
export type UpsertRoleRequest = z.infer<typeof UpsertRoleRequestSchema>;

export type AttributeType = 'text' | 'number' | 'boolean' | 'date' | 'select' | 'multi_select' | 'member';
/** `member`: the stored value is the user id of an active member of the workspace (for example `reports_to`). */
export const AttributeTypeEnum = z.enum(['text', 'number', 'boolean', 'date', 'select', 'multi_select', 'member']);

export const AttributeDefinitionDTOSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: AttributeTypeEnum,
  options: z.array(SelectOptionSchema).nullable(),
  /** Table-sourced options: the stored value is a row id of `table`, shown by `labelColumn`. `null` = fixed options. */
  source: z.object({ table: z.string().uuid(), labelColumn: z.string() }).nullable(),
  position: z.number(),
});
export type AttributeDefinitionDTO = z.infer<typeof AttributeDefinitionDTOSchema>;

export const UpsertAttributeRequestSchema = z.strictObject({
  label: z.string().trim().min(1),
  type: AttributeTypeEnum,
  options: z.array(z.strictObject(SelectOptionSchema.shape)).nullable(),
  source: z
    .strictObject({ table: z.string().uuid().transform((t) => t.toLowerCase()), labelColumn: z.string() })
    .nullable()
    .optional()
    .default(null),
  position: z.number(),
});
export type UpsertAttributeRequest = z.infer<typeof UpsertAttributeRequestSchema>;

export const AuditQuerySchema = z.strictObject({
  action: z.string().optional(),
  actor: z.string().optional(),
  target: z.string().optional(),
  before: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(), // list default 50, max 200
});
export type AuditQuery = z.infer<typeof AuditQuerySchema>;

// SP1-05: audit log export. The range is required (an export is never "everything"); the filters are the viewer's.
export const AuditExportFormatEnum = z.enum(['csv', 'jsonl']);
export type AuditExportFormat = z.infer<typeof AuditExportFormatEnum>;
const exportInstant = z.string().datetime({ offset: true });
const rangeOrdered = (q: { from: string; to: string }): boolean => Date.parse(q.from) <= Date.parse(q.to);
const RANGE_MESSAGE = { message: 'from must not be after to', path: ['to'] };

export const AuditExportQuerySchema = z
  .strictObject({
    action: z.string().optional(), // a prefix when it ends with '.'
    actor: z.string().optional(),
    target: z.string().optional(),
    from: exportInstant,
    to: exportInstant,
    format: AuditExportFormatEnum.default('csv'),
  })
  .refine(rangeOrdered, RANGE_MESSAGE);
export type AuditExportQuery = z.infer<typeof AuditExportQuerySchema>;

// SP1-05b: the background audit export for ranges above the synchronous cap. A job is private to the person who asked.
export const AuditExportJobStatusEnum = z.enum(['queued', 'running', 'done', 'failed', 'cancelled', 'expired']);
export type AuditExportJobStatus = z.infer<typeof AuditExportJobStatusEnum>;
export const AuditExportJobDTOSchema = z.object({
  id: z.string(),
  status: AuditExportJobStatusEnum, // 'expired' is derived: a finished export past `expiresAt`
  format: AuditExportFormatEnum,
  from: z.string(),
  to: z.string(),
  /** how many filters the request used; the values are not repeated */
  filters: z.number().int(),
  rows: z.number().int(),
  bytes: z.number().int(),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
});
export type AuditExportJobDTO = z.infer<typeof AuditExportJobDTOSchema>;

export const AuditEntryDTOSchema = z.object({
  id: z.string(),
  actorId: z.string().nullable(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
  requestId: z.string().nullable(),
  createdAt: z.string(),
});
export type AuditEntryDTO = z.infer<typeof AuditEntryDTOSchema>;
