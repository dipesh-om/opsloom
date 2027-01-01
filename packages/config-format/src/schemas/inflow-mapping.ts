import { z } from 'zod';
import { FunctionRefSchema, JsonLogicSchema, RuleInputMappingSchema } from '@wb/types';

/** One mapped field: a `$.path` into the record, the target column (key of the sync's table) and an optional transform. */
export const MappingEntrySchema = z.strictObject({
  source: z.string().min(1),
  column: z.string().min(1),
  /** A link column only: the key of a unique column of the linked table; the source value is that column's value of the row to link. */
  matchBy: z.string().min(1).optional(),
  transform: z
    .union([
      FunctionRefSchema,
      z.strictObject({ rule: z.string().min(1), pin: z.number().int().positive().nullable().optional(), inputs: RuleInputMappingSchema.optional() }),
      z.strictObject({ expression: JsonLogicSchema }),
    ])
    .optional(),
});

/** `inflows/<sync>/mapping.yaml` */
export const InflowMappingFileSchema = z.strictObject({ mapping: z.array(MappingEntrySchema) });
export type InflowMappingFile = z.infer<typeof InflowMappingFileSchema>;
