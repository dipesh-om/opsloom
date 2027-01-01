import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { type InstallPaymentConnectorBody, InstallPaymentConnectorBodySchema, type InstallPaymentConnectorResult, type PaymentConnectorDto, PaymentConnectorDtoSchema, type PaymentEventDto, PaymentEventDtoSchema, type SetSecretRequest, SetSecretRequestSchema } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { SecretBodyPipe } from '../connectors.controller';
import { PaymentInstallService } from './install.service';
import type { PaymentLedgerConfig } from './payment-ledger';
import { ConfigWrite } from '../../config/lock/config-write.decorator';

// `InstallPaymentConnectorResult` is the install response; its schema is local (the shared types are frozen).
const InstallResultSchema = PaymentConnectorDtoSchema.extend({ webhook: z.object({ url: z.string(), secret: z.string().optional() }).optional() });
const EventsQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) });
// CE-L5a: the ledger accounts of a connector; account keys are ordinary (the service refuses `@`), the bucket a ledger bucket key
const LedgerConfigSchema = z.object({ clearingAccount: z.string().min(1).max(200), revenueAccount: z.string().min(1).max(200), bucket: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) }).strict();
const WebhookSecretResultSchema = z.object({ url: z.string(), secret: z.string() });

/** Track H Task 4: payment connectors (02 §13.3). Every route needs `manage_integrations`; the workspace comes from `:ws`. */
@Controller('v1/workspaces/:ws/payments/connectors')
export class PaymentInstallController {
  constructor(private readonly install: PaymentInstallService) {}

  /** POST: install a Razorpay or Cashfree connector → 201 (the Razorpay webhook secret is in the answer, once) */
  @Contract({ body: InstallPaymentConnectorBodySchema, response: InstallResultSchema, status: 201 })
  @Post()
  @ConfigWrite()
  @TenantWorkspace()
  create(@Body(new ZodValidationPipe(InstallPaymentConnectorBodySchema)) body: InstallPaymentConnectorBody): Promise<InstallPaymentConnectorResult> {
    return this.install.install(tenantContext(), body);
  }

  /** GET: the workspace's payment connectors (never a secret) */
  @Contract({ response: z.array(PaymentConnectorDtoSchema) })
  @Get()
  @TenantWorkspace()
  list(): Promise<PaymentConnectorDto[]> {
    return this.install.list(tenantContext());
  }

  /** GET :id/events?limit=: the connector's latest webhook deliveries, newest first (default and maximum 20 in the console) */
  @Contract({ response: z.array(PaymentEventDtoSchema) })
  @Get(':id/events')
  @TenantWorkspace()
  events(@Param('id') id: string, @Query(new ZodValidationPipe(EventsQuerySchema)) query: z.infer<typeof EventsQuerySchema>): Promise<PaymentEventDto[]> {
    return this.install.listEvents(tenantContext(), id, query.limit);
  }

  /** PUT :id/secret: replace the key secret / client secret → 204 (Cashfree: the old one stays valid for 30 minutes) */
  @Contract({ body: SetSecretRequestSchema, response: null, status: 204 })
  @Put(':id/secret')
  @HttpCode(204)
  @TenantWorkspace()
  setSecret(@Param('id') id: string, @Body(new SecretBodyPipe()) body: SetSecretRequest): Promise<void> {
    return this.install.setSecret(tenantContext(), id, body.secret);
  }

  /** POST :id/webhook-secret: rotate a Razorpay webhook secret → 201 {url, secret} (shown once; 30-minute overlap) */
  @Contract({ body: z.object({}), response: WebhookSecretResultSchema, status: 201 })
  @Post(':id/webhook-secret')
  @TenantWorkspace()
  rotateWebhookSecret(@Param('id') id: string): Promise<{ url: string; secret: string }> {
    return this.install.rotateWebhookSecret(tenantContext(), id);
  }

  /** GET :id/ledger: `{ ledger }`, the accounts captured payments are posted to (null: none) */
  @Contract({ response: z.object({ ledger: LedgerConfigSchema.nullable() }).strict() })
  @Get(':id/ledger')
  @TenantWorkspace()
  async getLedger(@Param('id') id: string): Promise<{ ledger: PaymentLedgerConfig | null }> {
    return { ledger: await this.install.getLedger(tenantContext(), id) };
  }

  /** PUT :id/ledger: post captured payments to these accounts (needs manage_integrations and ledger_post; the owner for a live connector) */
  @Contract({ body: LedgerConfigSchema, response: LedgerConfigSchema })
  @Put(':id/ledger')
  @ConfigWrite()
  @TenantWorkspace()
  async setLedger(@Param('id') id: string, @Body(new ZodValidationPipe(LedgerConfigSchema)) body: PaymentLedgerConfig): Promise<PaymentLedgerConfig> {
    return (await this.install.setLedger(tenantContext(), id, body)) as PaymentLedgerConfig;
  }

  /** DELETE :id/ledger → 204: stop posting (payments already posted stay) */
  @Contract({ response: null, status: 204 })
  @Delete(':id/ledger')
  @ConfigWrite()
  @HttpCode(204)
  @TenantWorkspace()
  async clearLedger(@Param('id') id: string): Promise<void> {
    await this.install.setLedger(tenantContext(), id, null);
  }

  /** DELETE :id → 204 */
  @Contract({ response: null, status: 204 })
  @Delete(':id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantWorkspace()
  remove(@Param('id') id: string): Promise<void> {
    return this.install.remove(tenantContext(), id);
  }
}
