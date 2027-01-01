import { z } from 'zod';
import {
  CodeBodySchema,
  DecisionTableBodySchema,
  ExpressionBodySchema,
  RuleInputDeclSchema,
  RuleOutputDeclSchema,
  RuleParamDeclSchema,
  TermListBodySchema,
} from '@wb/types';
import { DraftOnlySchema, FileKeySchema } from './common.ts';

const NameSchema = z.string().regex(/^[a-z][a-z0-9_]{1,40}$/, 'invalid_key');

const base = {
  key: FileKeySchema,
  /** `draft-only`: the object has no published version; the file holds a stub and an apply leaves the object alone. Absent means published. */
  status: DraftOnlySchema.optional(),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  /** date (YYYY-MM-DD) the version in this file takes effect */
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  inputs: z.record(NameSchema, RuleInputDeclSchema),
  params: z.record(NameSchema, RuleParamDeclSchema),
  output: RuleOutputDeclSchema,
};

/** `rules/<rule>/rule.yaml`: the latest published version; its tests are in `tests.yaml`. */
export const RuleFileSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('expression'), body: ExpressionBodySchema }),
  z.strictObject({ ...base, kind: z.literal('decision_table'), body: DecisionTableBodySchema }),
  z.strictObject({ ...base, kind: z.literal('term_list'), body: TermListBodySchema }),
  z.strictObject({ ...base, kind: z.literal('code'), body: CodeBodySchema }),
]);
export type RuleFile = z.infer<typeof RuleFileSchema>;
