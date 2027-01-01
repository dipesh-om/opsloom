import { z } from 'zod';
import { LocationValueSchema, type LocationValue } from './location.ts';
import { PhotoChecklistValueSchema, type PhotoChecklistValue } from './photo-checklist.ts';
import { RuleIssueSchema } from './rule-issue.ts';

// Internal module: the cell and row base types of §5 rows.ts. They live here (and rows.ts re-exports them) so that
// columns.ts, query/filters.ts, pipeline.ts and events.ts can use them without an import cycle through rows.ts.

export type RowOrigin = 'ui' | 'api' | 'workflow' | 'inflow' | 'import' | 'recompute' | 'migration';
/** `migration` is never accepted from a request: only the migration module (CE-M1) writes it, with a batch token. */
export const RowOriginEnum = z.enum(['ui', 'api', 'workflow', 'inflow', 'import', 'recompute', 'migration']);

export const FileRefSchema = z.object({ path: z.string(), name: z.string(), size: z.number(), mime: z.string() });
export interface FileRef {
  path: string;
  name: string;
  size: number;
  mime: string;
}

export const LinkRefSchema = z.object({ id: z.string(), title: z.string().nullable() });
export interface LinkRef {
  id: string;
  title: string | null;
}

/** Read shape: link → LinkRef, member → user id, multi_select → string[]. */
export type CellValue = string | number | boolean | string[] | FileRef[] | LinkRef | PhotoChecklistValue | LocationValue | null;
export const CellValueSchema: z.ZodType<CellValue> = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
  z.array(FileRefSchema),
  LinkRefSchema,
  PhotoChecklistValueSchema,
  LocationValueSchema,
  z.null(),
]);

/** By column key; link accepts a row id string; validated by validateCell. */
export type RowValuesInput = Record<string, unknown>;
export const RowValuesInputSchema = z.record(z.string(), z.unknown());

export const RowDTOSchema = z.object({
  id: z.string(),
  rowNo: z.number(),
  displayId: z.string(),
  version: z.number(),
  createdAt: z.string(),
  createdBy: z.string().nullable(),
  updatedAt: z.string(),
  updatedBy: z.string().nullable(),
  archivedAt: z.string().nullable(),
  values: z.record(z.string(), CellValueSchema), // hidden columns absent
  masked: z.array(z.string()).optional(), // CE-A3: keys of `values` that hold a masked rendering (a fixed-width string), absent when none
  locked: z.array(z.string()).optional(), // keys of columns the reader may edit but this row's workflow state locks (list and detail reads only), absent when none
  ruleIssues: z.array(RuleIssueSchema), // calc and check issues (0013), [] when none
  rulesVersion: z.string().optional(), // Track R Task 58: only on the answer of a form save; a hash of the rule versions the form calls
  computed: z.record(z.string(), z.unknown()).optional(), // Track R Task 58: the values of the form's server-only computed fields, on the same answer
});
export type RowDTO = z.infer<typeof RowDTOSchema>;
