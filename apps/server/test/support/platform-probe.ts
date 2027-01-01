import { Controller, Get, Module } from '@nestjs/common';
import { z } from 'zod';
import { Contract } from '../../src/common/contract';
import { sql } from 'kysely';
import { getRequestContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { PlatformAuditDenied, PlatformRoute } from '../../src/modules/platform/platform-route.decorator';

/**
 * Test-only stand-in for the Task 4/5 platform routes (members, workspaces): a `view_platform` and a `manage_platform_jobs`
 * route, so `platform_gate.int-spec.ts` can exercise the guard before those endpoints exist. Pass it as
 * `createTestApp({ imports: [PlatformProbeModule] })`. Task 5 keeps the module; it only stops being the only consumer.
 */
@Controller('v1/platform/_probe')
export class PlatformProbeController {
  constructor(private readonly db: DbService) {}

  @Get('view')
  @Contract({ response: z.object({ ok: z.literal(true) }) })
  @PlatformRoute('view_platform', { action: 'probe.view' })
  view(): { ok: true } {
    return { ok: true };
  }

  /** A handler that runs a SQL rank check the caller fails (viewer): `42501 platform_forbidden` from Postgres, not the guard. */
  @Get('sql-rank')
  @Contract({ response: z.object({ ok: z.literal(true) }) })
  @PlatformRoute('view_platform', { action: 'probe.sql_rank' })
  @PlatformAuditDenied('probe.sql_rank')
  async sqlRank(): Promise<{ ok: true }> {
    const rc = getRequestContext();
    await this.db.withPlatform({ actor: rc.actor!, requestId: rc.requestId }, (tx) => sql`select private.platform_assert('platform_owner')`.execute(tx));
    return { ok: true };
  }

  @Get('manage')
  @Contract({ response: z.object({ ok: z.literal(true) }) })
  @PlatformRoute('manage_platform_jobs', { action: 'probe.manage' })
  manage(): { ok: true } {
    return { ok: true };
  }
}

@Module({ controllers: [PlatformProbeController] })
export class PlatformProbeModule {}
