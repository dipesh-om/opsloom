import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import {
  type CreateModuleRequest,
  CreateModuleRequestSchema,
  type ModuleDTO,
  ModuleDTOSchema,
  type ReorderRequest,
  ReorderRequestSchema,
  type UpdateModuleRequest,
  UpdateModuleRequestSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom, TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { KeyedBodyPipe } from './key-pipe';
import { TablesService } from './tables.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

/** 02 §3 TablesModule: modules (Task 4). */
@Controller('v1')
export class ModulesController {
  constructor(private readonly tables: TablesService) {}

  /** GET /v1/workspaces/:ws/modules: member → ModuleDTO[] (tables filtered by `t:view`) */
  @Get('workspaces/:ws/modules')
  @Contract({ response: z.array(ModuleDTOSchema) })
  @TenantWorkspace()
  list(): Promise<ModuleDTO[]> {
    return this.tables.listModules(tenantContext());
  }

  /** POST /v1/workspaces/:ws/modules: `manage_modules` → ModuleDTO; `invalid_key`, `duplicate_key` */
  @Post('workspaces/:ws/modules')
  @ConfigWrite()
  @Contract({ body: CreateModuleRequestSchema, response: ModuleDTOSchema, status: 201 })
  @TenantWorkspace()
  create(@Body(new KeyedBodyPipe(CreateModuleRequestSchema, 'module')) body: CreateModuleRequest): Promise<ModuleDTO> {
    return this.tables.createModule(tenantContext(), body);
  }

  /** POST /v1/workspaces/:ws/modules/reorder: `manage_modules` → 204; ids not exactly the modules → `validation_failed` */
  @Post('workspaces/:ws/modules/reorder')
  @ConfigWrite()
  @Contract({ body: ReorderRequestSchema, response: null, status: 204 })
  @HttpCode(204)
  @TenantWorkspace()
  async reorder(@Body(new ZodValidationPipe(ReorderRequestSchema)) body: ReorderRequest): Promise<void> {
    await this.tables.reorderModules(tenantContext(), body.ids);
  }

  /** PATCH /v1/modules/:id: `manage_modules` → ModuleDTO */
  @Patch('modules/:id')
  @ConfigWrite()
  @Contract({ body: UpdateModuleRequestSchema, response: ModuleDTOSchema })
  @TenantFrom('module', 'id')
  update(@Param('id') id: string, @Body(new ZodValidationPipe(UpdateModuleRequestSchema)) body: UpdateModuleRequest): Promise<ModuleDTO> {
    return this.tables.updateModule(tenantContext(), id, body);
  }

  /** DELETE /v1/modules/:id: `manage_modules` → 204; `module_not_empty` */
  @Delete('modules/:id')
  @ConfigWrite()
  @Contract({ response: null, status: 204 })
  @HttpCode(204)
  @TenantFrom('module', 'id')
  async remove(@Param('id') id: string): Promise<void> {
    await this.tables.deleteModule(tenantContext(), id);
  }
}
