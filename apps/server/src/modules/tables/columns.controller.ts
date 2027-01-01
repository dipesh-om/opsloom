import { Body, Controller, Delete, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import {
  type AddColumnRequest,
  AddColumnRequestSchema,
  type ChangeColumnTypeRequest,
  ChangeColumnTypeRequestSchema,
  type ChangeColumnTypeResult,
  ChangeColumnTypeResultSchema,
  type ColumnDTO,
  ColumnDTOSchema,
  type ConstraintChangeResult,
  ConstraintChangeResultSchema,
  type RenameColumnRequest,
  RenameColumnRequestSchema,
  type RenameColumnResult,
  RenameColumnResultSchema,
  type ReorderRequest,
  ReorderRequestSchema,
  type SetColumnOptionsRequest,
  SetColumnOptionsRequestSchema,
  type SetConstraintRequest,
  SetConstraintRequestSchema,
  type UpdateColumnRequest,
  UpdateColumnRequestSchema,
} from '@wb/types';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { KeyedBodyPipe } from './key-pipe';
import { ColumnRenameService } from './rename-column';
import { TablesService } from './tables.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

/** 02 §3 TablesModule: columns (Task 6; options, constraints, type changes and delete in Tasks 7–9). */
@Controller('v1')
export class ColumnsController {
  constructor(
    private readonly tables: TablesService,
    private readonly renames: ColumnRenameService,
  ) {}

  /**
   * POST /v1/columns/:id/rename: `manage_tables` → RenameColumnResult; `duplicate_key`, `validation_failed`, `system_column`,
   * `conflict`, `table_archived`. `dryRun` lists the dependents (`kind:key`) and changes nothing.
   */
  @Post('columns/:id/rename')
  @ConfigWrite()
  @Contract({ body: RenameColumnRequestSchema, response: RenameColumnResultSchema })
  @HttpCode(200)
  @TenantFrom('column', 'id')
  rename(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(RenameColumnRequestSchema)) body: RenameColumnRequest,
  ): Promise<RenameColumnResult> {
    return this.renames.rename(tenantContext(), id, body);
  }

  /**
   * POST /v1/tables/:id/columns: `manage_tables` → ColumnDTO; `invalid_key`, `duplicate_key`, `invalid_options`,
   * `unknown_table` (link), `status_column`, `system_column`, `invalid_values` (defaultValue), `constraint_violators`
   * (required on a table with rows), `table_archived`
   */
  @Post('tables/:id/columns')
  @ConfigWrite()
  @Contract({ body: AddColumnRequestSchema, response: ColumnDTOSchema, status: 201 })
  @TenantFrom('table', 'id')
  add(@Param('id') tableId: string, @Body(new KeyedBodyPipe(AddColumnRequestSchema, 'column')) body: AddColumnRequest): Promise<ColumnDTO> {
    return this.tables.addColumn(tenantContext(), tableId, body);
  }

  /** PATCH /v1/columns/:id: `manage_tables` → ColumnDTO; `system_column` (label of a system column), `table_archived` */
  @Patch('columns/:id')
  @ConfigWrite()
  @Contract({ body: UpdateColumnRequestSchema, response: ColumnDTOSchema })
  @TenantFrom('column', 'id')
  update(@Param('id') id: string, @Body(new ZodValidationPipe(UpdateColumnRequestSchema)) body: UpdateColumnRequest): Promise<ColumnDTO> {
    return this.tables.updateColumn(tenantContext(), id, body);
  }

  /** POST /v1/tables/:id/columns/reorder: `manage_tables` → 204; `validation_failed` unless ids are exactly the live columns */
  @Post('tables/:id/columns/reorder')
  @ConfigWrite()
  @Contract({ body: ReorderRequestSchema, response: null, status: 204 })
  @HttpCode(204)
  @TenantFrom('table', 'id')
  async reorder(@Param('id') tableId: string, @Body(new ZodValidationPipe(ReorderRequestSchema)) body: ReorderRequest): Promise<void> {
    await this.tables.reorderColumns(tenantContext(), tableId, body.ids);
  }

  /**
   * POST /v1/columns/:id/change-type: `manage_tables` → ChangeColumnTypeResult; `conversion_failed`,
   * `constraint_violators`, `status_column`, `system_column`, `invalid_options`, `validation_failed`,
   * `table_archived`
   */
  @Post('columns/:id/change-type')
  @ConfigWrite()
  @Contract({ body: ChangeColumnTypeRequestSchema, response: ChangeColumnTypeResultSchema })
  @HttpCode(200)
  @TenantFrom('column', 'id')
  changeType(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(ChangeColumnTypeRequestSchema)) body: ChangeColumnTypeRequest,
  ): Promise<ChangeColumnTypeResult> {
    return this.tables.changeColumnType(tenantContext(), id, body);
  }

  /**
   * PUT /v1/columns/:id/options: `manage_tables` → ColumnDTO; `options_in_use`, `status_column`, `system_column`,
   * `invalid_options`, `table_archived`
   */
  @Put('columns/:id/options')
  @ConfigWrite()
  @Contract({ body: SetColumnOptionsRequestSchema, response: ColumnDTOSchema })
  @TenantFrom('column', 'id')
  setOptions(@Param('id') id: string, @Body(new ZodValidationPipe(SetColumnOptionsRequestSchema)) body: SetColumnOptionsRequest): Promise<ColumnDTO> {
    return this.tables.setColumnOptions(tenantContext(), id, body);
  }

  /**
   * PUT /v1/columns/:id/required: `manage_tables` → ConstraintChangeResult; `constraint_violators`, `system_column`,
   * `invalid_options`, `table_archived`
   */
  @Put('columns/:id/required')
  @ConfigWrite()
  @Contract({ body: SetConstraintRequestSchema, response: ConstraintChangeResultSchema })
  @TenantFrom('column', 'id')
  setRequired(@Param('id') id: string, @Body(new ZodValidationPipe(SetConstraintRequestSchema)) body: SetConstraintRequest): Promise<ConstraintChangeResult> {
    return this.tables.setRequired(tenantContext(), id, body);
  }

  /**
   * PUT /v1/columns/:id/unique: `manage_tables` → ConstraintChangeResult; `constraint_violators`, `system_column`,
   * `invalid_options`, `table_archived`
   */
  @Put('columns/:id/unique')
  @ConfigWrite()
  @Contract({ body: SetConstraintRequestSchema, response: ConstraintChangeResultSchema })
  @TenantFrom('column', 'id')
  setUnique(@Param('id') id: string, @Body(new ZodValidationPipe(SetConstraintRequestSchema)) body: SetConstraintRequest): Promise<ConstraintChangeResult> {
    return this.tables.setUnique(tenantContext(), id, body);
  }

  /** DELETE /v1/columns/:id: `manage_tables` → 204 (soft); `system_column`, `column_in_use`, `table_archived` */
  @Delete('columns/:id')
  @ConfigWrite()
  @Contract({ response: null, status: 204 })
  @HttpCode(204)
  @TenantFrom('column', 'id')
  async remove(@Param('id') id: string): Promise<void> {
    await this.tables.deleteColumn(tenantContext(), id);
  }
}
