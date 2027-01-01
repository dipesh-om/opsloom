import { Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  type MigrationOverduePage,
  MigrationOverduePageSchema,
  type MigrationOverdueQuery,
  MigrationOverdueQuerySchema,
  type MigrationRestartTimersResult,
  MigrationRestartTimersResultSchema,
} from '@wb/types';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom, TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { RequirePermission } from '../workspace/require-permission';
import { OverdueService } from './overdue.service';

/** MIG1-T4: runs adopted with held timers (`overduePolicy: 'hold'`). User sessions with `migration_overdue_manage`; the migration key cannot reach them. */
@Controller('v1')
export class OverdueController {
  constructor(private readonly overdue: OverdueService) {}

  /** GET workspaces/:ws/migration/overdue: the held runs, oldest first; filters workflowId, tableId, minAgeHours; keyset `cursor`. 422 for a bad cursor or limit. */
  @Contract({ query: MigrationOverdueQuerySchema, response: MigrationOverduePageSchema })
  @Get('workspaces/:ws/migration/overdue')
  @TenantWorkspace()
  @RequirePermission('migration_overdue_manage')
  list(@Query(new ZodValidationPipe(MigrationOverdueQuerySchema)) q: MigrationOverdueQuery): Promise<MigrationOverduePage> {
    return this.overdue.list(tenantContext(), q);
  }

  /** POST runs/:runId/migration/restart-timers: schedules the current state's timers from now, clears the flag, logs `timers_restarted`. 404 unknown run, 409 not overdue. */
  @Contract({ response: MigrationRestartTimersResultSchema })
  @Post('runs/:runId/migration/restart-timers')
  @HttpCode(200)
  @TenantFrom('run', 'runId')
  @RequirePermission('migration_overdue_manage')
  restart(@Param('runId') runId: string): Promise<MigrationRestartTimersResult> {
    return this.overdue.restart(tenantContext(), runId);
  }
}
