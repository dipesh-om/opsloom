import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { type SaveViewRequest, SaveViewRequestSchema, type ViewDTO, ViewDTOSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantFrom } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { ViewsService } from './views.service';
import { ConfigWrite } from '../../config/lock/config-write.decorator';

/** 02 §3 TablesModule, B: saved views. */
@Controller('v1')
export class ViewsController {
  constructor(private readonly views: ViewsService) {}

  /** GET /v1/tables/:id/views: `t:view` → ViewDTO[] (shared + the caller's personal, stale references stripped) */
  @Get('tables/:id/views')
  @Contract({ response: z.array(ViewDTOSchema) })
  @TenantFrom('table', 'id')
  list(@Param('id') tableId: string): Promise<ViewDTO[]> {
    return this.views.list(tenantContext(), tableId);
  }

  /** POST /v1/tables/:id/views: `t:view`; shared: `manage_modules` → ViewDTO; `hidden_column`, `unknown_column`, `invalid_filter` */
  @Post('tables/:id/views')
  @ConfigWrite()
  @Contract({ body: SaveViewRequestSchema, response: ViewDTOSchema, status: 201 })
  @TenantFrom('table', 'id')
  create(@Param('id') tableId: string, @Body(new ZodValidationPipe(SaveViewRequestSchema)) body: SaveViewRequest): Promise<ViewDTO> {
    return this.views.create(tenantContext(), tableId, body);
  }

  /** PATCH /v1/views/:id: owner of a personal view (others: `not_found`); shared: `manage_modules` → ViewDTO */
  @Patch('views/:id')
  @ConfigWrite()
  @Contract({ body: SaveViewRequestSchema, response: ViewDTOSchema })
  @TenantFrom('view', 'id')
  update(@Param('id') id: string, @Body(new ZodValidationPipe(SaveViewRequestSchema)) body: SaveViewRequest): Promise<ViewDTO> {
    return this.views.update(tenantContext(), id, body);
  }

  /** DELETE /v1/views/:id: same rights as PATCH → 204 (`table_user_state.view_id` pointing at it becomes null) */
  @Delete('views/:id')
  @ConfigWrite()
  @Contract({ response: null, status: 204 })
  @HttpCode(204)
  @TenantFrom('view', 'id')
  async remove(@Param('id') id: string): Promise<void> {
    await this.views.remove(tenantContext(), id);
  }
}
