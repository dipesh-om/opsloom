import { z } from 'zod';
import { RuleTestSchema } from '@wb/types';

/** `rules/<rule>/tests.yaml` */
export const RuleTestsFileSchema = z.strictObject({ tests: z.array(RuleTestSchema) });
export type RuleTestsFile = z.infer<typeof RuleTestsFileSchema>;
