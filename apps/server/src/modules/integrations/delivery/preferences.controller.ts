import { Body, Controller, Get, Put } from '@nestjs/common';
import { type NotificationPreference, type NotificationPreferencesPut, NotificationPreferencesPutSchema, NotificationPreferencesSchema, type UserNotificationPreferences, type UserNotificationPreferencesPut, UserNotificationPreferencesPutSchema, UserNotificationPreferencesSchema } from '@wb/types';
import { Contract } from '../../../common/contract';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantWorkspace } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { NotificationPreferencesService } from './preferences.service';
import { ConfigWrite } from '../../config/lock/config-write.decorator';

/** CE-I1 per-role notification preferences. `manage_integrations` in the service. */
@Controller('v1')
export class NotificationPreferencesController {
  constructor(private readonly prefs: NotificationPreferencesService) {}

  /** GET /v1/workspaces/:ws/notification-preferences */
  @Contract({ response: NotificationPreferencesSchema })
  @Get('workspaces/:ws/notification-preferences')
  @TenantWorkspace()
  list(): Promise<NotificationPreference[]> {
    return this.prefs.list(tenantContext());
  }

  /** PUT /v1/workspaces/:ws/notification-preferences: upserts the given entries (`enabled: null` removes one); returns all */
  @Contract({ body: NotificationPreferencesPutSchema, response: NotificationPreferencesSchema })
  @Put('workspaces/:ws/notification-preferences')
  @ConfigWrite()
  @TenantWorkspace()
  put(@Body(new ZodValidationPipe(NotificationPreferencesPutSchema)) body: NotificationPreferencesPut): Promise<NotificationPreference[]> {
    return this.prefs.put(tenantContext(), body);
  }

  /** GET /v1/workspaces/:ws/me/notification-preferences: the caller's own opt-outs and the catalog of non-security purposes sent here (any active member) */
  @Contract({ response: UserNotificationPreferencesSchema })
  @Get('workspaces/:ws/me/notification-preferences')
  @TenantWorkspace()
  listMine(): Promise<UserNotificationPreferences> {
    return this.prefs.listMine(tenantContext());
  }

  /** PUT /v1/workspaces/:ws/me/notification-preferences: `enabled: false` opts out, `true`/`null` removes the opt-out; returns all of the caller's */
  @Contract({ body: UserNotificationPreferencesPutSchema, response: UserNotificationPreferencesSchema })
  @Put('workspaces/:ws/me/notification-preferences')
  @TenantWorkspace()
  putMine(@Body(new ZodValidationPipe(UserNotificationPreferencesPutSchema)) body: UserNotificationPreferencesPut): Promise<UserNotificationPreferences> {
    return this.prefs.putMine(tenantContext(), body);
  }
}
