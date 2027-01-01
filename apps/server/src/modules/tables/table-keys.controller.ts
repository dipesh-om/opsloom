import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import { PutTableKeyRequestSchema, PutTableKeyResultSchema, TableKeyDTOSchema, type PutTableKeyRequest, type PutTableKeyResult, type TableKeyDTO } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { TableKeysService } from './table-keys.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

/** SP-CB-08: composite / partial unique keys and plain multi-column indexes of a table. */
@Controller('v1')
export class TableKeysController {
  constructor(private readonly keys: TableKeysService) {}

  /** GET /v1/tables/:id/keys: `manage_tables` → TableKeyDTO[] */
  @Get('tables/:id/keys')
  @Contract({ response: z.array(TableKeyDTOSchema) })
  @TenantFrom('table', 'id')
  list(@Param('id') id: string): Promise<TableKeyDTO[]> {
    return this.keys.list(tenantContext(), id);
  }

  /** PUT /v1/tables/:id/keys/:key: `manage_tables` → PutTableKeyResult; `constraint_violators`, `unknown_column`, `invalid_options`, `invalid_key`, `table_archived` */
  @Put('tables/:id/keys/:key')
  @ConfigWrite()
  @Contract({ body: PutTableKeyRequestSchema, response: PutTableKeyResultSchema })
  @TenantFrom('table', 'id')
  put(@Param('id') id: string, @Param('key') key: string, @Body(new ZodValidationPipe(PutTableKeyRequestSchema)) body: PutTableKeyRequest): Promise<PutTableKeyResult> {
    return this.keys.put(tenantContext(), id, key, body);
  }

  /** DELETE /v1/tables/:id/keys/:key: `manage_tables` → 204; unknown key → `not_found` */
  @Delete('tables/:id/keys/:key')
  @ConfigWrite()
  @Contract({ response: null, status: 204 })
  @HttpCode(204)
  @TenantFrom('table', 'id')
  async remove(@Param('id') id: string, @Param('key') key: string): Promise<void> {
    await this.keys.remove(tenantContext(), id, key);
  }
}
