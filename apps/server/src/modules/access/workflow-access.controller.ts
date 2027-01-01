// Workflow access grants, per-transition access and state column locks (02-interfaces.md §3 AccessModule;
// track-k-access-workspace.md Task 12). All routes need `manage_access`; writes are audited `access.workflow` /
// `access.transition` / `access.state_lock`, and a refusal is audited as `denied.access.*` by the global
// `AuditDeniedInterceptor` (WorkspaceModule).
import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import {
  type StateLocksResult,
  type StateColumnLockInput,
  StateColumnLockInputSchema,
  StateLocksResultSchema,
  type TransitionAccess,
  type TransitionAccessInput,
  TransitionAccessInputSchema,
  TransitionAccessSchema,
  type WorkflowAccess,
  type WorkflowAccessDTO,
  WorkflowAccessDTOSchema,
  type WorkflowAccessInput,
  WorkflowAccessInputSchema,
  WorkflowAccessSchema,
} from '@wb/types';
import { Contract } from '../../common/contract';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { AuditDenied } from '../workspace/audit-denied.interceptor';
import { RequirePermission } from '../workspace/require-permission';
import { WorkflowAccessService } from './workflow-access.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

const StateColumnLockInputListSchema = z.array(StateColumnLockInputSchema);

/** `GET/PUT /v1/workflows/:id/access…`, `PUT /v1/workflows/:id/state-locks` (02 §3 AccessModule; Task 12). */
@Controller('v1/workflows')
export class WorkflowAccessController {
  constructor(private readonly workflowAccess: WorkflowAccessService) {}

  @Get(':id/access')
  @Contract({ response: WorkflowAccessDTOSchema })
  @TenantFrom('workflow', 'id')
  @RequirePermission('manage_access')
  getAccess(@Param('id') id: string): Promise<WorkflowAccessDTO> {
    return this.workflowAccess.getWorkflowAccess(tenantContext(), id);
  }

  @Put(':id/access/:roleKey')
  @ConfigWrite()
  @Contract({ body: WorkflowAccessInputSchema, response: WorkflowAccessSchema })
  @TenantFrom('workflow', 'id')
  @AuditDenied('access.workflow')
  @RequirePermission('manage_access')
  putGrant(
    @Param('id') id: string,
    @Param('roleKey') roleKey: string,
    @Body(new ZodValidationPipe(WorkflowAccessInputSchema)) body: WorkflowAccessInput,
  ): Promise<WorkflowAccess> {
    return this.workflowAccess.putWorkflowGrant(tenantContext(), id, roleKey, body);
  }

  @Put(':id/state-locks')
  @ConfigWrite()
  @Contract({ body: StateColumnLockInputListSchema, response: StateLocksResultSchema })
  @TenantFrom('workflow', 'id')
  @AuditDenied('access.state_lock')
  @RequirePermission('manage_access')
  putStateLocks(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(StateColumnLockInputListSchema)) body: StateColumnLockInput[],
  ): Promise<StateLocksResult> {
    return this.workflowAccess.putStateLocks(tenantContext(), id, body);
  }
}

/** `PUT /v1/transitions/:id/access` (02 §3 AccessModule; Task 12). */
@Controller('v1/transitions')
export class TransitionAccessController {
  constructor(private readonly workflowAccess: WorkflowAccessService) {}

  @Put(':id/access')
  @ConfigWrite()
  @Contract({ body: TransitionAccessInputSchema, response: TransitionAccessSchema })
  @TenantFrom('transition', 'id')
  @AuditDenied('access.transition')
  @RequirePermission('manage_access')
  putAccess(@Param('id') id: string, @Body(new ZodValidationPipe(TransitionAccessInputSchema)) body: TransitionAccessInput): Promise<TransitionAccess> {
    return this.workflowAccess.putTransitionAccess(tenantContext(), id, body);
  }
}
