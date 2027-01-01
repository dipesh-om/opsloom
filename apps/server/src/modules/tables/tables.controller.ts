import { Body, Controller, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import {
  type AlterTableRequest,
  AlterTableRequestSchema,
  type CreateTableRequest,
  CreateTableRequestSchema,
  type TableDTO,
  TableDTOSchema,
} from '@wb/types';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { KeyedBodyPipe } from './key-pipe';
import { TablesService } from './tables.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

/** 02 §3 TablesModule: tables (Task 5). */
@Controller('v1')
export class TablesController {
  constructor(private readonly tables: TablesService) {}

  /** POST /v1/modules/:id/tables: `manage_tables` → TableDTO; `invalid_key`, `duplicate_key` */
  @Post('modules/:id/tables')
  @ConfigWrite()
  @Contract({ body: CreateTableRequestSchema, response: TableDTOSchema, status: 201 })
  @TenantFrom('module', 'id')
  create(@Param('id') moduleId: string, @Body(new KeyedBodyPipe(CreateTableRequestSchema, 'table')) body: CreateTableRequest): Promise<TableDTO> {
    return this.tables.createTable(tenantContext(), moduleId, body);
  }

  /** GET /v1/tables/:id: `t:view` → TableDTO (unviewable → `not_found`) */
  @Get('tables/:id')
  @Contract({ response: TableDTOSchema })
  @TenantFrom('table', 'id')
  get(@Param('id') id: string): Promise<TableDTO> {
    return this.tables.getTable(tenantContext(), id);
  }

  /** PATCH /v1/tables/:id: `manage_tables` → TableDTO; `table_archived`, `unknown_column` (titleColumnId) */
  @Patch('tables/:id')
  @ConfigWrite()
  @Contract({ body: AlterTableRequestSchema, response: TableDTOSchema })
  @TenantFrom('table', 'id')
  alter(@Param('id') id: string, @Body(new ZodValidationPipe(AlterTableRequestSchema)) body: AlterTableRequest): Promise<TableDTO> {
    return this.tables.alterTable(tenantContext(), id, body);
  }

  /** POST /v1/tables/:id/archive: `manage_tables` → TableDTO (idempotent) */
  @Post('tables/:id/archive')
  @ConfigWrite()
  @Contract({ response: TableDTOSchema })
  @HttpCode(200)
  @TenantFrom('table', 'id')
  archive(@Param('id') id: string): Promise<TableDTO> {
    return this.tables.archiveTable(tenantContext(), id);
  }

  /** POST /v1/tables/:id/purge: `manage_tables` → 204; `table_not_archived`, `column_in_use` */
  @Post('tables/:id/purge')
  @ConfigWrite()
  @Contract({ response: null, status: 204 })
  @HttpCode(204)
  @TenantFrom('table', 'id')
  async purge(@Param('id') id: string): Promise<void> {
    await this.tables.purgeTable(tenantContext(), id);
  }
}
