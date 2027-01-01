import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import {
  type ConnectionTestResult,
  ConnectionTestResultSchema,
  type InflowConnection,
  type InflowConnectionInput,
  InflowConnectionInputSchema,
  InflowConnectionSchema,
  type SetSecretRequest,
  SetSecretRequestSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantFrom, TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { AuditDenied } from '../../workspace/audit-denied.interceptor';
import { RequirePermission } from '../../workspace/require-permission';
import { InflowConnectionsService } from './connections.service';
import { ConfigWrite } from '../../config/lock/config-write.decorator';

/** PATCH accepts the input without `connectorKey` (a connection never changes connector), every field optional. */
const PatchConnectionSchema = InflowConnectionInputSchema.omit({ connectorKey: true }).partial();
type PatchConnection = z.infer<typeof PatchConnectionSchema>;

/** 02 §3 InflowModule: connections (Task 5). Responses never carry the secret value or its Vault id. */
@Controller('v1')
export class ConnectionsController {
  constructor(private readonly connections: InflowConnectionsService) {}

  /** GET /v1/workspaces/:ws/inflow/connections: `view_inflow_runs` (or `manage_inflow`) → InflowConnection[] */
  @Get('workspaces/:ws/inflow/connections')
  @Contract({ response: z.array(InflowConnectionSchema) })
  @TenantWorkspace()
  list(): Promise<InflowConnection[]> {
    return this.connections.list(tenantContext());
  }

  /** POST /v1/workspaces/:ws/inflow/connections: `manage_inflow` → InflowConnection; `invalid_config` */
  @Post('workspaces/:ws/inflow/connections')
  @ConfigWrite()
  @Contract({ body: InflowConnectionInputSchema, response: InflowConnectionSchema, status: 201 })
  @TenantWorkspace()
  @AuditDenied('inflow_connection.create')
  @RequirePermission('manage_inflow')
  create(@Body(new ZodValidationPipe(InflowConnectionInputSchema)) body: InflowConnectionInput): Promise<InflowConnection> {
    return this.connections.create(tenantContext(), body);
  }

  /** PATCH /v1/inflow/connections/:id: `manage_inflow` → InflowConnection; `invalid_config` */
  @Patch('inflow/connections/:id')
  @ConfigWrite()
  @Contract({ body: PatchConnectionSchema, response: InflowConnectionSchema })
  @TenantFrom('inflow_connection', 'id')
  @AuditDenied('inflow_connection.update')
  @RequirePermission('manage_inflow')
  update(@Param('id') id: string, @Body(new ZodValidationPipe(PatchConnectionSchema)) body: PatchConnection): Promise<InflowConnection> {
    return this.connections.update(tenantContext(), id, body);
  }

  /** DELETE /v1/inflow/connections/:id: `manage_inflow` → 204; `connection_in_use` */
  @Delete('inflow/connections/:id')
  @ConfigWrite()
  @Contract({ response: null, status: 204 })
  @HttpCode(204)
  @TenantFrom('inflow_connection', 'id')
  @AuditDenied('inflow_connection.delete')
  @RequirePermission('manage_inflow')
  async remove(@Param('id') id: string): Promise<void> {
    await this.connections.remove(tenantContext(), id);
  }

  /** PUT /v1/inflow/connections/:id/secret: `manage_inflow` → 204; `invalid_config` (manifest `secretPattern`) */
  @Put('inflow/connections/:id/secret')
  @ConfigWrite()
  @Contract({ body: SetSecretRequestSchema, response: null, status: 204 })
  @HttpCode(204)
  @TenantFrom('inflow_connection', 'id')
  @AuditDenied('inflow_secret.set')
  @RequirePermission('manage_inflow')
  async setSecret(@Param('id') id: string, @Body(new ZodValidationPipe(SetSecretRequestSchema)) body: SetSecretRequest): Promise<void> {
    await this.connections.setSecret(tenantContext(), id, body.secret);
  }

  /** POST /v1/inflow/connections/:id/test: `manage_inflow` → ConnectionTestResult */
  @Post('inflow/connections/:id/test')
  @Contract({ response: ConnectionTestResultSchema, status: 201 })
  @TenantFrom('inflow_connection', 'id')
  @AuditDenied('inflow_connection.test')
  @RequirePermission('manage_inflow')
  test(@Param('id') id: string): Promise<ConnectionTestResult> {
    return this.connections.test(tenantContext(), id);
  }
}
