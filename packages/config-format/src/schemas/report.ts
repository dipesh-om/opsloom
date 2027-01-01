import { z } from 'zod';
import { ReportDefinitionSchema } from '@wb/types';
import { FileKeySchema } from './common.ts';

/** `reports/<report>.yaml`: the live definition (already in key form) and the refresh schedule (cron, read in IST). Status, hashes and refresh history never appear. */
export const ReportFileSchema = z.strictObject({
  key: FileKeySchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().nullable().optional(),
  definition: ReportDefinitionSchema,
  schedule: z.string().nullable(),
  refreshOnChange: z.boolean(),
  debounceSeconds: z.number(),
  access: z
    .strictObject({
      grants: z.array(z.strictObject({ role: z.string().min(1), actions: z.array(z.enum(['view', 'export'])) })),
      overrides: z.array(z.strictObject({ measure: z.string().min(1), role: z.string().min(1), kMin: z.number().nullable() })),
    })
    .optional(),
});
export type ReportFile = z.infer<typeof ReportFileSchema>;
