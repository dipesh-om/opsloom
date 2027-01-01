import { forwardRef, Module } from '@nestjs/common';
import { ROW_ACCESS } from '../../common/access/row-access.port';
import { WorkspaceModule } from '../workspace/workspace.module';
import { AccessService, EXPLAIN, WORKFLOW_ACCESS } from './access.service';
import { AccessOverviewController } from './overview.controller';
import { ExplainController } from './explain.controller';
import { ExplainService } from './explain.service';
import { GrantsService } from './grants.service';
import { ModuleAccessController, TableAccessController } from './grants.controller';
import { MyAccessController } from './my-access.controller';
import { TransitionAccessController, WorkflowAccessController } from './workflow-access.controller';
import { WorkflowAccessService } from './workflow-access.service';

/**
 * AccessModule (02-interfaces.md §3; track-k-access-workspace.md Tasks 10, 11, 12). Rebinds `ROW_ACCESS` to
 * `AccessService` (C9/A-1): no A fallback binding exists on this branch, so this is the port's only provider from
 * the start. Imports `WorkspaceModule` for `AuditService`/`PermissionService` and the `@RequirePermission`
 * interceptor the grants routes need. The module-level `forwardRef(() => WorkspaceModule)` breaks the
 * Tables -> Access -> Workspace -> Tables module import cycle. Provider-level cycles stay lazy through `ModuleRef`:
 * `WorkflowAccessService` takes `AccessService` as an ordinary constructor dependency (it needs
 * `effectiveAccess`/`rowMatches`), while `AccessService` exposes the four workflow-access methods 02 lists on it by
 * resolving `WorkflowAccessService` lazily through `ModuleRef`, bound here to the `WORKFLOW_ACCESS` token
 * (`access.service.ts`'s doc comment) — no provider-level `forwardRef`. `ExplainService` (Task 13) is wired the same
 * way, through `EXPLAIN`.
 */
@Module({
  imports: [forwardRef(() => WorkspaceModule)],
  controllers: [MyAccessController, AccessOverviewController, TableAccessController, ModuleAccessController, WorkflowAccessController, TransitionAccessController, ExplainController],
  providers: [
    AccessService,
    GrantsService,
    WorkflowAccessService,
    ExplainService,
    { provide: ROW_ACCESS, useExisting: AccessService },
    { provide: WORKFLOW_ACCESS, useExisting: WorkflowAccessService },
    { provide: EXPLAIN, useExisting: ExplainService },
  ],
  exports: [AccessService, ROW_ACCESS],
})
export class AccessModule {}
