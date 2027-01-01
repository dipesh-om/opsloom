import { z } from 'zod';
import { ColumnAccessLevelEnum, JsonLogicSchema, TableActionEnum } from '@wb/types';

/** `tables/<table>/access.yaml`: table grants per role (key) and column access per role. Masking formats live on the column (`mask`). */
export const TableAccessFileSchema = z.strictObject({
  grants: z.array(
    z.strictObject({
      role: z.string().min(1),
      actions: z.array(TableActionEnum),
      scopes: z.partialRecord(TableActionEnum, JsonLogicSchema.nullable()).optional(),
    }),
  ),
  /** `column` is a column key of this table; an inherited level is simply not listed */
  columns: z.array(z.strictObject({ column: z.string().min(1), role: z.string().min(1), level: ColumnAccessLevelEnum })),
});
export type TableAccessFile = z.infer<typeof TableAccessFileSchema>;
