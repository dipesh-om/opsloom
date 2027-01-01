import { z } from 'zod';
import { FormActionSchema, FormDefinitionSchema, FormSectionSchema } from '@wb/types';
import { DraftOnlySchema, FileKeySchema } from './common.ts';

/**
 * `forms/<form>.yaml`: the published definition (`schema_version` 3 is implied). Section, field and action ids are local names, not
 * database ids; sections, fields and actions keep their order.
 */
export const FormFileSchema = z.strictObject({
  key: FileKeySchema,
  /** `draft-only`: the object has no published version; the file holds a stub and an apply leaves the object alone. Absent means published. */
  status: DraftOnlySchema.optional(),
  name: z.string().trim().min(1),
  description: z.string().nullable().optional(),
  /** table key; null for a form that belongs to no table */
  table: z.string().nullable().optional(),
  settings: FormDefinitionSchema.shape.settings,
  sections: z.array(FormSectionSchema),
  actions: z.array(FormActionSchema),
});
export type FormFile = z.infer<typeof FormFileSchema>;
