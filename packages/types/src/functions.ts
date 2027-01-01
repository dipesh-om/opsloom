import { z } from 'zod';
import { FilterClauseSchema, SortSpecSchema } from './query/filters.ts';
import { TypeSchemaSchema } from './schema/model.ts';

export const FUNCTION_LIMITS = Object.freeze({
  cpuMs: 100,
  memoryBytes: 16 * 1024 * 1024,
  maxQueryBindings: 10,
  maxRows: 5000,
  bindingTimeoutMs: 2000,
});

export type BindingKind = 'row' | 'run' | 'form' | 'actor' | 'calls' | 'lookup' | 'query' | 'schema';
export const BindingKindEnum = z.enum(['row', 'run', 'form', 'actor', 'calls', 'lookup', 'query', 'schema']);

export const BindingSchema = z.object({
  name: z.string().min(1),
  kind: BindingKindEnum,
  table: z.string().optional(),
  column: z.string().optional(),
  expr: z.string().optional(),
  filters: z.array(FilterClauseSchema).optional(),
  sort: SortSpecSchema.optional(),
  limit: z.number().int().min(1).max(FUNCTION_LIMITS.maxRows).optional(),
  tables: z.array(z.string()).optional(),
});
export type Binding = z.infer<typeof BindingSchema>;

export type FunctionContext = 'form' | 'check' | 'transform' | 'post_action' | 'inflow';
export const FunctionContextEnum = z.enum(['form', 'check', 'transform', 'post_action', 'inflow']);

export const FunctionDefinitionSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  publishedVersionId: z.string().nullable(),
  archivedAt: z.string().nullable(),
});
export type FunctionDefinition = z.infer<typeof FunctionDefinitionSchema>;

export const FunctionTestCaseSchema = z.object({
  name: z.string(),
  input: z.unknown(),
  fixtures: z.record(z.string(), z.unknown()).optional(),
  expect: z.unknown(),
});
export type FunctionTestCase = z.infer<typeof FunctionTestCaseSchema>;

const VersionStatusEnum = z.enum(['draft', 'published', 'archived']);

export const FunctionVersionSchema = z.object({
  id: z.string(),
  functionId: z.string(),
  version: z.number(),
  status: VersionStatusEnum,
  inputSchema: TypeSchemaSchema,
  outputSchema: TypeSchemaSchema,
  code: z.string(),
  tests: z.array(FunctionTestCaseSchema),
  publishedAt: z.string().nullable(),
});
export type FunctionVersion = z.infer<typeof FunctionVersionSchema>;

const RowRefInputSchema = z.strictObject({ tableId: z.string(), rowId: z.string() });

export const RunFunctionRequestSchema = z.strictObject({
  versionId: z.string(),
  bindings: z.array(z.strictObject(BindingSchema.shape)),
  input: z.unknown().optional(),
  fixtures: z.record(z.string(), z.unknown()).optional(),
  context: FunctionContextEnum,
  rowRef: RowRefInputSchema.optional(),
});
export type RunFunctionRequest = z.infer<typeof RunFunctionRequestSchema>;

const RunFunctionErrorSchema = z.object({
  code: z.enum(['function_error', 'function_timeout', 'type_mismatch']),
  message: z.string(),
});

export const RunFunctionResultSchema = z.object({
  ok: z.boolean(),
  output: z.unknown().optional(),
  error: RunFunctionErrorSchema.optional(),
  durationMs: z.number(),
});
export type RunFunctionResult = z.infer<typeof RunFunctionResultSchema>;

export const ResolveBindingsRequestSchema = z.strictObject({
  bindings: z.array(z.strictObject(BindingSchema.shape)),
  rowRef: RowRefInputSchema.optional(),
  form: z.record(z.string(), z.unknown()).optional(),
});
export type ResolveBindingsRequest = z.infer<typeof ResolveBindingsRequestSchema>;

export const ResolvedBindingsSchema = z.object({ values: z.record(z.string(), z.unknown()) });
export type ResolvedBindings = z.infer<typeof ResolvedBindingsSchema>;

export const CreateFunctionRequestSchema = z.strictObject({
  key: z.string().min(1),
  name: z.string().trim().min(1),
  description: z.string().optional(),
});
export type CreateFunctionRequest = z.infer<typeof CreateFunctionRequestSchema>;

/** PATCH /v1/functions/:id (PQ-G25): the description is the only editable field of a function; `null` clears it. */
export const UpdateFunctionRequestSchema = z.strictObject({
  description: z.string().nullable(),
});
export type UpdateFunctionRequest = z.infer<typeof UpdateFunctionRequestSchema>;

export const SaveFunctionVersionRequestSchema = z.strictObject({
  inputSchema: TypeSchemaSchema,
  outputSchema: TypeSchemaSchema,
  code: z.string(),
  tests: z.array(z.strictObject(FunctionTestCaseSchema.shape)),
});
export type SaveFunctionVersionRequest = z.infer<typeof SaveFunctionVersionRequestSchema>;

export const FunctionTestReportSchema = z.object({
  ok: z.boolean(),
  results: z.array(
    z.object({
      name: z.string(),
      ok: z.boolean(),
      output: z.unknown().optional(),
      error: RunFunctionErrorSchema.optional(),
      diff: z.string().optional(),
      durationMs: z.number(),
    }),
  ),
});
export type FunctionTestReport = z.infer<typeof FunctionTestReportSchema>;

export const FunctionDetailDTOSchema = z.object({
  function: FunctionDefinitionSchema,
  versions: z.array(FunctionVersionSchema),
  draftVersionId: z.string().nullable(),
  usedBy: z.array(
    z.object({
      kind: z.enum(['form', 'transition', 'emitter', 'sync']),
      id: z.string(),
      name: z.string(),
      versionId: z.string().nullable(),
    }),
  ),
});
export type FunctionDetailDTO = z.infer<typeof FunctionDetailDTOSchema>;
