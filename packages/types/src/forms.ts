import { z } from 'zod';
import { JsonLogicSchema } from './access.ts';
import type { JsonLogic } from './access.ts';
import { TableRulesDTOSchema } from './rules.ts';

// Form definitions, schema_version 3. The pure logic (validateForm, evalLogic, …) is @wb/forms/logic (O).

export const FORM_KEY_RE = /^[a-z][a-z0-9_]{1,40}$/;

const FIELD_TYPE_LIST = [
  'text', 'textarea', 'email', 'phone', 'url', 'number', 'currency', 'date', 'datetime', 'select', 'multiselect',
  'checkbox', 'file', 'member', 'link', 'location', 'group', 'display', 'computed', 'verification', 'photo_checklist', 'panel',
] as const;
export type FieldType = (typeof FIELD_TYPE_LIST)[number];
export const FieldTypeEnum = z.enum(FIELD_TYPE_LIST);

export interface FormField {
  key: string;
  type: FieldType;
  column?: string;
  label?: string;
  help?: string;
  placeholder?: string;
  width?: 'full' | 'half' | 'third';
  required?: boolean;
  required_if?: JsonLogic;
  visible_if?: JsonLogic;
  read_only?: boolean;
  read_only_if?: JsonLogic;
  hidden?: boolean;
  unique?: boolean;
  /** Track R Task 58: set by the server on save; the browser shows the saved value of this computed field, with no live preview. */
  serverOnly?: boolean;
  default?: unknown;
  prefill?: string;
  rules?: Record<string, unknown>;
  fields?: FormField[];
}
export const FormFieldSchema: z.ZodType<FormField> = z.lazy(() =>
  z.object({
    key: z.string().min(1),
    type: FieldTypeEnum,
    column: z.string().optional(),
    label: z.string().optional(),
    help: z.string().optional(),
    placeholder: z.string().optional(),
    width: z.enum(['full', 'half', 'third']).optional(),
    required: z.boolean().optional(),
    required_if: JsonLogicSchema.optional(),
    visible_if: JsonLogicSchema.optional(),
    read_only: z.boolean().optional(),
    read_only_if: JsonLogicSchema.optional(),
    hidden: z.boolean().optional(),
    unique: z.boolean().optional(),
    serverOnly: z.boolean().optional(),
    default: z.unknown().optional(),
    prefill: z.string().optional(),
    rules: z.record(z.string(), z.unknown()).optional(),
    fields: z.array(FormFieldSchema).optional(),
  }),
);

export const FormSectionSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  columns: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  visible_if: JsonLogicSchema.nullable(),
  /** Shown closed as a group the person can open (single layout, filling a form). Absent means open. */
  collapsed: z.boolean().optional(),
  fields: z.array(FormFieldSchema),
});
export type FormSection = z.infer<typeof FormSectionSchema>;

export const FormActionSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  operation: z.string(),
  trigger: z.union([
    z.strictObject({ on_change: z.array(z.string()) }),
    z.strictObject({ on_load: z.literal(true) }),
    z.strictObject({ button: z.literal(true) }),
  ]),
  when: JsonLogicSchema.optional(),
  inputs: z.record(z.string(), z.unknown()),
  map: z.record(z.string(), z.string()),
  on_error: z.enum(['message', 'ignore']),
});
export type FormAction = z.infer<typeof FormActionSchema>;

export const FormDefinitionSchema = z.object({
  schema_version: z.literal(3),
  settings: z.object({
    store_at: z.string().nullable(),
    submit_label: z.string(),
    layout: z.enum(['single', 'steps', 'tabs']),
    // Track R Task 57: the field whose date picks the rule versions (default today); when an edit form saves (default 'submit').
    as_of_field: z.string().nullable().optional(),
    save: z.enum(['submit', 'change']).optional(),
  }),
  sections: z.array(FormSectionSchema),
  actions: z.array(FormActionSchema),
});
export type FormDefinition = z.infer<typeof FormDefinitionSchema>;

export const CreateFormRequestSchema = z.strictObject({
  key: z.string().regex(FORM_KEY_RE),
  name: z.string().trim().min(1),
  description: z.string().optional(),
  tableId: z.string().nullable().optional(),
});
export type CreateFormRequest = z.infer<typeof CreateFormRequestSchema>;

export const SaveFormVersionRequestSchema = z.strictObject({ definition: FormDefinitionSchema });
export type SaveFormVersionRequest = z.infer<typeof SaveFormVersionRequestSchema>;

export const FormSummaryDTOSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  tableId: z.string().nullable(),
  publishedVersionId: z.string().nullable(),
  archivedAt: z.string().nullable(),
});
export type FormSummaryDTO = z.infer<typeof FormSummaryDTOSchema>;

export const FormDTOSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  tableId: z.string().nullable(),
  publishedVersionId: z.string().nullable(),
  archivedAt: z.string().nullable(),
  draftVersionId: z.string().nullable(),
});
export type FormDTO = z.infer<typeof FormDTOSchema>;

export const FormVersionDTOSchema = z.object({
  id: z.string(),
  formId: z.string(),
  version: z.number(),
  status: z.enum(['draft', 'published', 'archived']),
  definition: FormDefinitionSchema,
  publishedAt: z.string().nullable(),
  // Track R Task 57: the published rule versions the definition calls and their callees (absent when it calls none).
  rules: TableRulesDTOSchema.shape.rules.optional(),
  // Track R Task 58: a hash of the rule versions above (what a save compares with the `rulesVersion` of its answer).
  rulesVersion: z.string().optional(),
});
export type FormVersionDTO = z.infer<typeof FormVersionDTOSchema>;

export const FormCheckReportSchema = z.object({
  ok: z.boolean(),
  problems: z.array(z.object({ path: z.string(), message: z.string() })),
  /** Non-blocking: a computed field whose function reads a column some state hides from members (`ok` ignores them). */
  warnings: z.array(z.object({ path: z.string(), message: z.string() })),
});
export type FormCheckReport = z.infer<typeof FormCheckReportSchema>;

/** field path → message */
export type FormErrors = Record<string, string>;

export interface FormRoot {
  row?: Record<string, unknown>;
  run?: { id: string; status: string; state: string | null; context: Record<string, unknown> } | null;
  workflow?: { id: string } | null;
  actor?: { id: string | null; role: string; roles: string[]; attributes: Record<string, unknown> } | null;
}
