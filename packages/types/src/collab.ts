import { z } from 'zod';

const CommentKindEnum = z.enum(['comment', 'note']);

export const CommentDTOSchema = z.object({
  id: z.string(),
  tableId: z.string(),
  rowId: z.string(),
  authorId: z.string().nullable(),
  kind: CommentKindEnum,
  title: z.string().nullable(),
  body: z.string(),
  mentions: z.array(z.string()),
  createdAt: z.string(),
  editedAt: z.string().nullable(),
  deleted: z.boolean(),
});
export type CommentDTO = z.infer<typeof CommentDTOSchema>;

export const CreateCommentRequestSchema = z.strictObject({
  kind: CommentKindEnum,
  body: z.string(),
  title: z.string().optional(),
  mentions: z.array(z.string()),
});
export type CreateCommentRequest = z.infer<typeof CreateCommentRequestSchema>;

export const UpdateCommentRequestSchema = z.strictObject({
  body: z.string().optional(),
  title: z.string().optional(),
  mentions: z.array(z.string()).optional(),
});
export type UpdateCommentRequest = z.infer<typeof UpdateCommentRequestSchema>;

export const AttachmentDTOSchema = z.object({
  id: z.string(),
  path: z.string(),
  name: z.string(),
  size: z.number(),
  mime: z.string(),
  uploadedBy: z.string().nullable(),
  createdAt: z.string(),
});
export type AttachmentDTO = z.infer<typeof AttachmentDTOSchema>;

export const AttachmentUploadUrlRequestSchema = z.strictObject({ name: z.string().min(1), size: z.number().int().nonnegative(), mime: z.string() });
export type AttachmentUploadUrlRequest = z.infer<typeof AttachmentUploadUrlRequestSchema>;

export const RegisterAttachmentRequestSchema = z.strictObject({
  path: z.string().min(1),
  name: z.string().min(1),
  size: z.number().int().nonnegative(),
  mime: z.string(),
});
export type RegisterAttachmentRequest = z.infer<typeof RegisterAttachmentRequestSchema>;

export const AssigneeDTOSchema = z.object({
  userId: z.string(),
  statusColumnId: z.string().nullable(),
  assignedBy: z.string().nullable(),
  assignedAt: z.string(),
});
export type AssigneeDTO = z.infer<typeof AssigneeDTOSchema>;

export const SetAssigneesRequestSchema = z.strictObject({ statusColumnId: z.string().optional(), userIds: z.array(z.string()) });
export type SetAssigneesRequest = z.infer<typeof SetAssigneesRequestSchema>;

export type NotificationKind = 'mention' | 'assignment' | 'activity' | 'notify' | 'escalation' | 'action_failed' | 'invitation' | 'inflow' | 'platform_access';
export const NotificationKindEnum = z.enum(['mention', 'assignment', 'activity', 'notify', 'escalation', 'action_failed', 'invitation', 'inflow', 'platform_access']);

export const NotificationDTOSchema = z.object({
  id: z.string(),
  kind: NotificationKindEnum,
  title: z.string(),
  body: z.string().nullable(),
  link: z.string().nullable(),
  tableId: z.string().nullable(),
  rowId: z.string().nullable(),
  runId: z.string().nullable(),
  readAt: z.string().nullable(),
  createdAt: z.string(),
});
export type NotificationDTO = z.infer<typeof NotificationDTOSchema>;

export const MarkReadRequestSchema = z.strictObject({ ids: z.array(z.string()).max(500).optional(), all: z.boolean().optional() });
export type MarkReadRequest = z.infer<typeof MarkReadRequestSchema>;

export type ActivityKind = 'created' | 'edit' | 'inflow' | 'transition' | 'workflow_write' | 'assignment' | 'comment' | 'note' | 'attachment' | 'integration';
export const ActivityKindEnum = z.enum(['created', 'edit', 'inflow', 'transition', 'workflow_write', 'assignment', 'comment', 'note', 'attachment', 'integration']);

export const ActivityItemSchema = z.object({
  id: z.string(),
  kind: ActivityKindEnum,
  at: z.string(),
  actorId: z.string().nullable(),
  actorName: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
});
export type ActivityItem = z.infer<typeof ActivityItemSchema>;

/** HTTP query; kinds is a comma-separated ActivityKind list; limit ≤ 100. */
export const ActivityQuerySchema = z.strictObject({
  kinds: z.string().optional(),
  before: z.string().optional(),
  beforeId: z.string().optional(),
  limit: z.string().optional(),
});
export type ActivityQuery = z.infer<typeof ActivityQuerySchema>;
