import { Body, Controller, Get, Param, Put, Query } from '@nestjs/common';
import { type Page, PageSchema, type PaymentBindingDto, PaymentBindingDtoSchema, type PaymentEventDto, PaymentEventDtoSchema, type PaymentRequestDto, PaymentRequestSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { type ListPaymentRequestsQuery, ListPaymentRequestsQuerySchema, PaymentsService, type PutPaymentBindingBody, PutPaymentBindingBodySchema } from './payments.service';
import { ConfigWrite } from '../../config/lock/config-write.decorator';

/**
 * Track H Task 9: payment requests, their events and the payment bindings (02 §13.4). Reads need workspace membership (and the
 * table/row access of the caller for linked requests); binding writes need `manage_integrations`. Creating a payment is not here:
 * it goes through O's operation execution.
 */
@Controller('v1/workspaces/:ws/payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  /** GET requests: newest first, keyset `cursor`, `limit` ≤ 200 (default 50), filters connectorId/status/rowId/tableId */
  @Contract({ query: ListPaymentRequestsQuerySchema, response: PageSchema(PaymentRequestSchema) })
  @Get('requests')
  @TenantWorkspace()
  list(@Query(new ZodValidationPipe(ListPaymentRequestsQuerySchema)) q: ListPaymentRequestsQuery): Promise<Page<PaymentRequestDto>> {
    return this.payments.listRequests(tenantContext(), q);
  }

  /** GET requests/:id → 404 when unknown, foreign, or linked to a row the caller cannot see */
  @Contract({ response: PaymentRequestSchema })
  @Get('requests/:id')
  @TenantWorkspace()
  get(@Param('id') id: string): Promise<PaymentRequestDto> {
    return this.payments.getRequest(tenantContext(), id);
  }

  /** GET requests/:id/events: the allowlisted events of one request (oldest first, at most 200) */
  @Contract({ response: z.array(PaymentEventDtoSchema) })
  @Get('requests/:id/events')
  @TenantWorkspace()
  events(@Param('id') id: string): Promise<PaymentEventDto[]> {
    return this.payments.listEvents(tenantContext(), id);
  }

  /** GET connectors/:id/bindings: the connector's column mappings for tables the caller can see */
  @Contract({ response: z.array(PaymentBindingDtoSchema) })
  @Get('connectors/:id/bindings')
  @TenantWorkspace()
  bindings(@Param('id') id: string): Promise<PaymentBindingDto[]> {
    return this.payments.listBindings(tenantContext(), id);
  }

  /** PUT connectors/:id/bindings/:tableId: `manage_integrations`; replaces the mapping (422 unknown_column, status_column, type_mismatch) */
  @Contract({ body: PutPaymentBindingBodySchema, response: PaymentBindingDtoSchema })
  @Put('connectors/:id/bindings/:tableId')
  @ConfigWrite()
  @TenantWorkspace()
  putBinding(@Param('id') id: string, @Param('tableId') tableId: string, @Body(new ZodValidationPipe(PutPaymentBindingBodySchema)) body: PutPaymentBindingBody): Promise<PaymentBindingDto> {
    return this.payments.putBinding(tenantContext(), id, tableId, body);
  }
}
