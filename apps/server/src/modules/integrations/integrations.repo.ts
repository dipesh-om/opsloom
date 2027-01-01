import { Injectable } from '@nestjs/common';
import {
  type ConnectorDTO,
  type ConnectorInput,
  type IntegrationOperation,
  type JsonLogic,
  type OperationInputDef,
  TypeSchemaSchema,
} from '@wb/types';
import { type Selectable, type Transaction } from 'kysely';
import type { Connectors, ConnectorOperations, DB } from '../../db/schema.generated';
import { deriveInputSchema } from './operation-schema';

/** `wb_app` holds column grants on connectors that exclude `secret_id`: `select *` / `returning *` are refused, name these. */
const CONNECTOR_COLS = [
  'workspace_id', 'id', 'key', 'name', 'description', 'base_url', 'auth_type', 'auth_config', 'default_headers', 'timeout_ms', 'has_secret', 'enabled',
] as const;

export type ConnectorRow = Pick<Selectable<Connectors>, (typeof CONNECTOR_COLS)[number]>;
export type OperationRow = Selectable<ConnectorOperations>;

export const toConnector = (r: ConnectorRow): ConnectorDTO => ({
  id: r.id,
  key: r.key,
  name: r.name,
  description: r.description,
  baseUrl: r.base_url,
  authType: r.auth_type as ConnectorDTO['authType'],
  authConfig: r.auth_config as Record<string, unknown>,
  defaultHeaders: r.default_headers as Record<string, string>,
  timeoutMs: r.timeout_ms,
  hasSecret: r.has_secret === true,
  enabled: r.enabled,
});

export const toOperation = (r: OperationRow): IntegrationOperation => {
  // the column is `not null default '{}'`: an operation without an output schema stores `{}`
  const out = TypeSchemaSchema.safeParse(r.output_schema);
  return {
    id: r.id,
    connectorId: r.connector_id,
    key: r.key,
    name: r.name,
    description: r.description,
    method: r.method as IntegrationOperation['method'],
    path: r.path,
    query: r.query as Record<string, unknown>,
    headers: r.headers as Record<string, unknown>,
    body: r.body,
    inputs: r.inputs as OperationInputDef[],
    // derived again from `inputs` (validated on write) rather than trusting whatever the column holds
    inputSchema: deriveInputSchema(r.inputs as OperationInputDef[]),
    outputMapping: r.output_mapping as Record<string, string>,
    outputSchema: out.success ? out.data : null,
    successCondition: r.success_condition as JsonLogic | null,
    errorMessage: r.error_message,
    readOnly: r.read_only,
    idempotent: r.idempotent,
  };
};

/** The writable operation columns (jsonb values are already JSON text). */
export interface OperationValues {
  key: string;
  name: string;
  description: string | null;
  method: string;
  path: string;
  query: string;
  headers: string;
  body: string | null;
  inputs: string;
  inputSchema: string;
  outputMapping: string;
  outputSchema: string;
  successCondition: string | null;
  errorMessage: string | null;
  readOnly: boolean;
  idempotent: boolean;
}

const opColumns = (v: OperationValues) => ({
  key: v.key,
  name: v.name,
  description: v.description,
  method: v.method,
  path: v.path,
  query: v.query,
  headers: v.headers,
  body: v.body,
  inputs: v.inputs,
  input_schema: v.inputSchema,
  output_mapping: v.outputMapping,
  output_schema: v.outputSchema,
  success_condition: v.successCondition,
  error_message: v.errorMessage,
  read_only: v.readOnly,
  idempotent: v.idempotent,
});

const json = (v: unknown): string => JSON.stringify(v);

/** Connector and operation queries. Every method takes the caller's tenant transaction (`DbService.withTenant`). */
@Injectable()
export class IntegrationsRepo {
  listConnectors(tx: Transaction<DB>, ws: string): Promise<ConnectorRow[]> {
    return tx.selectFrom('connectors').select(CONNECTOR_COLS).where('workspace_id', '=', ws).orderBy('key').execute();
  }

  /** `update` takes `for update` (serialises secret changes, patches and deletes of one connector); `share` keeps it alive while an operation is added. */
  findConnector(tx: Transaction<DB>, ws: string, id: string, lock: 'update' | 'share' | false = false): Promise<ConnectorRow | undefined> {
    const q = tx.selectFrom('connectors').select(CONNECTOR_COLS).where('workspace_id', '=', ws).where('id', '=', id);
    return (lock === 'update' ? q.forUpdate() : lock === 'share' ? q.forShare() : q).executeTakeFirst();
  }

  /** The ids of this workspace's pack connectors (payment or vendor): the console shows them read-only. */
  async packConnectorIds(tx: Transaction<DB>, ws: string): Promise<Set<string>> {
    const [pay, vendor] = await Promise.all([
      tx.selectFrom('payment_connectors').select('connector_id').where('workspace_id', '=', ws).execute(),
      tx.selectFrom('vendor_connectors').select('connector_id').where('workspace_id', '=', ws).execute(),
    ]);
    return new Set([...pay, ...vendor].map((r) => r.connector_id));
  }

  /** Track H: is this connector a payment pack's (it has a `payment_connectors` row)? Pack connectors are managed only by H. */
  async isPackConnector(tx: Transaction<DB>, ws: string, connectorId: string): Promise<boolean> {
    const pay = await tx.selectFrom('payment_connectors').select('connector_id').where('workspace_id', '=', ws).where('connector_id', '=', connectorId).executeTakeFirst();
    if (pay !== undefined) return true;
    // CE-I3: a vendor pack (Nest, Digio, Chatwoot, Uber) is a pack connector too: never run as an ordinary template
    const vendor = await tx.selectFrom('vendor_connectors').select('connector_id').where('workspace_id', '=', ws).where('connector_id', '=', connectorId).executeTakeFirst();
    return vendor !== undefined;
  }

  insertConnector(tx: Transaction<DB>, ws: string, v: ConnectorInput, createdBy: string | null): Promise<ConnectorRow> {
    return tx
      .insertInto('connectors')
      .values({
        workspace_id: ws,
        key: v.key,
        name: v.name,
        description: v.description,
        base_url: v.baseUrl,
        auth_type: v.authType,
        auth_config: json(v.authConfig),
        default_headers: json(v.defaultHeaders),
        timeout_ms: v.timeoutMs,
        enabled: v.enabled ?? true,
        created_by: createdBy,
      })
      .returning(CONNECTOR_COLS)
      .executeTakeFirstOrThrow();
  }

  updateConnector(tx: Transaction<DB>, ws: string, id: string, v: ConnectorInput): Promise<ConnectorRow> {
    return tx
      .updateTable('connectors')
      .set({
        key: v.key,
        name: v.name,
        description: v.description,
        base_url: v.baseUrl,
        auth_type: v.authType,
        auth_config: json(v.authConfig),
        default_headers: json(v.defaultHeaders),
        timeout_ms: v.timeoutMs,
        ...(v.enabled === undefined ? {} : { enabled: v.enabled }),
      })
      .where('workspace_id', '=', ws)
      .where('id', '=', id)
      .returning(CONNECTOR_COLS)
      .executeTakeFirstOrThrow();
  }

  /** Operations cascade (FK) and the `drop_connector_secret` trigger deletes the connector's own Vault secret. */
  async deleteConnector(tx: Transaction<DB>, ws: string, id: string): Promise<void> {
    await tx.deleteFrom('connectors').where('workspace_id', '=', ws).where('id', '=', id).execute();
  }

  /** `"<connector key>.<operation key>"` → the pair, or undefined (unknown connector, operation or malformed ref). */
  async findOperationByRef(tx: Transaction<DB>, ws: string, ref: string): Promise<ResolvedOperation | undefined> {
    const dot = ref.indexOf('.');
    if (dot <= 0) return undefined;
    const c = await tx.selectFrom('connectors').select(CONNECTOR_COLS).where('workspace_id', '=', ws).where('key', '=', ref.slice(0, dot)).executeTakeFirst();
    if (!c) return undefined;
    const o = await tx
      .selectFrom('connector_operations')
      .selectAll()
      .where('workspace_id', '=', ws)
      .where('connector_id', '=', c.id)
      .where('key', '=', ref.slice(dot + 1))
      .executeTakeFirst();
    return o ? { connector: toConnector(c), operation: toOperation(o) } : undefined;
  }

  listOperations(tx: Transaction<DB>, ws: string, connectorId: string): Promise<OperationRow[]> {
    return tx.selectFrom('connector_operations').selectAll().where('workspace_id', '=', ws).where('connector_id', '=', connectorId).orderBy('key').execute();
  }

  findOperation(tx: Transaction<DB>, ws: string, id: string, lock: boolean = false): Promise<OperationRow | undefined> {
    const q = tx.selectFrom('connector_operations').selectAll().where('workspace_id', '=', ws).where('id', '=', id);
    return (lock ? q.forUpdate() : q).executeTakeFirst();
  }

  insertOperation(tx: Transaction<DB>, ws: string, connectorId: string, v: OperationValues): Promise<OperationRow> {
    return tx
      .insertInto('connector_operations')
      .values({ workspace_id: ws, connector_id: connectorId, ...opColumns(v) })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  updateOperation(tx: Transaction<DB>, ws: string, id: string, v: OperationValues): Promise<OperationRow> {
    return tx.updateTable('connector_operations').set(opColumns(v)).where('workspace_id', '=', ws).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
  }

  async deleteOperation(tx: Transaction<DB>, ws: string, id: string): Promise<void> {
    await tx.deleteFrom('connector_operations').where('workspace_id', '=', ws).where('id', '=', id).execute();
  }
}

export const toJson = json;

/** An operation with its connector, as the executor reads them. */
export interface ResolvedOperation {
  connector: ConnectorDTO;
  operation: IntegrationOperation;
}

