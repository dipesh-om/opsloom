import { Inject, Logger, Module, RequestMethod, type OnApplicationBootstrap } from '@nestjs/common';
import { APP_INTERCEPTOR, DiscoveryModule, DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { IS_INTERNAL_KEY, IS_PUBLIC_KEY } from '../../common/decorators';
import { ENV, type Env } from '../../config/env';
import { TENANT_ROUTE_KEY } from '../tenant/tenant.decorators';
import { EngineModule } from '../engine/engine.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { AccessGrantsController } from './access-grants.controller';
import { AccessGrantsService } from './access-grants.service';
import { BreakGlassAuditInterceptor } from './break-glass-audit.interceptor';
import { PlatformDbRolesController } from './db-roles.controller';
import { DbRolesCheckHandler } from './db-roles.handler';
import { DbRolesService } from './db-roles.service';
import { GrantExpiredHandler } from './grant-expired.handler';
import { PurgeHandler } from './purge.handler';
import { StorageModule } from '../../common/storage/storage.module';
import { WorkspacePlatformAccessController } from './workspace-platform-access.controller';
import { WorkspacePlatformAccessService } from './workspace-platform-access.service';
import { PlatformMembersController } from './members.controller';
import { PlatformMembersService } from './members.service';
import { PlatformDeploymentController } from './deployment.controller';
import { DeploymentLimiter } from './deployment.limiter';
import { PlatformMeController } from './me.controller';
import { PlatformAuditDeniedInterceptor } from './platform-audit-denied.interceptor';
import { PlatformAuditExportJobsService } from './audit-export-jobs.service';
import { PlatformAuditExportRunner } from './audit-export-runner';
import { PlatformAuditExportStorage } from './audit-export-storage';
import { PlatformAuditExportService } from './audit-export.service';
import { PlatformAuditService } from './platform-audit.service';
import { PLATFORM_ROUTE_KEY } from './platform-route.decorator';
import { assertPlatformRoutes, type DiscoveredRoute } from './platform-routes.check';
import { PlatformGuard } from './platform.guard';
import { PlatformDlqService } from './dlq.service';
import { PlatformJobsController } from './jobs.controller';
import { PlatformJobsService } from './jobs.service';
import { PLATFORM_QUEUES, OutboxPlatformQueues } from './platform-queues';
import { LifecycleService } from './lifecycle.service';
import { PlatformAuditController, PlatformWorkspacesController } from './workspaces.controller';
import { PlatformWorkspacesService } from './workspaces.service';
import { PlatformLimitsController } from './limits.controller';
import { PlatformLimitsService } from './limits.service';
import { PlatformSystemController } from './system.controller';
import { PlatformSystemService } from './system.service';

/** The handler's HTTP verb, lower case (`get`, `post` ...). */
const httpMethodOf = (handler: unknown): string => RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler as object) as number].toLowerCase();
/** A decorator path as a list: array paths (`@Get(['a', 'b'])`) are one route per alias, so none hides under another. */
const pathsOf = (p: unknown): string[] => (Array.isArray(p) ? (p.length > 0 ? p.map(String) : ['']) : [String(p ?? '')]);
const joinPath = (...parts: string[]): string =>
  '/' + parts.map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');

/**
 * PlatformModule (Track X): the platform guard, the audit writer and `GET /v1/platform/me`. `PlatformGuard` is a global guard
 * (registered by `AppModule` right after `TenantGuard`, so JwtGuard has already set the actor; it acts only on
 * `@PlatformRoute` routes); `TenantGuard` is untouched. On startup `assertPlatformRoutes`
 * walks every registered controller route and fails the boot on a `/v1/platform` route without `@PlatformRoute` (or one that
 * also carries a tenant, internal or public decorator).
 */
@Module({
  imports: [DiscoveryModule, WorkspaceModule, EngineModule, StorageModule],
  controllers: [PlatformMeController, PlatformDeploymentController, PlatformMembersController, AccessGrantsController, WorkspacePlatformAccessController, PlatformJobsController, PlatformSystemController, PlatformWorkspacesController, PlatformAuditController, PlatformDbRolesController, PlatformLimitsController],
  providers: [
    DeploymentLimiter,
    PlatformGuard,
    PlatformAuditService,
    PlatformAuditExportService,
    PlatformAuditExportJobsService,
    PlatformAuditExportRunner,
    PlatformAuditExportStorage,
    PlatformMembersService,
    PlatformAuditDeniedInterceptor,
    AccessGrantsService,
    WorkspacePlatformAccessService,
    GrantExpiredHandler,
    PurgeHandler,
    DbRolesService,
    DbRolesCheckHandler,
    PlatformJobsService,
    PlatformWorkspacesService,
    PlatformDlqService,
    PlatformSystemService,
    PlatformLimitsService,
    LifecycleService,
    { provide: PLATFORM_QUEUES, useClass: OutboxPlatformQueues },
    BreakGlassAuditInterceptor,
    // Global: audits every successful break-glass read (one row per grant, route and minute; reports one row each)
    { provide: APP_INTERCEPTOR, useExisting: BreakGlassAuditInterceptor },
  ],
  exports: [PlatformAuditService, PlatformGuard, PlatformAuditDeniedInterceptor],
})
export class PlatformModule implements OnApplicationBootstrap {
  readonly #logger = new Logger(PlatformModule.name);

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
    @Inject(ENV) private readonly env: Env,
  ) {}

  onApplicationBootstrap(): void {
    if (this.env.NODE_ENV === 'production' && !this.env.PLATFORM_REQUIRE_AAL2) {
      // Human decision 2026-10-04: W1 runs without admin 2FA (the 2FA UI is post-W1, so no platform owner could enrol and true would lock them out). Warn, do not refuse.
      this.#logger.warn('PLATFORM_REQUIRE_AAL2 is not "true" in production: platform administration needs no MFA session (W1 decision; admin 2FA is a post-W1 follow-up)');
    }
    if (this.env.NODE_ENV === 'production' && this.env.WORKSPACE_PURGE_GRACE < 86_400) {
      throw new Error('WORKSPACE_PURGE_GRACE must be at least 1d in production');
    }
    assertPlatformRoutes(this.routes());
  }

  /** Every controller handler with its full path (`/v1/platform/me`) and the metadata the guards read. */
  routes(): DiscoveredRoute[] {
    const out: DiscoveredRoute[] = [];
    for (const wrapper of this.discovery.getControllers()) {
      const { instance, metatype } = wrapper;
      if (!instance || !metatype) continue;
      const proto = Object.getPrototypeOf(instance) as object;
      const base = Reflect.getMetadata(PATH_METADATA, metatype) as unknown;
      for (const name of this.scanner.getAllMethodNames(proto)) {
        const handler = (proto as Record<string, unknown>)[name] as (...a: unknown[]) => unknown;
        if (Reflect.getMetadata(METHOD_METADATA, handler) === undefined) continue;
        const sub = Reflect.getMetadata(PATH_METADATA, handler) as unknown;
        const targets = [handler, metatype];
        const meta: DiscoveredRoute['meta'] = {
          platform: this.reflector.getAllAndOverride(PLATFORM_ROUTE_KEY, targets) ?? undefined,
          tenant: this.reflector.getAllAndOverride(TENANT_ROUTE_KEY, targets) ?? undefined,
          internal: this.reflector.getAllAndOverride<boolean>(IS_INTERNAL_KEY, targets) ?? false,
          public: this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets) ?? false,
        };
        // every base x sub combination is a route of its own, so an array alias cannot hide under another prefix
        for (const b of pathsOf(base)) for (const sp of pathsOf(sub)) out.push({ path: joinPath(b, sp), method: httpMethodOf(handler), meta });
      }
    }
    return out;
  }
}
