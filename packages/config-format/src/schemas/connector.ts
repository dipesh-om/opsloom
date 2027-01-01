import { z } from 'zod';
import { ConnectorInputSchema } from '@wb/types';
import { FileKeySchema, SecretRefSchema } from './common.ts';

/** `connectors/<connector>/connector.yaml`. `baseUrl` may hold `${NAME}`; the credential is a secret name only. */
export const ConnectorFileSchema = z.strictObject({
  ...ConnectorInputSchema.shape,
  key: FileKeySchema,
  secret: SecretRefSchema.optional(),
});
export type ConnectorFile = z.infer<typeof ConnectorFileSchema>;
