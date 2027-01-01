import { z } from 'zod';

// Typed contracts (D13): the TypeSchema model. Wave 0 Task 2 defines the types and the zod schema because DTOs embed
// TypeSchema; the functions (validate, columnTypeSchema, fromColumns, validateCell) are Task 3.

export type WbType =
  | 'text' | 'long_text' | 'number' | 'currency' | 'date' | 'datetime' | 'boolean' | 'email' | 'url' | 'phone'
  | 'select' | 'multi_select' | 'member' | 'link' | 'file' | 'status' | 'object' | 'list';
const WB_TYPES = [
  'text', 'long_text', 'number', 'currency', 'date', 'datetime', 'boolean', 'email', 'url', 'phone',
  'select', 'multi_select', 'member', 'link', 'file', 'status', 'object', 'list',
] as const satisfies readonly WbType[];

export type JsonType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null';

/** JSON Schema subset + extensions; stored as-is in jsonb. Nullable = `type` array containing 'null'. */
export interface TypeSchema {
  type: JsonType | JsonType[];
  'x-wb-type': WbType;
  'x-wb-options'?: string[];
  'x-wb-table'?: string;
  'x-wb-workflow'?: string;
  enum?: unknown[];
  format?: 'date' | 'date-time' | 'email' | 'uri' | 'uuid';
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  multipleOf?: number;
  properties?: Record<string, TypeSchema>;
  required?: string[];
  additionalProperties?: false;
  items?: TypeSchema;
  title?: string;
  description?: string;
}

const JsonTypeEnum = z.enum(['string', 'number', 'boolean', 'object', 'array', 'null']);

export const TypeSchemaSchema: z.ZodType<TypeSchema> = z.lazy(() =>
  z.strictObject({
    type: z.union([JsonTypeEnum, z.array(JsonTypeEnum).min(1)]),
    'x-wb-type': z.enum(WB_TYPES),
    'x-wb-options': z.array(z.string()).optional(),
    'x-wb-table': z.string().optional(),
    'x-wb-workflow': z.string().optional(),
    enum: z.array(z.unknown()).optional(),
    format: z.enum(['date', 'date-time', 'email', 'uri', 'uuid']).optional(),
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().nonnegative().optional(),
    pattern: z.string().optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    multipleOf: z.number().positive().optional(),
    properties: z.record(z.string(), TypeSchemaSchema).optional(),
    required: z.array(z.string()).optional(),
    additionalProperties: z.literal(false).optional(),
    items: TypeSchemaSchema.optional(),
    title: z.string().optional(),
    description: z.string().optional(),
  }),
);

export interface TypeIssue {
  path: string;
  expected: string;
  message: string;
}
export const TypeIssueSchema = z.object({ path: z.string(), expected: z.string(), message: z.string() });

export type ValidationResult<T = unknown> = { ok: true; value: T } | { ok: false; issues: TypeIssue[] };
