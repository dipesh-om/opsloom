import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { type InvokerDTO, InvokerDTOSchema, type InvokerInput, InvokerInputSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantFrom } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { InvokersService } from './invokers.service';
import { ConfigWrite } from '../../config/lock/config-write.decorator';

const PatchInvokerSchema = InvokerInputSchema.partial();
const SecretResultSchema = z.object({ secret: z.string() });

/**
 * Invokers (02 §3, Track D Task 14). Every route needs design access to the workflow. The public webhook delivery
 * is `WebhookController`.
 */
@Controller('v1')
export class InvokersController {
  constructor(private readonly invokers: InvokersService) {}

  /** GET /v1/workflows/:id/invokers: design → InvokerDTO[] */
  @Contract({ response: z.array(InvokerDTOSchema) })
  @Get('workflows/:id/invokers')
  @TenantFrom('workflow', 'id')
  list(@Param('id') id: string): Promise<InvokerDTO[]> {
    return this.invokers.list(tenantContext(), id);
  }

  /** POST /v1/workflows/:id/invokers: design → 201 InvokerDTO; 422 validation_failed, type_mismatch */
  @Contract({ body: InvokerInputSchema, response: InvokerDTOSchema, status: 201 })
  @Post('workflows/:id/invokers')
  @ConfigWrite()
  @TenantFrom('workflow', 'id')
  create(@Param('id') id: string, @Body(new ZodValidationPipe(InvokerInputSchema)) body: InvokerInput): Promise<InvokerDTO> {
    return this.invokers.create(tenantContext(), id, body);
  }

  /** PATCH /v1/invokers/:id: design → InvokerDTO; 422 validation_failed, type_mismatch */
  @Contract({ body: PatchInvokerSchema, response: InvokerDTOSchema })
  @Patch('invokers/:id')
  @ConfigWrite()
  @TenantFrom('invoker', 'id')
  update(@Param('id') id: string, @Body(new ZodValidationPipe(PatchInvokerSchema)) body: Partial<InvokerInput>): Promise<InvokerDTO> {
    return this.invokers.update(tenantContext(), id, body);
  }

  /** DELETE /v1/invokers/:id: design → 204 */
  @Contract({ response: null, status: 204 })
  @Delete('invokers/:id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantFrom('invoker', 'id')
  async remove(@Param('id') id: string): Promise<void> {
    await this.invokers.remove(tenantContext(), id);
  }

  /** POST /v1/invokers/:id/secret: design → 200 `{secret}` (24 random bytes as hex, shown once; replaces any earlier secret) */
  @Contract({ response: SecretResultSchema })
  @Post('invokers/:id/secret')
  @ConfigWrite()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @TenantFrom('invoker', 'id')
  secret(@Param('id') id: string): Promise<{ secret: string }> {
    return this.invokers.rotateSecret(tenantContext(), id);
  }
}
