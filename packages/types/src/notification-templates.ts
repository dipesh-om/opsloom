import { z } from 'zod';

/** CE-I1: the versioned notification template store (sms, whatsapp, email). */
export const TemplateChannelEnum = z.enum(['sms', 'whatsapp', 'email']);
export type TemplateChannel = z.infer<typeof TemplateChannelEnum>;

/** Placeholder names inside `{{ }}`: a lowercase letter, then lowercase letters, digits or underscores. */
export const TEMPLATE_VARIABLE_RE = /^[a-z][a-z0-9_]*$/;

const content = {
  subject: z.string().min(1).max(998).nullable().optional(),
  body: z.string().min(1).max(65536),
  note: z.string().max(500).nullable().optional(),
};

export const TemplateDraftInputSchema = z.strictObject(content);
export type TemplateDraftInput = z.infer<typeof TemplateDraftInputSchema>;

export const NotificationTemplateCreateSchema = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/),
  channel: TemplateChannelEnum,
  locale: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/).optional(),
  name: z.string().min(1).max(200),
  ...content,
});
export type NotificationTemplateCreate = z.infer<typeof NotificationTemplateCreateSchema>;

export const TemplateVersionSchema = z.object({
  id: z.string(),
  versionNo: z.number().int().positive(),
  status: z.enum(['draft', 'published', 'retired']),
  subject: z.string().nullable(),
  body: z.string(),
  variables: z.array(z.string()),
  note: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  publishedAt: z.string().nullable(),
  publishedBy: z.string().nullable(),
});
export type TemplateVersion = z.infer<typeof TemplateVersionSchema>;

export const NotificationTemplateSchema = z.object({
  id: z.string(),
  key: z.string(),
  channel: TemplateChannelEnum,
  locale: z.string(),
  name: z.string(),
  publishedVersionNo: z.number().int().nullable(),
  draftVersionNo: z.number().int().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type NotificationTemplate = z.infer<typeof NotificationTemplateSchema>;

export const NotificationTemplateDetailSchema = NotificationTemplateSchema.extend({ versions: z.array(TemplateVersionSchema) });
export type NotificationTemplateDetail = z.infer<typeof NotificationTemplateDetailSchema>;

export const TemplateRenderRequestSchema = z.strictObject({
  variables: z.record(z.string(), z.union([z.string().max(65536), z.number(), z.boolean()])).default({}),
  versionNo: z.number().int().positive().optional(),
});
export type TemplateRenderRequest = z.input<typeof TemplateRenderRequestSchema>;

export const TemplateRenderResultSchema = z.object({
  templateId: z.string(),
  versionNo: z.number().int().positive(),
  subject: z.string().nullable(),
  body: z.string(),
});
export type TemplateRenderResult = z.infer<typeof TemplateRenderResultSchema>;
