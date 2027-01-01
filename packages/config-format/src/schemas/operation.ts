import { z } from 'zod';
import { OperationInputSchema } from '@wb/types';
import { FileKeySchema } from './common.ts';

/** `connectors/<connector>/operations/<operation>.yaml`: the operation input of the API (the derived `inputSchema` is not written). */
export const OperationFileSchema = z.strictObject({ ...OperationInputSchema.shape, key: FileKeySchema });
export type OperationFile = z.infer<typeof OperationFileSchema>;
