import { z } from 'zod';
import { JsonLogicSchema } from './access.ts';
import { TypeSchemaSchema } from './schema/model.ts';

export type AuthType = 'none' | 'api_key_header' | 'api_key_query' | 'bearer' | 'basic' | 'oauth2_client_credentials';
export const AuthTypeEnum = z.enum(['none', 'api_key_header', 'api_key_query', 'bearer', 'basic', 'oauth2_client_credentials']);

const connectorShape = {
  key: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable(),
  baseUrl: z.string(),
  authType: AuthTypeEnum,
  authConfig: z.record(z.string(), z.unknown()).describe('Shape by authType: api_key_header {header}, api_key_query {param}, basic {username}, oauth2_client_credentials {tokenUrl, clientId, scope?}. clientId is text, or {secret: NAME} to link a named secret; a link can only be set by a config apply (the REST create and patch refuse it with 422).'),
  defaultHeaders: z.record(z.string(), z.string()),
  timeoutMs: z.number().int().positive(),
};

/** `enabled: false` is a connector that exists but is switched off: no operation of it is run (SP-CB-02). */
export const ConnectorDTOSchema = z.object({ id: z.string(), ...connectorShape, hasSecret: z.boolean(), enabled: z.boolean(), managed: z.boolean().optional() });
export type ConnectorDTO = z.infer<typeof ConnectorDTOSchema>;

/** Omit<ConnectorDTO, 'id'|'hasSecret'> with `enabled` optional; PATCH accepts Partial (ConnectorInputSchema.partial()). */
/** `enabled` is optional: absent means on at create and unchanged at update (old config files and clients keep working). */
export const ConnectorInputSchema = z.strictObject({ ...connectorShape, enabled: z.boolean().optional() });
export type ConnectorInput = z.infer<typeof ConnectorInputSchema>;

export const OperationInputDefSchema = z.object({
  key: z.string().min(1),
  label: z.string(),
  type: z.enum(['string', 'number', 'boolean', 'object', 'array', 'any']),
  required: z.boolean(),
});
export type OperationInputDef = z.infer<typeof OperationInputDefSchema>;

const operationShape = {
  key: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string(),
  query: z.record(z.string(), z.unknown()),
  headers: z.record(z.string(), z.unknown()),
  body: z.unknown(),
  inputs: z.array(OperationInputDefSchema),
  outputMapping: z.record(z.string(), z.string()),
  outputSchema: TypeSchemaSchema.nullable(),
  successCondition: JsonLogicSchema.nullable(),
  errorMessage: z.string().nullable(),
  readOnly: z.boolean(),
  /** (Rev 7 H1) upstream honours Idempotency-Key; in_flight redelivery re-sends, else → reconcile */
  idempotent: z.boolean(),
};

export const IntegrationOperationSchema = z.object({
  id: z.string(),
  connectorId: z.string(),
  ...operationShape,
  inputSchema: TypeSchemaSchema,
});
export type IntegrationOperation = z.infer<typeof IntegrationOperationSchema>;

/** Omit<IntegrationOperation, 'id'|'connectorId'|'inputSchema'> (inputSchema is derived from inputs); PATCH accepts Partial. */
export const OperationInputSchema = z.strictObject(operationShape);
export type OperationInput = z.infer<typeof OperationInputSchema>;

export const ExecuteRequestSchema = z.strictObject({
  workspace_id: z.string(),
  operation: z.string().min(1),
  inputs: z.record(z.string(), z.unknown()),
  row_ref: z.strictObject({ table_id: z.string(), row_id: z.string() }).optional(),
  run_id: z.string().optional(),
  test: z.boolean().optional(),
  /** default 'form_action'; ledger context of browser calls */
  context: z.enum(['form_action', 'options', 'verification']).optional(),
});
export type ExecuteRequest = z.infer<typeof ExecuteRequestSchema>;

export const ExecuteResultSchema = z.object({
  call_id: z.string(),
  ok: z.boolean(),
  status: z.number().nullable(),
  output: z.unknown(),
  error: z.string().nullable(),
  raw: z.object({ url: z.string(), headers: z.record(z.string(), z.string()), body: z.unknown(), duration_ms: z.number() }).optional(),
  /** Set when `ok` is false (Rev 7b F2): whether a retry can help. Track-local; not part of the HTTP contract's required fields. */
  responseClass: z.enum(['retryable', 'unknown', 'permanent']).optional(),
});
export type ExecuteResult = z.infer<typeof ExecuteResultSchema>;

export const IntegrationCallDTOSchema = z.object({
  id: z.string(),
  operationKey: z.string(),
  connectorKey: z.string(),
  actorId: z.string().nullable(),
  ok: z.boolean(),
  statusCode: z.number().nullable(),
  error: z.string().nullable(),
  durationMs: z.number(),
  context: z.string(),
  createdAt: z.string(),
});
export type IntegrationCallDTO = z.infer<typeof IntegrationCallDTOSchema>;

export const SetSecretRequestSchema = z.strictObject({ secret: z.string().min(1) });
export type SetSecretRequest = z.infer<typeof SetSecretRequestSchema>;
