import { z } from 'zod';

/** `wb.yaml`: the package header. */
export const ManifestFileSchema = z.strictObject({
  name: z.string().min(1),
  formatVersion: z.literal(1),
  minPlatformVersion: z.string().min(1),
  description: z.string().optional(),
});
export type ManifestFile = z.infer<typeof ManifestFileSchema>;
