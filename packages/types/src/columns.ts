import { z } from 'zod';
import { MaskSpecSchema } from './access.ts';
import { CellValueSchema } from './cells.ts';
import { PhotoChecklistOptionsSchema, type PhotoChecklistOptions } from './photo-checklist.ts';
import { CalcSpecSchema } from './rules.ts';
import { SENSITIVE_VALIDATORS, type SensitiveValidator } from './sensitive.ts';
import { CODE_SEQUENCE_PATTERNS } from './code-sequence.ts';
import { COLUMN_TYPES } from './column-types/registry.ts';

const COLUMN_TYPE_LIST = [
  'text', 'long_text', 'email', 'url', 'phone', 'number', 'currency', 'date', 'datetime', 'checkbox',
  'single_select', 'multi_select', 'member', 'link', 'file', 'photo_checklist', 'location', 'sensitive', 'code_sequence', 'status',
  'auto_number', 'created_at', 'updated_at', 'created_by', 'updated_by',
] as const;
export type ColumnType = (typeof COLUMN_TYPE_LIST)[number];
export const ColumnTypeEnum = z.enum(COLUMN_TYPE_LIST);

/** Keys of the five system columns (types auto_number, created_at, updated_at, created_by, updated_by). */
export const SYSTEM_COLUMN_KEYS = ['row_no', 'created_at', 'updated_at', 'created_by', 'updated_by'] as const;

export type LinkOnDelete = 'restrict' | 'set_null' | 'cascade';
export const LinkOnDeleteEnum = z.enum(['restrict', 'set_null', 'cascade']);

export const COLUMN_KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;

export const SelectOptionSchema = z.object({
  value: z.string().min(1),
  label: z.string(),
  color: z.string().optional(),
  /** Retired (CE-O7 G2): hidden from new picks, still valid and labelled for rows and filters that hold it. */
  archived: z.boolean().optional(),
});
export interface SelectOption {
  value: string;
  label: string;
  color?: string;
  archived?: boolean;
}

export const ColumnOptionsSchema = z.object({
  choices: z.array(SelectOptionSchema).optional(),
  currency: z.string().optional(),
  precision: z.number().int().nonnegative().optional(),
  checklist: PhotoChecklistOptionsSchema.optional(),
  /** SP-CB-01 `sensitive` columns: the check run on a plain value before it is sealed (default `none`). */
  validator: z.enum(SENSITIVE_VALIDATORS).optional(),
  /** MIG1-T6 `code_sequence` columns: the code pattern (default `AAAA0000`). */
  pattern: z.enum(CODE_SEQUENCE_PATTERNS).optional(),
});
export interface ColumnOptions {
  choices?: SelectOption[];
  currency?: string;
  precision?: number;
  checklist?: PhotoChecklistOptions;
  validator?: SensitiveValidator;
  pattern?: (typeof CODE_SEQUENCE_PATTERNS)[number];
}

export const ColumnRulesSchema = z.object({
  minLength: z.number().int().nonnegative().optional(),
  maxLength: z.number().int().nonnegative().optional(),
  pattern: z.string().optional(),
  patternMessage: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  integer: z.boolean().optional(),
  precision: z.number().int().nonnegative().optional(),
});
export interface ColumnRules {
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  patternMessage?: string;
  min?: number;
  max?: number;
  integer?: boolean;
  precision?: number;
}

export const ColumnDTOSchema = z.object({
  id: z.string(),
  tableId: z.string(),
  key: z.string(),
  label: z.string(),
  type: ColumnTypeEnum,
  position: z.number(),
  required: z.boolean(),
  unique: z.boolean(),
  defaultValue: CellValueSchema.nullable(),
  options: ColumnOptionsSchema,
  rules: ColumnRulesSchema,
  width: z.number().nullable(),
  hidden: z.boolean(),
  isSystem: z.boolean(),
  linkTableId: z.string().nullable(),
  linkOnDelete: LinkOnDeleteEnum.nullable(),
  statusWorkflowId: z.string().nullable(),
  deletedAt: z.string().nullable(),
  indexStatus: z.enum(['pending', 'building', 'ready', 'failed']), // Rev 7 H5
  calc: CalcSpecSchema.nullable(), // 0013
  calcStatus: z.enum(['computing', 'ready', 'failed']).nullable(),
  calcHiddenOverride: z.boolean(),
  /** CE-A3: how the column renders where a role sees it masked; absent/null = a full mask. */
  mask: MaskSpecSchema.nullable().optional(),
  /** CE-A3: set only on a row detail's column list, for a column this reader sees masked on that row (its cell holds a mask string). */
  masked: z.boolean().optional(),
});
export type ColumnDTO = z.infer<typeof ColumnDTOSchema>;

/**
 * A column type in a request: any type registered in COLUMN_TYPES (Rev 7 H10, OCP: a registered type is accepted
 * without editing ColumnType), else the issue message 'unknown_column_type'. The registry is read inside the refine
 * callback (at parse time, never at module load), so this module and the registry have no evaluation-order
 * dependency. The inferred TS type stays the closed ColumnType union.
 */
const RequestColumnTypeSchema = z
  .string()
  .refine((t) => COLUMN_TYPES.has(t), { message: 'unknown_column_type' }) as unknown as z.ZodType<ColumnType, string>;

// Requests (strict).
export const AddColumnRequestSchema = z.strictObject({
  key: z.string().regex(COLUMN_KEY_RE),
  label: z.string().min(1),
  type: RequestColumnTypeSchema,
  required: z.boolean().optional(),
  unique: z.boolean().optional(),
  defaultValue: z.unknown().optional(),
  options: ColumnOptionsSchema.optional(),
  rules: ColumnRulesSchema.optional(),
  width: z.number().nullable().optional(),
  linkTableId: z.string().optional(),
  linkOnDelete: LinkOnDeleteEnum.optional(),
  calc: CalcSpecSchema.optional(),
});
export type AddColumnRequest = z.infer<typeof AddColumnRequestSchema>;

export const UpdateColumnRequestSchema = z.strictObject({
  label: z.string().min(1).optional(),
  width: z.number().nullable().optional(),
  hidden: z.boolean().optional(),
  calc: CalcSpecSchema.nullable().optional(),
  /** (Track R Task 51) lift the access cap of a calculated column (needs table manage; audited). */
  calcHiddenOverride: z.boolean().optional(),
  /** CE-A3: how the column renders where a role sees it masked; null = a full mask. Maskable types only (`mask_not_supported`). */
  mask: MaskSpecSchema.nullable().optional(),
});
export type UpdateColumnRequest = z.infer<typeof UpdateColumnRequestSchema>;

/** Rename the key of a column (and the physical column, and every place that names the key); `dryRun` lists the dependents and changes nothing. */
export const RenameColumnRequestSchema = z.strictObject({ key: z.string().regex(COLUMN_KEY_RE), dryRun: z.boolean().optional() });
export type RenameColumnRequest = z.infer<typeof RenameColumnRequestSchema>;

/** `dependents`: `<kind>:<key>` strings only (never a value), for example `calc:days_left`, `form:vehicle_intake`, `workflow:car_drop`. */
export const RenameColumnResultSchema = z.object({
  id: z.string(),
  key: z.string(),
  previousKey: z.string(),
  dryRun: z.boolean(),
  dependents: z.array(z.string()),
  /** A dry run only: `<kind>:<key>` of what would make the real rename a 409 (a workflow with a draft, open runs, a queued recompute). Empty when none. */
  blockers: z.array(z.string()).optional(),
});
export type RenameColumnResult = z.infer<typeof RenameColumnResultSchema>;

export const ChangeColumnTypeRequestSchema = z.strictObject({
  type: RequestColumnTypeSchema,
  options: ColumnOptionsSchema.optional(),
  dryRun: z.boolean(),
  forceNull: z.boolean().optional(),
});
export type ChangeColumnTypeRequest = z.infer<typeof ChangeColumnTypeRequestSchema>;

/** failures ≤ 20 samples; warning 'large_table' above LIMITS.typeChangeWarnRows. */
export const ChangeColumnTypeResultSchema = z.object({
  ok: z.boolean(),
  rowCount: z.number(),
  failures: z.array(z.object({ rowId: z.string(), value: z.unknown() })),
  warnings: z.array(z.string()),
});
export type ChangeColumnTypeResult = z.infer<typeof ChangeColumnTypeResultSchema>;

export const SetColumnOptionsRequestSchema = z.strictObject({ choices: z.array(SelectOptionSchema) });
export type SetColumnOptionsRequest = z.infer<typeof SetColumnOptionsRequestSchema>;

export const SetConstraintRequestSchema = z.strictObject({ value: z.boolean(), dryRun: z.boolean().optional() });
export type SetConstraintRequest = z.infer<typeof SetConstraintRequestSchema>;

export const ConstraintChangeResultSchema = z.object({
  applied: z.boolean(),
  violators: z.array(z.object({ rowId: z.string(), value: z.unknown() })),
});
export type ConstraintChangeResult = z.infer<typeof ConstraintChangeResultSchema>;

export const ReorderRequestSchema = z.strictObject({ ids: z.array(z.string()) });
export type ReorderRequest = z.infer<typeof ReorderRequestSchema>;

/** CE-A3 A3.3b: reveal one masked cell. The reason is the accountability record (10–500 trimmed characters, checked server-side). */
export const UnmaskRequestSchema = z.strictObject({ reason: z.string().max(2000) });
export type UnmaskRequest = z.infer<typeof UnmaskRequestSchema>;
export const UnmaskResponseSchema = z.object({ value: CellValueSchema });
export type UnmaskResponse = z.infer<typeof UnmaskResponseSchema>;

/** SP-CB-01 slice 6: `POST /v1/tables/:id/sensitive-backfill`. Names two columns of the table by key, never a value. */
export const SensitiveBackfillRequestSchema = z.strictObject({ sourceKey: z.string().min(1).max(64), targetKey: z.string().min(1).max(64) });
export type SensitiveBackfillRequest = z.infer<typeof SensitiveBackfillRequestSchema>;
/** Counts only (never a value). `skippedArchived`/`skippedLocked`: rows the row writer cannot change; they are reported so the operator can resolve them before dropping the plain column. */
export const SensitiveBackfillCountsSchema = z.object({
  scanned: z.number().int(),
  sealed: z.number().int(),
  skippedEmpty: z.number().int(),
  skippedInvalid: z.number().int(),
  alreadySet: z.number().int(),
  skippedArchived: z.number().int(),
  skippedLocked: z.number().int(),
  /** Rows whose write failed for a deterministic, per-row reason (a constraint, a rule); counted so one bad row does not stop the run. */
  skippedFailed: z.number().int(),
});
export type SensitiveBackfillCounts = z.infer<typeof SensitiveBackfillCountsSchema>;
export const SensitiveBackfillStatusSchema = z.object({
  runId: z.string(),
  state: z.enum(['running', 'finished', 'failed', 'aborted']),
  counts: SensitiveBackfillCountsSchema,
  /** A short machine code for a failed or aborted run; never request text. */
  reason: z.string().nullable(),
  /** True only when the run finished and no row was skipped as invalid, archived, locked or failed: the plain column may be dropped (after the operator's own checks). */
  clean: z.boolean(),
});
export type SensitiveBackfillStatus = z.infer<typeof SensitiveBackfillStatusSchema>;
