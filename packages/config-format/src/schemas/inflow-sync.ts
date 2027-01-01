import { z } from 'zod';
import { JsonLogicSchema, WebhookSignatureConfigSchema } from '@wb/types';
import { FileKeySchema, RefSchema } from './common.ts';

/** `inflows/<sync>/sync.yaml`: source, target table, mode, cron (IST). The cursor and the webhook URL are runtime state and never appear. */
export const InflowSyncFileSchema = z.strictObject({
  key: FileKeySchema,
  name: z.string().min(1),
  /** target table key */
  table: RefSchema,
  stream: z.string(),
  params: z.record(z.string(), z.unknown()),
  filters: JsonLogicSchema.nullable(),
  trigger: z.enum(['schedule', 'webhook', 'manual']),
  scheduleCron: z.string().nullable(),
  /** column key of the target table that identifies a record on upsert */
  upsertKey: z.string().nullable(),
  mode: z.enum(['full', 'incremental']),
  cursorField: z.string().nullable(),
  onDelete: z.enum(['keep', 'mark', 'delete']),
  enabled: z.boolean(),
  asOf: z.string().nullable().optional(),
  requireApproval: z.boolean().optional(),
  webhookSignature: WebhookSignatureConfigSchema.nullable().optional(),
});
export type InflowSyncFile = z.infer<typeof InflowSyncFileSchema>;
