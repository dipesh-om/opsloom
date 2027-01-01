import { z } from 'zod';
import { ColumnLayoutSchema, FilterItemListSchema, SortSpecSchema } from '@wb/types';
import { FileKeySchema } from './common.ts';

/** `tables/<table>/views/<view>.yaml`: shared views only (personal views never appear). */
export const ViewFileSchema = z.strictObject({
  key: FileKeySchema,
  name: z.string().min(1),
  isDefault: z.boolean().optional(),
  filters: FilterItemListSchema,
  sorts: z.array(SortSpecSchema),
  search: z.string().nullable().optional(),
  columns: z.array(z.strictObject(ColumnLayoutSchema.shape)),
  groupBy: z.string().nullable().optional(),
});
export type ViewFile = z.infer<typeof ViewFileSchema>;
