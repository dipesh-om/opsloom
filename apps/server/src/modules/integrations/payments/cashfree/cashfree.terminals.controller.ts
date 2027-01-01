import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { type PaymentTerminalDto, PaymentTerminalDtoSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../../common/contract';
import { ZodValidationPipe } from '../../../../common/zod.pipe';
import { TenantWorkspace } from '../../../tenant/tenant.decorators';
import { tenantContext } from '../../../tenant/tenant.guard';
import { ConfigWrite } from '../../../config/lock/config-write.decorator';
import {
  type ImportTerminalBody,
  ImportTerminalBodySchema,
  type LinkTerminalBody,
  LinkTerminalBodySchema,
  type ListTerminalsQuery,
  ListTerminalsQuerySchema,
  CashfreeTerminalsService,
} from './cashfree.terminals.service';

/** Track H Task 6: imported Cashfree terminals (02 §13.3). Every route needs `manage_integrations`; the workspace comes from `:ws`. */
@Controller('v1/workspaces/:ws/payments/terminals')
export class CashfreeTerminalsController {
  constructor(private readonly terminals: CashfreeTerminalsService) {}

  /** GET: the workspace's terminals (optionally of one connector) */
  @Contract({ query: ListTerminalsQuerySchema, response: z.array(PaymentTerminalDtoSchema) })
  @Get()
  @TenantWorkspace()
  list(@Query(new ZodValidationPipe(ListTerminalsQuerySchema)) q: ListTerminalsQuery): Promise<PaymentTerminalDto[]> {
    return this.terminals.list(tenantContext(), q);
  }

  /** POST import: confirm the terminal with the connector's credentials, then store it → 201 */
  @Contract({ body: ImportTerminalBodySchema, response: PaymentTerminalDtoSchema, status: 201 })
  @Post('import')
  @ConfigWrite()
  @TenantWorkspace()
  import(@Body(new ZodValidationPipe(ImportTerminalBodySchema)) body: ImportTerminalBody): Promise<PaymentTerminalDto> {
    return this.terminals.import(tenantContext(), body);
  }

  /** POST :id/sync: re-read the terminal at Cashfree → 200 */
  @Contract({ body: z.object({}), response: PaymentTerminalDtoSchema, status: 200 })
  @Post(':id/sync')
  @HttpCode(200)
  @TenantWorkspace()
  sync(@Param('id') id: string): Promise<PaymentTerminalDto> {
    return this.terminals.sync(tenantContext(), id);
  }

  /** PATCH :id: link the terminal to a driver row */
  @Contract({ body: LinkTerminalBodySchema, response: PaymentTerminalDtoSchema })
  @Patch(':id')
  @ConfigWrite()
  @TenantWorkspace()
  link(@Param('id') id: string, @Body(new ZodValidationPipe(LinkTerminalBodySchema)) body: LinkTerminalBody): Promise<PaymentTerminalDto> {
    return this.terminals.link(tenantContext(), id, body);
  }

  /** DELETE :id → 204, only when the terminal has no payment requests */
  @Contract({ response: null, status: 204 })
  @Delete(':id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantWorkspace()
  remove(@Param('id') id: string): Promise<void> {
    return this.terminals.remove(tenantContext(), id);
  }
}
