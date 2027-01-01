import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import type { IncomingMessage } from 'node:http';
import { LoggerModule } from 'nestjs-pino';
import { PlatformErrorFilter } from './common/error.filter';
import { LsnInterceptor } from './common/lsn.interceptor';
import { requestIdFrom, tryGetRequestContext } from './common/request-context';
import { ENV, type Env, EnvModule } from './config/env';
import { DbModule } from './db/db.module';
import { AccessModule } from './modules/access/access.module';
import { ApiKeysModule } from './modules/api-keys/api-keys.module';
import { BirthdayModule } from './modules/birthday/birthday.module';
import { LedgerModule } from './modules/ledger/ledger.module';
import { ConfigModule } from './modules/config/config.module';
import { MigrationModule } from './modules/migration/migration.module';
import { AuthModule } from './modules/auth/auth.module';
import { JwtGuard } from './modules/auth/jwt.guard';
import { EngineModule } from './modules/engine/engine.module';
import { FormsModule } from './modules/forms/forms.module';
import { CollabModule } from './modules/collab/collab.module';
import { FunctionsModule } from './modules/functions/functions.module';
import { HealthModule } from './modules/health/health.module';
import { IdentityModule } from './modules/identity/identity.module';
import { InflowModule } from './modules/inflow/inflow.module';
import { IdempotencyInterceptor } from './modules/idempotency/idempotency.interceptor';
import { IdempotencyModule } from './modules/idempotency/idempotency.module';
import { IntegrationsModule } from './modules/integrations/integrations.module';
import { PaymentsModule } from './modules/integrations/payments/payments.module';
import { JobsModule } from './modules/jobs/jobs.module';
import { PlatformAuditDeniedInterceptor } from './modules/platform/platform-audit-denied.interceptor';
import { PlatformGuard } from './modules/platform/platform.guard';
import { PlatformModule } from './modules/platform/platform.module';
import { RateLimitGuard } from './modules/ratelimit/ratelimit.guard';
import { RateLimitModule } from './modules/ratelimit/ratelimit.module';
import { ReportsModule } from './modules/reports/reports.module';
import { RulesModule } from './modules/rules/rules.module';
import { RealtimeModule } from './modules/realtime/realtime.module';
import { RowsModule } from './modules/rows/rows.module';
import { TransitionsModule } from './modules/transitions/transitions.module';
import { TablesModule } from './modules/tables/tables.module';
import { ViewsModule } from './modules/tables/views/views.module';
import { TenantGuard } from './modules/tenant/tenant.guard';
import { TenantModule } from './modules/tenant/tenant.module';
import { reqSerializer } from './common/http/req-serializer';
import { WorkspaceModule } from './modules/workspace/workspace.module';

/** Headers never written to logs. */
export const REDACTED_HEADERS = ['authorization', 'x-invoker-secret', 'x-wb-secret', 'x-wb-signature', 'x-razorpay-signature', 'x-webhook-signature', 'x-wb-internal', 'cookie'];

/** Response headers never written to logs: the session cookie, the identity JWT and redirects (a reset redirect carries its token). */
export const REDACTED_RES_HEADERS = ['set-cookie', 'set-auth-jwt', 'location'];

@Module({
  imports: [
    EnvModule,
    LoggerModule.forRootAsync({
      inject: [ENV],
      useFactory: (env: Env) => ({
        pinoHttp: {
          level: env.LOG_LEVEL,
          // requestContextMiddleware (setup.ts) already resolved the id; reuse it so logs and x-request-id agree
          genReqId: (req: IncomingMessage) => (req as IncomingMessage & { id?: string }).id ?? requestIdFrom(req.headers['x-request-id']),
          // every log line (request logs and app logs) carries the request id and, once TenantGuard resolved it, the workspace
          mixin: () => {
            const ctx = tryGetRequestContext();
            return ctx ? { request_id: ctx.requestId, workspace_id: ctx.workspaceId ?? null } : {};
          },
          // `req.body` is never serialised by pino-http; listed so no serializer change can start logging one
          // (`PUT /v1/connectors/:id/secret` carries a connector secret)
          redact: { paths: [...REDACTED_HEADERS.map((h) => `req.headers["${h}"]`), 'req.body', ...REDACTED_RES_HEADERS.map((h) => `res.headers["${h}"]`)], censor: '[redacted]' },
          // invitation tokens travel in the public routes' path (`/v1/invitations/:token[/accept]`): never log them
          serializers: {
            req: reqSerializer,
          },
        },
      }),
    }),
    DbModule,
    AuthModule,
    IdentityModule,
    TenantModule,
    HealthModule,
    RateLimitModule,
    JobsModule,
    RealtimeModule,
    WorkspaceModule,
    InflowModule,
    IdempotencyModule,
    TablesModule,
    AccessModule,
    FunctionsModule,
    RulesModule,
    EngineModule,
    TransitionsModule,
    FormsModule,
    IntegrationsModule,
    PaymentsModule,
    ApiKeysModule,
    LedgerModule,
    BirthdayModule,
    ConfigModule,
    MigrationModule,
    ViewsModule,
    RowsModule,
    CollabModule,
    PlatformModule,
    ReportsModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: PlatformErrorFilter },
    // Global guards run in this order: authenticate, then resolve the tenant. (N) RateLimitGuard goes after TenantGuard.
    { provide: APP_GUARD, useExisting: JwtGuard },
    { provide: APP_GUARD, useExisting: TenantGuard },
    // (Track X) platform routes only (@PlatformRoute); never sets a workspace
    { provide: APP_GUARD, useExisting: PlatformGuard },
    { provide: APP_GUARD, useExisting: RateLimitGuard },
    // (N, Rev 7 H6) checks/replays Idempotency-Key on @Idempotent(route) routes only; runs after the guards
    { provide: APP_INTERCEPTOR, useExisting: IdempotencyInterceptor },
    // (N, Rev 6, Task 12a) x-wb-min-lsn in, x-wb-lsn out; an idempotency replay skips the handler, so it carries no
    // x-wb-lsn (13g/13h store it later)
    { provide: APP_INTERCEPTOR, useClass: LsnInterceptor },
    // (Track X) denied.platform.* rows for 403s a platform handler raises itself
    { provide: APP_INTERCEPTOR, useExisting: PlatformAuditDeniedInterceptor },
  ],
})
export class AppModule {}
