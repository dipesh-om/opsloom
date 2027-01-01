import { z } from 'zod';
import { TemplateChannelEnum } from './notification-templates.ts';

/** CE-I1: one outbound SMS / WhatsApp / email and what became of it. `queued` → `sending` → `sent`, or `retrying` between attempts, or `failed` (permanent) / `dead` (retries used up); `skipped` when the recipient's roles have switched this purpose and channel off. */
export const DeliveryStatusEnum = z.enum(['queued', 'sending', 'retrying', 'sent', 'failed', 'dead', 'skipped']);
export type DeliveryStatus = z.infer<typeof DeliveryStatusEnum>;

export const NotificationDeliverySchema = z.object({
  id: z.string(),
  channel: TemplateChannelEnum,
  purpose: z.string().nullable(),
  /** `***` plus the last 4 characters; the address itself is never stored once the delivery is finished. */
  recipient: z.string(),
  templateKey: z.string().nullable(),
  templateLocale: z.string().nullable(),
  templateVersion: z.number().int().nullable(),
  status: DeliveryStatusEnum,
  attempts: z.number().int(),
  errorCode: z.string().nullable(),
  error: z.string().nullable(),
  providerMessageId: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type NotificationDelivery = z.infer<typeof NotificationDeliverySchema>;

/** SP1-06b: whether a channel can send, and through what. Never a host, address or credential: only that it is set up. */
export const ChannelStatusSchema = z.object({ channel: TemplateChannelEnum, configured: z.boolean(), adapter: z.enum(['smtp', 'nest', 'log']).nullable() });
export type ChannelStatus = z.infer<typeof ChannelStatusSchema>;
export const ChannelStatusListSchema = z.array(ChannelStatusSchema);

export const DeliveryListQuerySchema = z.strictObject({
  status: DeliveryStatusEnum.optional(),
  channel: TemplateChannelEnum.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  /** Keyset: the `id` of the last delivery of the previous page. */
  before: z.string().optional(),
});
export type DeliveryListQuery = z.infer<typeof DeliveryListQuerySchema>;

export const DeliveryPageSchema = z.object({ items: z.array(NotificationDeliverySchema), nextCursor: z.string().nullable() });
export type DeliveryPage = z.infer<typeof DeliveryPageSchema>;
