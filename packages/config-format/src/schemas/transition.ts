import { z } from 'zod';
import { JsonLogicSchema, MappingTargetSchema, NamedCheckSchema, PreCallSchema, TransformSchema } from '@wb/types';
import { FileKeySchema } from './common.ts';
import { CommitEffectFileSchema } from './commit-effect.ts';

const keyStr = z.string().min(1).max(200);

/** `workflows/<workflow>/transitions/<transition>.yaml`: the transition of the `wb.workflow` document, one file each. */
export const TransitionFileSchema = z.strictObject({
  key: FileKeySchema,
  name: z.string().min(1),
  fromStateKey: keyStr.nullable(),
  toStateKey: keyStr,
  formKey: z.string().nullable(),
  inputSchema: z.unknown().nullable(),
  isAutomatic: z.boolean(),
  priority: z.number().int().min(0),
  checks: z.array(NamedCheckSchema),
  preCalls: z.array(PreCallSchema),
  transforms: z.array(TransformSchema),
  mappings: z.record(z.string(), MappingTargetSchema),
  allowedRoles: z.array(z.string()),
  condition: JsonLogicSchema.nullable(),
  /** SP-CB-06: a hub limit that a broader row scope and an edit of `condition` do not lift. Left out of the file when there is none. */
  hubScope: JsonLogicSchema.nullable().optional(),
  requireAssignee: z.boolean(),
  fourEyes: z.unknown().nullable(),
  escalateAfterHours: z.number().int().nullable(),
  escalationRoles: z.array(z.string()),
  onPrecheckFailure: z.object({ notify: z.array(z.string()).optional(), fireTransition: z.string().optional() }).nullable(),
  readAs: z.enum(['actor', 'workflow']),
  commitEffects: z.array(CommitEffectFileSchema).max(10),
  systemOnly: z.boolean(),
  /** Offered in the bulk bar with its form shown once. Left out of the file when false. */
  bulkCapable: z.boolean().optional(),
  /** Offered, but does not make the record a task. Left out of the file when false. */
  optional: z.boolean().optional(),
});
export type TransitionFile = z.infer<typeof TransitionFileSchema>;
