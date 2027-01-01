import { z } from 'zod';

// SP-CB-08 (docs/architecture/design/sp-cb-08-table-keys.md): composite / partial unique keys and plain multi-column indexes.

/** `^[a-z][a-z0-9_]{0,62}$`, like a column key. */
export const KEY_DEF_RE = /^[a-z][a-z0-9_]{0,62}$/;
/** Columns one key may span. */
export const MAX_KEY_COLUMNS = 8;

export const TableKeyDTOSchema = z.object({
  id: z.string(),
  key: z.string(),
  /** Column keys, in index order. */
  columns: z.array(z.string()),
  unique: z.boolean(),
  /** The key only covers rows that are not archived. */
  liveOnly: z.boolean(),
  where: z.object({ column: z.string(), equals: z.union([z.string(), z.number(), z.boolean()]) }).nullable(),
});
export type TableKeyDTO = z.infer<typeof TableKeyDTOSchema>;

export const PutTableKeyRequestSchema = z.strictObject({
  columns: z.array(z.string().min(1)).min(1).max(MAX_KEY_COLUMNS),
  unique: z.boolean().default(true),
  liveOnly: z.boolean().default(false),
  where: z.strictObject({ column: z.string().min(1), equals: z.union([z.string().max(200), z.number().finite(), z.boolean()]) }).nullish(),
  dryRun: z.boolean().optional(),
});
export type PutTableKeyRequest = z.input<typeof PutTableKeyRequestSchema>;

export const PutTableKeyResultSchema = z.object({
  applied: z.boolean(),
  violators: z.array(z.object({ rowId: z.string(), value: z.unknown() })),
  key: TableKeyDTOSchema.nullable(),
});
export type PutTableKeyResult = z.infer<typeof PutTableKeyResultSchema>;
