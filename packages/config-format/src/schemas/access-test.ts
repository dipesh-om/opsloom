import { z } from 'zod';
import { AccessLevelEnum, TableActionEnum } from '@wb/types';
import { FileKeySchema } from './common.ts';

/** `tests/access/<expectation>.yaml`: a view-as expectation checked by `wb verify`, for example "driver cannot read payments.amount". */
export const AccessTestFileSchema = z.strictObject({
  key: FileKeySchema,
  description: z.string().optional(),
  /** role key to view as */
  role: z.string().min(1),
  /** table key */
  table: z.string().min(1),
  /** action -> whether the role can do it */
  actions: z.partialRecord(TableActionEnum, z.boolean()).optional(),
  /** column key -> the level the role must get (`masked` counts as hidden in the effective access, so it is written `hidden`) */
  columns: z.record(z.string(), AccessLevelEnum).optional(),
});
export type AccessTestFile = z.infer<typeof AccessTestFileSchema>;
