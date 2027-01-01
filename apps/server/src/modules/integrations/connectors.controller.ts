import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import {
  type ConnectorDTO,
  ConnectorDTOSchema,
  type ConnectorInput,
  ConnectorInputSchema,
  type IntegrationCallDTO,
  IntegrationCallDTOSchema,
  type IntegrationOperation,
  IntegrationOperationSchema,
  type LedgerQuery,
  LedgerQuerySchema,
  type OperationInput,
  OperationInputSchema,
  type Page,
  PageSchema,
  type SetSecretRequest,
  SetSecretRequestSchema,
} from '@wb/types';
import type { PipeTransform } from '@nestjs/common';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { PlatformError } from '../../common/errors';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom, TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { ConnectorPatchSchema, type ConnectorPatch, ConnectorsService } from './connectors.service';
import { LedgerService } from './ledger.service';
import { OperationPatchSchema, type OperationPatch, OperationsService } from './operations.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

/**
 * Validates the secret body without echoing any of it: zod's issues can carry the offending key or value, so only the
 * paths survive (an unknown key name could itself be the secret).
 */
export class SecretBodyPipe implements PipeTransform<unknown, SetSecretRequest> {
  transform(value: unknown): SetSecretRequest {
    const r = SetSecretRequestSchema.safeParse(value);
    if (!r.success) throw new PlatformError('validation_failed', 'Invalid request', { issues: [{ path: ['secret'], message: 'secret must be a non-empty string and the only field' }] });
    return r.data;
  }
}

/** Connectors, operations and secrets (Track O Task 13). Every route resolves its workspace from the entity it names. */
@Controller('v1')
export class ConnectorsController {
  constructor(
    private readonly connectors: ConnectorsService,
    private readonly operations: OperationsService,
    private readonly ledger: LedgerService,
  ) {}

  /** GET /v1/workspaces/:ws/connectors: member → ConnectorDTO[] (metadata only) */
  @Contract({ response: z.array(ConnectorDTOSchema) })
  @Get('workspaces/:ws/connectors')
  @TenantWorkspace()
  list(): Promise<ConnectorDTO[]> {
    return this.connectors.list(tenantContext());
  }

  /** POST /v1/workspaces/:ws/connectors: manage_integrations, ConnectorInput → 201 ConnectorDTO; 409 duplicate_key, 422 invalid_url */
  @Contract({ body: ConnectorInputSchema, response: ConnectorDTOSchema, status: 201 })
  @Post('workspaces/:ws/connectors')
  @ConfigWrite()
  @TenantWorkspace()
  create(@Body(new ZodValidationPipe(ConnectorInputSchema)) body: ConnectorInput): Promise<ConnectorDTO> {
    return this.connectors.create(tenantContext(), body);
  }

  /** GET /v1/connectors/:id: member → ConnectorDTO */
  @Contract({ response: ConnectorDTOSchema })
  @Get('connectors/:id')
  @TenantFrom('connector', 'id')
  get(@Param('id') id: string): Promise<ConnectorDTO> {
    return this.connectors.get(tenantContext(), id);
  }

  /** PATCH /v1/connectors/:id: manage_integrations, Partial<ConnectorInput> → ConnectorDTO; an origin change drops the secret */
  @Contract({ body: ConnectorPatchSchema, response: ConnectorDTOSchema })
  @Patch('connectors/:id')
  @ConfigWrite()
  @TenantFrom('connector', 'id')
  patch(@Param('id') id: string, @Body(new ZodValidationPipe(ConnectorPatchSchema)) body: ConnectorPatch): Promise<ConnectorDTO> {
    return this.connectors.patch(tenantContext(), id, body);
  }

  /** DELETE /v1/connectors/:id: manage_integrations → 204; its operations and Vault secret go with it */
  @Contract({ response: null, status: 204 })
  @Delete('connectors/:id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantFrom('connector', 'id')
  remove(@Param('id') id: string): Promise<void> {
    return this.connectors.delete(tenantContext(), id);
  }

  /** PUT /v1/connectors/:id/secret: manage_integrations, SetSecretRequest → 204 (the value is never returned, logged or audited) */
  @Contract({ body: SetSecretRequestSchema, response: null, status: 204 })
  @Put('connectors/:id/secret')
  @ConfigWrite()
  @HttpCode(204)
  @TenantFrom('connector', 'id')
  setSecret(@Param('id') id: string, @Body(new SecretBodyPipe()) body: SetSecretRequest): Promise<void> {
    return this.connectors.setSecret(tenantContext(), id, body.secret);
  }

  /** DELETE /v1/connectors/:id/secret: manage_integrations → 204 (idempotent) */
  @Contract({ response: null, status: 204 })
  @Delete('connectors/:id/secret')
  @ConfigWrite()
  @HttpCode(204)
  @TenantFrom('connector', 'id')
  clearSecret(@Param('id') id: string): Promise<void> {
    return this.connectors.clearSecret(tenantContext(), id);
  }

  /** GET /v1/connectors/:id/operations: member → IntegrationOperation[] */
  @Contract({ response: z.array(IntegrationOperationSchema) })
  @Get('connectors/:id/operations')
  @TenantFrom('connector', 'id')
  listOperations(@Param('id') id: string): Promise<IntegrationOperation[]> {
    return this.operations.list(tenantContext(), id);
  }

  /** POST /v1/connectors/:id/operations: manage_integrations, OperationInput → 201 IntegrationOperation; 409 duplicate_key, 422 type_mismatch */
  @Contract({ body: OperationInputSchema, response: IntegrationOperationSchema, status: 201 })
  @Post('connectors/:id/operations')
  @ConfigWrite()
  @TenantFrom('connector', 'id')
  createOperation(@Param('id') id: string, @Body(new ZodValidationPipe(OperationInputSchema)) body: OperationInput): Promise<IntegrationOperation> {
    return this.operations.create(tenantContext(), id, body);
  }

  /** PATCH /v1/operations/:id: manage_integrations, Partial<OperationInput> → IntegrationOperation (input_schema re-derived) */
  @Contract({ body: OperationPatchSchema, response: IntegrationOperationSchema })
  @Patch('operations/:id')
  @ConfigWrite()
  @TenantFrom('operation', 'id')
  patchOperation(@Param('id') id: string, @Body(new ZodValidationPipe(OperationPatchSchema)) body: OperationPatch): Promise<IntegrationOperation> {
    return this.operations.patch(tenantContext(), id, body);
  }

  /** DELETE /v1/operations/:id: manage_integrations → 204 */
  @Contract({ response: null, status: 204 })
  @Delete('operations/:id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantFrom('operation', 'id')
  removeOperation(@Param('id') id: string): Promise<void> {
    return this.operations.delete(tenantContext(), id);
  }

  /** GET /v1/connectors/:id/calls: manage_integrations or monitor_runs, LedgerQuery (`before`, `limit` ≤ 200) → Page<IntegrationCallDTO>, newest first */
  @Contract({ query: LedgerQuerySchema, response: PageSchema(IntegrationCallDTOSchema) })
  @Get('connectors/:id/calls')
  @TenantFrom('connector', 'id')
  listCalls(@Param('id') id: string, @Query(new ZodValidationPipe(LedgerQuerySchema)) q: LedgerQuery): Promise<Page<IntegrationCallDTO>> {
    return this.ledger.listForConnector(tenantContext(), id, q);
  }
}
