import { z } from 'zod';
import { WorkflowSampleActorSchema, WorkflowSampleExpectedSchema } from '@wb/types';
import { FileKeySchema } from './common.ts';

/**
 * `workflows/<workflow>/samples/<sample>.yaml`: a saved test sample. `rowSnapshot` and `recordedCalls` are not written: they can hold
 * record values the reader may not see. `input`, `actor` and `expected` are the test's own data.
 */
export const SampleFileSchema = z.strictObject({
  key: FileKeySchema,
  name: z.string().trim().min(1).max(80),
  /** transition key */
  transition: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  actor: z.strictObject(WorkflowSampleActorSchema.shape),
  expected: WorkflowSampleExpectedSchema,
});
export type SampleFile = z.infer<typeof SampleFileSchema>;
