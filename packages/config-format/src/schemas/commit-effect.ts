import { z } from 'zod';
import { checkCommitEffect, commitEffectShape } from '@wb/types';
import type { CommitEffect } from '@wb/types';

/**
 * A commit effect as a file holds it: the `CommitEffectSchema` of `@wb/types`, except that a `for_each` may leave out `table` (it has none
 * of its own; the model carries `''`, as `ledger_post` does). Any other kind that names no table is refused here, not left for the apply.
 */
export const CommitEffectFileSchema: z.ZodType<CommitEffect, unknown> = z
  .object({
    ...commitEffectShape,
    table: z.string().default(''),
    effect: z.lazy(() => CommitEffectFileSchema).optional(),
  })
  .superRefine((e, ctx) => {
    checkCommitEffect(e as CommitEffect, ctx);
    if (e.table === '' && (e.kind === 'create_row' || e.kind === 'update_row' || e.kind === 'fire_transition'))
      ctx.addIssue({ code: 'custom', path: ['table'], message: `a ${e.kind} effect needs a table` });
  });
