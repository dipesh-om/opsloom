import { z } from 'zod';
import { SecretRefSchema } from './common.ts';

/** `inflows/<sync>/connection.yaml`: the source type (rest, webhook, csv, google_sheets) and its non-secret config; the credential is a secret name. */
export const InflowConnectionFileSchema = z.strictObject({
  connector: z.enum(['rest', 'webhook', 'csv', 'google_sheets']),
  name: z.string().min(1),
  config: z.record(z.string(), z.unknown()),
  secret: SecretRefSchema.optional(),
});
export type InflowConnectionFile = z.infer<typeof InflowConnectionFileSchema>;
