import { z } from 'zod';
import { FunctionTestCaseSchema } from '@wb/types';

/** `functions/<function>/tests.yaml` */
export const FunctionTestsFileSchema = z.strictObject({ tests: z.array(z.strictObject(FunctionTestCaseSchema.shape)) });
export type FunctionTestsFile = z.infer<typeof FunctionTestsFileSchema>;
