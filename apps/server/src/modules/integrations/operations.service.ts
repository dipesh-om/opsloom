import { Injectable } from '@nestjs/common';
import {
  type IntegrationOperation,
  type OperationInput,
  type OperationInputDef,
  OperationInputSchema,
  type TypeIssue,
  type TypeSchema,
} from '@wb/types';
import { z } from 'zod';
import type { Transaction } from 'kysely';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { assertPermission } from '../tables/permission';
import { AuditService } from '../workspace/audit.service';
import { assertHeaders, authHeaderOf, assertKey, invalidField, packConflict, UNSAFE_URL_CHARS } from './connectors.service';
import { deriveInputSchema } from './operation-schema';
import { IntegrationsRepo, type OperationRow, toJson, toOperation, type OperationValues } from './integrations.repo';

/** `PATCH /v1/operations/:id` body: every field of `OperationInput`, all optional. */
export const OperationPatchSchema = OperationInputSchema.partial();
export { deriveInputSchema };
export type OperationPatch = z.output<typeof OperationPatchSchema>;

const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');

/** `output_mapping` and `output_schema` must name the same keys when both are non-empty. Throws `422 type_mismatch`. */
function assertOutputAgrees(mapping: Record<string, string>, schema: TypeSchema | null): void {
  const mapped = Object.keys(mapping);
  const described = Object.keys(schema?.properties ?? {});
  if (mapped.length === 0 || described.length === 0) return;
  const issues: TypeIssue[] = [
    ...mapped.filter((k) => !described.includes(k)).map((k) => ({ path: `outputSchema.properties.${k}`, expected: 'a property for this output_mapping key', message: `output_mapping key ${k} has no property in output_schema` })),
    ...described.filter((k) => !mapped.includes(k)).map((k) => ({ path: `outputMapping.${k}`, expected: 'an output_mapping entry for this property', message: `output_schema property ${k} has no key in output_mapping` })),
  ];
  if (issues.length === 0) return;
  throw new PlatformError('type_mismatch', `output_schema properties differ from output_mapping keys (${issues.length} issue${issues.length === 1 ? '' : 's'})`, {
    boundary: 'operation.output_schema',
    issues,
  });
}

/** The path is empty or a path on the connector's host: a leading `//` or `/\` would read as a scheme-relative URL. */
function assertPath(path: string): void {
  if (path !== '' && !(path.startsWith('/') && !/^\/[/\\]/.test(path) && !UNSAFE_URL_CHARS.test(path))) {
    throw invalidField('path', 'path must be empty or start with a single / and carry no whitespace, control character or backslash');
  }
}

const INPUT_KEY_RE = /^[a-z][a-z0-9_]{1,40}$/;
function assertInputKeys(inputs: OperationInputDef[]): void {
  const seen = new Set<string>();
  for (const i of inputs) {
    if (!INPUT_KEY_RE.test(i.key)) throw invalidField('inputs', 'input keys must match ^[a-z][a-z0-9_]{1,40}$');
    if (seen.has(i.key)) throw invalidField('inputs', `duplicate input key ${i.key}`);
    seen.add(i.key);
  }
}

/** Validates the whole operation and turns it into column values (with the derived `input_schema`). */
function toValues(op: OperationInput, authHeader: string | null): OperationValues {
  assertKey(op.key);
  assertPath(op.path);
  assertInputKeys(op.inputs);
  assertHeaders('headers', op.headers, authHeader);
  assertOutputAgrees(op.outputMapping, op.outputSchema);
  return {
    key: op.key,
    name: op.name,
    description: op.description,
    method: op.method,
    path: op.path,
    query: toJson(op.query),
    headers: toJson(op.headers),
    body: op.body === undefined || op.body === null ? null : toJson(op.body),
    inputs: toJson(op.inputs),
    inputSchema: toJson(deriveInputSchema(op.inputs)),
    outputMapping: toJson(op.outputMapping),
    outputSchema: toJson(op.outputSchema ?? {}),
    successCondition: op.successCondition === null ? null : toJson(op.successCondition),
    errorMessage: op.errorMessage,
    readOnly: op.readOnly,
    // a read-only operation has no side effect to repeat: it is idempotent by definition
    idempotent: op.idempotent || op.readOnly,
  };
}

const asInput = (o: IntegrationOperation): OperationInput => {
  const { id: _id, connectorId: _c, inputSchema: _s, ...input } = o;
  return input;
};

/** Connector operations (Track O Task 13). `manage_integrations` for every write; reads need membership. */
@Injectable()
export class OperationsService {
  constructor(
    private readonly db: DbService,
    private readonly repo: IntegrationsRepo,
    private readonly audit: AuditService,
  ) {}

  list(ctx: TenantContext, connectorId: string): Promise<IntegrationOperation[]> {
    return this.db.withTenant(ctx, async (tx) => {
      if (!(await this.repo.findConnector(tx, ctx.workspaceId, connectorId))) throw notFound();
      return (await this.repo.listOperations(tx, ctx.workspaceId, connectorId)).map(toOperation);
    });
  }

  /** A taken key on the connector → 409 `duplicate_key`; output schema/mapping disagreement → 422 `type_mismatch`. */
  create(ctx: TenantContext, connectorId: string, req: OperationInput): Promise<IntegrationOperation> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      return this.createInTx(tx, ctx, connectorId, req);
    });
  }

  /** Transaction-composable `create` (config apply): NO permission check; the validation, the stored key (the one of `req`) and the audit entry are the public method's. */
  async createInTx(tx: Transaction<DB>, ctx: TenantContext, connectorId: string, req: OperationInput): Promise<IntegrationOperation> {
    assertTxWorkspace(tx, ctx);
    const conn = await this.repo.findConnector(tx, ctx.workspaceId, connectorId, 'share');
    if (!conn) throw notFound();
    if (await this.repo.isPackConnector(tx, ctx.workspaceId, connectorId)) throw packConflict();
    const row: OperationRow = await this.repo.insertOperation(tx, ctx.workspaceId, connectorId, toValues(req, authHeaderOf(conn.auth_config)));
    await this.audit.write(tx, ctx, { action: 'connector_operation.created', targetType: 'connector_operation', targetId: row.id, data: { connectorId, key: row.key } });
    return toOperation(row);
  }

  /** The merged operation is validated as a whole and `input_schema` is derived again. */
  patch(ctx: TenantContext, id: string, req: OperationPatch): Promise<IntegrationOperation> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      return this.patchInTx(tx, ctx, id, req);
    });
  }

  /** Transaction-composable `patch` (config apply): NO permission check. */
  async patchInTx(tx: Transaction<DB>, ctx: TenantContext, id: string, req: OperationPatch): Promise<IntegrationOperation> {
    assertTxWorkspace(tx, ctx);
    const cur = await this.repo.findOperation(tx, ctx.workspaceId, id, true);
    if (!cur) throw notFound();
    if (await this.repo.isPackConnector(tx, ctx.workspaceId, cur.connector_id)) throw packConflict();
    const given = Object.fromEntries(Object.entries(req).filter(([, v]) => v !== undefined));
    const conn = await this.repo.findConnector(tx, ctx.workspaceId, cur.connector_id);
    const merged = { ...asInput(toOperation(cur)), ...given };
    // readOnly forced idempotent on; turning readOnly off must not leave that derived `true` behind unless the user sets it
    if (cur.read_only && merged.readOnly === false && !('idempotent' in given)) merged.idempotent = false;
    const row = await this.repo.updateOperation(tx, ctx.workspaceId, id, toValues(merged, authHeaderOf(conn?.auth_config)));
    await this.audit.write(tx, ctx, {
      action: 'connector_operation.updated',
      targetType: 'connector_operation',
      targetId: id,
      data: { connectorId: row.connector_id, key: row.key, fields: Object.keys(given), ...(row.idempotent !== cur.idempotent ? { idempotent: { from: cur.idempotent, to: row.idempotent } } : {}) },
    });
    return toOperation(row);
  }

  delete(ctx: TenantContext, id: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      await this.deleteInTx(tx, ctx, id);
    });
  }

  /** Transaction-composable `delete` (config apply): NO permission check. */
  async deleteInTx(tx: Transaction<DB>, ctx: TenantContext, id: string): Promise<void> {
    assertTxWorkspace(tx, ctx);
    const cur = await this.repo.findOperation(tx, ctx.workspaceId, id, true);
    if (!cur) throw notFound();
    if (await this.repo.isPackConnector(tx, ctx.workspaceId, cur.connector_id)) throw packConflict();
    await this.repo.deleteOperation(tx, ctx.workspaceId, id);
    await this.audit.write(tx, ctx, {
      action: 'connector_operation.deleted',
      targetType: 'connector_operation',
      targetId: id,
      data: { connectorId: cur.connector_id, key: cur.key },
    });
  }
}
