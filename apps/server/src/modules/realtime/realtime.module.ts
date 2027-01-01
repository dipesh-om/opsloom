import { Global, Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { JOB_NOTIFIER } from '../jobs/jobs.runner';
import { RealtimeAccess } from './realtime.access';
import { RealtimeGateway } from './realtime.gateway';
import { RealtimeRedis } from './realtime.redis';
import { RealtimeService } from './realtime.service';

/**
 * RealtimeService (Track N Task 7), also bound as the jobs runner's `JOB_NOTIFIER` so every ledger change pushes
 * `job_changed`. Global so callers (A, D, E, P) and JobsModule need not import it. DbModule is global.
 *
 * (Supabase reduction R1, §10) also hosts `RealtimeGateway` (socket.io, always registered: it only accepts authenticated
 * connections; it is the only send path), `RealtimeAccess` (subscription checks, `recheck`,
 * sweep, `disconnectUser`) and `RealtimeRedis` (adapter connections when `REDIS_URL` is set). `RealtimeAccess` is
 * exported for the services that change membership or permissions.
 */
@Global()
@Module({
  imports: [AuthModule, AccessModule],
  providers: [
    RealtimeService,
    { provide: JOB_NOTIFIER, useExisting: RealtimeService },
    RealtimeRedis,
    RealtimeAccess,
    RealtimeGateway,
  ],
  exports: [RealtimeService, JOB_NOTIFIER, RealtimeAccess],
})
export class RealtimeModule {}
