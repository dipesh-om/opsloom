import { z } from 'zod';
import { JsonLogicSchema, PermissionKeyEnum, TableActionEnum } from '@wb/types';
import { FileKeySchema } from './common.ts';

/** `workspace/roles/<role>.yaml`: permissions and the module grants of the role. Members and assignments never appear. */
export const RoleFileSchema = z.strictObject({
  key: FileKeySchema,
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  permissions: z.array(PermissionKeyEnum),
  /** SP-CB-05: the `member`-typed attribute key that confines `manage_members` to the holder's team; absent = the whole workspace. */
  memberScope: FileKeySchema.nullable().optional(),
  moduleAccess: z
    .array(z.strictObject({ module: z.string().min(1), actions: z.array(TableActionEnum), scopes: z.partialRecord(TableActionEnum, JsonLogicSchema.nullable()).optional() }))
    .optional(),
});
export type RoleFile = z.infer<typeof RoleFileSchema>;
