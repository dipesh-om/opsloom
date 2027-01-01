import { z } from 'zod';
import { AttributeTypeEnum, SelectOptionSchema } from '@wb/types';
import { FileKeySchema } from './common.ts';

export const AttributeSchema = z.strictObject({
  key: FileKeySchema,
  label: z.string().min(1),
  type: AttributeTypeEnum,
  options: z.array(SelectOptionSchema).nullable(),
  /** Table-sourced options: the stored value is a row of `table`, shown by its `labelColumn` (a column key of that table). `null` = fixed options. */
  source: z.strictObject({ table: z.string().min(1), labelColumn: z.string().min(1) }).nullable(),
  position: z.number(),
});
export type AttributeFile = z.infer<typeof AttributeSchema>;

/** `workspace/attributes.yaml` */
export const AttributesFileSchema = z.strictObject({ attributes: z.array(AttributeSchema) });
export type AttributesFile = z.infer<typeof AttributesFileSchema>;
