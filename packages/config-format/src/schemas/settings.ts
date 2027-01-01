import { z } from 'zod';
import { BrandingSchema } from '@wb/types';
import { FileKeySchema } from './common.ts';

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** `workspace/settings.yaml`: theme (branding), modules, defaults. Seed and bulk-seed markers are runtime state and never appear. */
export const SettingsFileSchema = z.strictObject({
  timezone: z.string().optional(),
  businessHours: z.strictObject({ days: z.array(z.number().int().min(1).max(7)), start: z.string().regex(HH_MM), end: z.string().regex(HH_MM) }).optional(),
  branding: BrandingSchema.optional(),
  modules: z.array(
    z.strictObject({
      key: FileKeySchema,
      name: z.string().min(1),
      description: z.string().nullable().optional(),
      icon: z.string().nullable().optional(),
      color: z.string().nullable().optional(),
      position: z.number(),
    }),
  ),
  defaultRoleKeys: z.array(z.string()),
  rules: z.strictObject({ publisherMustDiffer: z.boolean().optional() }).optional(),
  reports: z.strictObject({ enabled: z.boolean().optional(), kMinFloor: z.number().int().min(2).max(100).optional() }).optional(),
  mfaRequiredRoles: z.array(z.string().min(1).max(64)).max(20).optional(),
});
export type SettingsFile = z.infer<typeof SettingsFileSchema>;
