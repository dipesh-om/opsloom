import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { type InflowRun, InflowRunSchema, type InflowSync, type InflowSyncInput, InflowSyncInputSchema, InflowSyncSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantFrom } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { AuditDenied } from '../../workspace/audit-denied.interceptor';
import { RequirePermission } from '../../workspace/require-permission';
import { InflowRunsService } from '../runtime/runs.service';
import { InflowSyncsService } from './syncs.service';
import { ConfigWrite } from '../../config/lock/config-write.decorator';

const PatchSyncSchema = InflowSyncInputSchema.partial();
const WebhookSecretSchema = z.object({ secret: z.string(), url: z.string() });

/** 02 §3 InflowModule: syncs (Task 6) and Run now (Task 8). Run history, preview, CSV and the webhook receiver are later tasks. */
const RotateBody = z.strictObject({ graceHours: z.number().int().min(0).max(168).optional() }).optional();

@Controller('v1')
export class SyncsController {
  constructor(
    private readonly syncs: InflowSyncsService,
    private readonly runs: InflowRunsService,
  ) {}

  /** GET /v1/tables/:id/inflow/syncs: `view_inflow_runs` (or `manage_inflow`) → InflowSync[] */
  @Get('tables/:id/inflow/syncs')
  @Contract({ response: z.array(InflowSyncSchema) })
  @TenantFrom('table', 'id')
  list(@Param('id') id: string): Promise<InflowSync[]> {
    return this.syncs.list(tenantContext(), id);
  }

  /** POST /v1/tables/:id/inflow/syncs: `manage_inflow` → InflowSync; `type_mismatch`, `quota_exceeded`, `upsert_key_not_ready` */
  @Post('tables/:id/inflow/syncs')
  @ConfigWrite()
  @Contract({ body: InflowSyncInputSchema, response: InflowSyncSchema, status: 201 })
  @TenantFrom('table', 'id')
  @AuditDenied('inflow_sync.create')
  @RequirePermission('manage_inflow')
  create(@Param('id') id: string, @Body(new ZodValidationPipe(InflowSyncInputSchema)) body: InflowSyncInput): Promise<InflowSync> {
    return this.syncs.create(tenantContext(), id, body);
  }

  /** PATCH /v1/inflow/syncs/:id: `manage_inflow` → InflowSync; `type_mismatch`, `upsert_key_not_ready` */
  @Patch('inflow/syncs/:id')
  @ConfigWrite()
  @Contract({ body: PatchSyncSchema, response: InflowSyncSchema })
  @TenantFrom('inflow_sync', 'id')
  @AuditDenied('inflow_sync.update')
  @RequirePermission('manage_inflow')
  update(@Param('id') id: string, @Body(new ZodValidationPipe(PatchSyncSchema)) body: Partial<InflowSyncInput>): Promise<InflowSync> {
    return this.syncs.update(tenantContext(), id, body);
  }

  /** DELETE /v1/inflow/syncs/:id: `manage_inflow` → 204; `sync_running` */
  @Delete('inflow/syncs/:id')
  @ConfigWrite()
  @Contract({ response: null, status: 204 })
  @HttpCode(204)
  @TenantFrom('inflow_sync', 'id')
  @AuditDenied('inflow_sync.delete')
  @RequirePermission('manage_inflow')
  async remove(@Param('id') id: string): Promise<void> {
    await this.syncs.remove(tenantContext(), id);
  }

  /**
   * POST /v1/inflow/syncs/:id/webhook-secret: `manage_inflow` → {secret, url}; the secret is shown once. The old secret stops
   * working at once unless `{graceHours}` (0 to 168; 0 or absent = none) keeps it valid that long, so a sender can be switched over (CE-I2).
   */
  @Post('inflow/syncs/:id/webhook-secret')
  @ConfigWrite()
  @Contract({ response: WebhookSecretSchema, status: 201 })
  @TenantFrom('inflow_sync', 'id')
  @AuditDenied('inflow_sync.webhook_secret_rotate')
  @RequirePermission('manage_inflow')
  webhookSecret(@Param('id') id: string, @Body(new ZodValidationPipe(RotateBody)) body: z.infer<typeof RotateBody> | undefined): Promise<{ secret: string; url: string }> {
    return this.syncs.rotateWebhookSecret(tenantContext(), id, body?.graceHours ?? 0);
  }

  /** POST /v1/inflow/syncs/:id/run ("Run now"): `manage_inflow` → InflowRun; `sync_running`, `quota_exceeded`, `upsert_key_not_ready` */
  @Post('inflow/syncs/:id/run')
  @Contract({ response: InflowRunSchema, status: 201 })
  @TenantFrom('inflow_sync', 'id')
  @AuditDenied('inflow_sync.run')
  @RequirePermission('manage_inflow')
  run(@Param('id') id: string): Promise<InflowRun> {
    return this.runs.startRun(tenantContext(), id.toLowerCase(), 'manual');
  }
}
