import { Body, Controller, Delete, Get, Post, Put } from '@nestjs/common';
import { type EmailSettings, type NotificationDelivery, NotificationDeliverySchema, type EmailSettingsPut, EmailSettingsPutSchema, EmailSettingsSchema } from '@wb/types';
import { Contract } from '../../../common/contract';
import { RateLimit } from '../../../common/rate-limit';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { NotificationChannelsService } from './channels.service';
import { EmailSettingsService } from './email-settings.service';
import { ConfigWrite } from '../../config/lock/config-write.decorator';

/** A7 Email settings: the workspace's own SMTP relay. `manage_integrations` in the service; the password is write-only. */
@Controller('v1')
export class EmailSettingsController {
  constructor(
    private readonly settings: EmailSettingsService,
    private readonly channels: NotificationChannelsService,
  ) {}

  /** GET /v1/workspaces/:ws/email-settings */
  @Contract({ response: EmailSettingsSchema })
  @Get('workspaces/:ws/email-settings')
  @TenantWorkspace()
  get(): Promise<EmailSettings> {
    return this.settings.get(tenantContext());
  }

  /** PUT /v1/workspaces/:ws/email-settings (10 per hour per caller). Never connects. */
  @Contract({ body: EmailSettingsPutSchema, response: EmailSettingsSchema })
  @Put('workspaces/:ws/email-settings')
  @ConfigWrite()
  @TenantWorkspace()
  @RateLimit('email-settings-write', { capacity: 10, refillPerMinute: 10 / 60, perCaller: true })
  put(@Body(new ZodValidationPipe(EmailSettingsPutSchema)) body: EmailSettingsPut): Promise<EmailSettings> {
    return this.settings.put(tenantContext(), body);
  }

  /** DELETE /v1/workspaces/:ws/email-settings: back to the deployment's sender */
  @Contract({ response: EmailSettingsSchema })
  @Delete('workspaces/:ws/email-settings')
  @ConfigWrite()
  @TenantWorkspace()
  @RateLimit('email-settings-write', { capacity: 10, refillPerMinute: 10 / 60, perCaller: true })
  clear(): Promise<EmailSettings> {
    return this.settings.clear(tenantContext());
  }

  /**
   * POST /v1/workspaces/:ws/email-settings/test: one test mail to the caller's own verified address (no body, no recipient). The same
   * implementation, rate-limit bucket (5 per hour per caller, 20 per hour per workspace) and delivery log as
   * `POST .../notification-channels/email/test`; the outcome class lands in `lastTest` of the GET.
   */
  @Contract({ response: NotificationDeliverySchema })
  @Post('workspaces/:ws/email-settings/test')
  @TenantWorkspace()
  @RateLimit('channel-test', { capacity: 5, refillPerMinute: 5 / 60, perCaller: true })
  test(): Promise<NotificationDelivery> {
    return this.channels.testSend(tenantContext());
  }
}
