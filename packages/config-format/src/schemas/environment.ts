import { z } from 'zod';
import { FileKeySchema, NAME_RE } from './common.ts';

/**
 * `environments/<env>.yaml`. No secret values: `secrets` lists the names that must be set in the environment, `values` holds the
 * non-secret `${NAME}` substitutions. A mock holds its canned response inline (no extra files).
 */
export const EnvironmentFileSchema = z.strictObject({
  key: FileKeySchema,
  server: z.string().min(1),
  workspace: z.string().min(1),
  lock: z.enum(['open', 'locked']),
  values: z.record(z.string().regex(NAME_RE), z.string()).optional(),
  secrets: z.array(z.string().regex(NAME_RE)).optional(),
  /** Key paths of the schedules that run here (others stay paused in dev and QA): `workflow: car_handover.daily_chase`, `inflow: crm_leads`, `report: handovers_by_hub`. */
  schedules: z.array(z.string().min(1)).optional(),
  allowedHosts: z.array(z.string().min(1)).optional(),
  mocks: z.array(z.strictObject({ operation: z.string().min(1), response: z.unknown() })).optional(),
});
export type EnvironmentFile = z.infer<typeof EnvironmentFileSchema>;
