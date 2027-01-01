import { z } from 'zod';
import { FunctionRefSchema, MappingTargetSchema } from './pipeline.ts';
import type { FunctionRef, MappingTarget } from './pipeline.ts';
import { RuleAsOfSchema, RuleInputMappingSchema } from './rules.ts';
import type { RuleAsOf, RuleInputMapping } from './rules.ts';

// Stage 4b of the transition pipeline. A transform runs a function or a rule (Track R Task 56) and maps the fields of its
// output into columns or the run context. The union is told apart by the member it has: `function` or `rule`.

const FunctionTransformSchema = z.object({
  key: z.string().min(1),
  function: FunctionRefSchema,
  map: z.record(z.string(), MappingTargetSchema),
});

/** `inputs`: rule input name → where its value comes from (`{column}`, `{link, column}`, `{input}`, `{run}`, `{actor}`, `{calls}`, `{transforms}`, `{const}`, `{expr}`). `pin: null` follows the version in force. */
const RuleTransformSchema = z.object({
  key: z.string().min(1),
  rule: z.string().min(1),
  pin: z.number().int().positive().nullable().optional(),
  inputs: RuleInputMappingSchema,
  asOf: RuleAsOfSchema.optional(),
  map: z.record(z.string(), MappingTargetSchema),
});

export type FunctionTransform = { key: string; function: FunctionRef; map: Record<string, MappingTarget> };
export type RuleTransform = { key: string; rule: string; pin?: number | null; inputs: RuleInputMapping; asOf?: RuleAsOf; map: Record<string, MappingTarget> };
export type Transform = FunctionTransform | RuleTransform;

export const TransformSchema: z.ZodType<Transform> = z.union([FunctionTransformSchema, RuleTransformSchema]);
