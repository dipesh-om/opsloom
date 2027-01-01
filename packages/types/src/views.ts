import { z } from 'zod';
import { FilterItemListSchema, LIMITS, SortListSchema, SortSpecSchema } from './query/filters.ts';

export const ColumnLayoutSchema = z.object({
  key: z.string(),
  position: z.number(),
  width: z.number().optional(),
  hidden: z.boolean().optional(),
  frozen: z.boolean().optional(),
});
export type ColumnLayout = z.infer<typeof ColumnLayoutSchema>;
const ColumnLayoutInputSchema = z.strictObject(ColumnLayoutSchema.shape);

const ViewScopeEnum = z.enum(['personal', 'shared']);

/** A request sends `sort` or `sorts`, never both and never neither. */
const oneSortForm = (v: { sort?: unknown; sorts?: unknown }) => (v.sort === undefined) !== (v.sorts === undefined);
const ONE_SORT_FORM = { message: 'Send sort or sorts, not both' };

export const ViewDTOSchema = z.object({
  id: z.string(),
  tableId: z.string(),
  name: z.string(),
  scope: ViewScopeEnum,
  ownerId: z.string().nullable(),
  isDefault: z.boolean(),
  filters: FilterItemListSchema,
  sort: SortSpecSchema.nullable(), // = sorts[0] ?? null
  sorts: SortListSchema.or(z.array(SortSpecSchema).length(0)),
  search: z.string().nullable(),
  columns: z.array(ColumnLayoutSchema),
  groupBy: z.string().nullable(),
});
export type ViewDTO = z.infer<typeof ViewDTOSchema>;

export const SaveViewRequestSchema = z.strictObject({
  name: z.string().min(1),
  scope: ViewScopeEnum,
  isDefault: z.boolean().optional(),
  filters: FilterItemListSchema,
  sort: SortSpecSchema.nullable().optional(),
  sorts: SortListSchema.optional(),
  search: z.string().nullable(),
  columns: z.array(ColumnLayoutInputSchema),
  groupBy: z.string().nullable().optional(),
}).refine(oneSortForm, ONE_SORT_FORM);
export type SaveViewRequest = z.infer<typeof SaveViewRequestSchema>;

export const UserTableStateSchema = z.object({
  tableId: z.string(),
  userId: z.string(),
  filters: FilterItemListSchema,
  sort: SortSpecSchema.nullable(), // = sorts[0] ?? null
  sorts: SortListSchema.or(z.array(SortSpecSchema).length(0)),
  search: z.string().nullable(),
  columns: z.array(ColumnLayoutSchema),
  groupBy: z.string().nullable(),
  viewId: z.string().nullable(),
  updatedAt: z.string(),
});
export type UserTableState = z.infer<typeof UserTableStateSchema>;

export const PutUserTableStateRequestSchema = z.strictObject({
  filters: FilterItemListSchema,
  sort: SortSpecSchema.nullable().optional(),
  sorts: SortListSchema.optional(),
  search: z.string().nullable(),
  columns: z.array(ColumnLayoutInputSchema),
  groupBy: z.string().nullable(),
  viewId: z.string().nullable(),
}).refine(oneSortForm, ONE_SORT_FORM);
export type PutUserTableStateRequest = z.infer<typeof PutUserTableStateRequestSchema>;
