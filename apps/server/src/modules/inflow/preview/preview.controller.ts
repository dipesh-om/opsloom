import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import {
  type InferSchemaRequest,
  InferSchemaRequestSchema,
  type SyncPreviewDTO,
  SyncPreviewDTOSchema,
  type SyncPreviewRequest,
  SyncPreviewRequestSchema,
  type TypeSchema,
  TypeSchemaSchema,
} from '@wb/types';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantFrom, TenantFromBody } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { AuditDenied } from '../../workspace/audit-denied.interceptor';
import { RequireAnyPermission, RequirePermission } from '../../workspace/require-permission';
import { InflowImportAccess } from '../csv/import-access';
import { InflowPreviewService } from './preview.service';

/** 02 §3 InflowModule, Task 14: dry-run preview and schema inference. Neither writes anything. */
@Controller('v1/inflow')
export class PreviewController {
  constructor(
    private readonly preview: InflowPreviewService,
    private readonly importAccess: InflowImportAccess,
  ) {}

  /**
   * POST /v1/inflow/syncs/:id/preview: `manage_inflow` → SyncPreviewDTO (at most 20 rows, hidden columns stripped). `run_inflow_import`
   * alone: a CSV sync, its saved mapping, over a `csvPath` (`403 forbidden` with `overrides`, `404` for another kind of sync).
   */
  @Post('syncs/:id/preview')
  @Contract({ body: SyncPreviewRequestSchema, response: SyncPreviewDTOSchema, status: 201 })
  @HttpCode(201)
  @TenantFrom('inflow_sync', 'id')
  @AuditDenied('inflow_sync.preview')
  @RequireAnyPermission('manage_inflow', 'run_inflow_import')
  async run(@Param('id') id: string, @Body(new ZodValidationPipe(SyncPreviewRequestSchema)) body: SyncPreviewRequest): Promise<SyncPreviewDTO> {
    await this.importAccess.assertMayPreview(tenantContext(), id, body);
    return this.preview.preview(tenantContext(), id, body);
  }

  /**
   * POST /v1/inflow/infer-schema: `manage_inflow` → TypeSchema. The workspace comes from `connectionId` (required: a
   * request without one is 404, like any unresolvable tenant); `csvPath` must belong to a sync of that connection.
   */
  @Post('infer-schema')
  @Contract({ body: InferSchemaRequestSchema, response: TypeSchemaSchema, status: 201 })
  @HttpCode(201)
  @TenantFromBody('inflow_connection', 'connectionId')
  @AuditDenied('inflow_sync.infer_schema')
  @RequirePermission('manage_inflow')
  infer(@Body(new ZodValidationPipe(InferSchemaRequestSchema)) body: InferSchemaRequest): Promise<TypeSchema> {
    return this.preview.infer(tenantContext(), body);
  }
}
