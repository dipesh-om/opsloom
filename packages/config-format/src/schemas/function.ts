import { z } from 'zod';
import { TypeSchemaSchema } from '@wb/types';
import { DraftOnlySchema, FileKeySchema } from './common.ts';

/** `functions/<function>/function.yaml`. `usedBy` is generated on render and ignored on parse; the code is `index.js`. */
export const FunctionFileSchema = z.strictObject({
  key: FileKeySchema,
  /** `draft-only`: the object has no published version; the file holds a stub and an apply leaves the object alone. Absent means published. */
  status: DraftOnlySchema.optional(),
  name: z.string().trim().min(1),
  description: z.string().nullable().optional(),
  inputSchema: TypeSchemaSchema,
  outputSchema: TypeSchemaSchema,
  /** generated, read-only list of the places that call the function, like `transition:car_handover.receive` */
  usedBy: z.array(z.string()).optional(),
});
export type FunctionFile = z.infer<typeof FunctionFileSchema>;
