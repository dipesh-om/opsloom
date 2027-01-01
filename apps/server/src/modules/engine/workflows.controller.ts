import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  type CreateWorkflowRequest,
  CreateWorkflowRequestSchema,
  type EmitterDTO,
  EmitterDTOSchema,
  type EmitterInput,
  EmitterInputSchema,
  type RenameKeyRequest,
  RenameKeyRequestSchema,
  type RenameKeyResult,
  RenameKeyResultSchema,
  type StateDTO,
  StateDTOSchema,
  type StateInput,
  StateInputSchema,
  type StateTimer,
  type StateTimerInput,
  StateTimerInputSchema,
  StateTimerSchema,
  type TransitionDTO,
  TransitionDTOSchema,
  type TransitionInput,
  TransitionInputSchema,
  type UpdateWorkflowRequest,
  UpdateWorkflowRequestSchema,
  type WorkflowDTO,
  WorkflowDTOSchema,
  type WorkflowGraphDTO,
  WorkflowGraphDTOSchema,
  type WorkflowSummaryDTO,
  WorkflowSummaryDTOSchema,
  type ValidationReport,
  ValidationReportSchema,
  type WorkflowVersionDTO,
  WorkflowVersionDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom, TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { ValidateService } from './validate.service';
import { WorkflowExportDocSchema, type WorkflowExportDoc } from './workflow-export';
import { WorkflowsService, type ImportResult } from './workflows.service';
import { ConfigWrite } from '../config/lock/config-write.decorator';

const PatchStateSchema = StateInputSchema.partial();
const PatchTransitionSchema = TransitionInputSchema.partial();
const PatchEmitterSchema = EmitterInputSchema.partial();
const PatchTimerSchema = StateTimerInputSchema.partial();

/**
 * Workflow definitions (02 §3, Track D Task 3): workflows, drafts and graph editing. Reads are open to members; every
 * write needs "design" (`design_workflows` or `workflow_access.can_design`), checked in the service.
 */
const ImportWorkflowRequestSchema = z.strictObject({
  document: WorkflowExportDocSchema,
  key: CreateWorkflowRequestSchema.shape.key.optional(),
  name: CreateWorkflowRequestSchema.shape.name.optional(),
});
type ImportWorkflowRequest = z.infer<typeof ImportWorkflowRequestSchema>;
const DiffQuerySchema = z.strictObject({ against: z.string().uuid() });
const VersionRefSchema = z.object({ id: z.string(), version: z.number().int(), status: z.string() });
const NamedDiffSchema = z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() }));
const ItemDiffSchema = z.object({ added: z.array(z.string()), removed: z.array(z.string()), changed: z.record(z.string(), NamedDiffSchema) });
const WorkflowDiffResponseSchema = z.object({
  from: VersionRefSchema,
  to: VersionRefSchema,
  diff: z.object({ empty: z.boolean(), settings: NamedDiffSchema, states: ItemDiffSchema, transitions: ItemDiffSchema, emitters: ItemDiffSchema, timers: ItemDiffSchema }),
});
const ImportWorkflowResponseSchema = z.object({
  workflow: WorkflowDTOSchema,
  maskedPaths: z.array(z.string()),
  unresolved: z.array(z.string()),
  foreignIds: z.array(z.string()),
  dropped: z.array(z.string()),
});

@Controller('v1')
export class WorkflowsController {
  constructor(
    private readonly workflows: WorkflowsService,
    private readonly validation: ValidateService,
  ) {}

  /** GET /v1/workspaces/:ws/workflows: member → WorkflowSummaryDTO[] */
  @Contract({ response: z.array(WorkflowSummaryDTOSchema) })
  @Get('workspaces/:ws/workflows')
  @TenantWorkspace()
  list(): Promise<WorkflowSummaryDTO[]> {
    return this.workflows.list(tenantContext());
  }

  /** POST /v1/workspaces/:ws/workflows: design_workflows → 201 WorkflowDTO; 409 duplicate_key */
  @Contract({ body: CreateWorkflowRequestSchema, response: WorkflowDTOSchema, status: 201 })
  @Post('workspaces/:ws/workflows')
  @ConfigWrite()
  @TenantWorkspace()
  create(@Body(new ZodValidationPipe(CreateWorkflowRequestSchema)) body: CreateWorkflowRequest): Promise<WorkflowDTO> {
    return this.workflows.create(tenantContext(), body);
  }

  /** GET /v1/workflows/:id: member → WorkflowDTO (non-designers: no drafts, no start checks/effects) */
  @Contract({ response: WorkflowDTOSchema })
  @Get('workflows/:id')
  @TenantFrom('workflow', 'id')
  get(@Param('id') id: string): Promise<WorkflowDTO> {
    return this.workflows.get(tenantContext(), id);
  }

  /** PATCH /v1/workflows/:id: design → WorkflowDTO */
  @Contract({ body: UpdateWorkflowRequestSchema, response: WorkflowDTOSchema })
  @Patch('workflows/:id')
  @ConfigWrite()
  @TenantFrom('workflow', 'id')
  update(@Param('id') id: string, @Body(new ZodValidationPipe(UpdateWorkflowRequestSchema)) body: UpdateWorkflowRequest): Promise<WorkflowDTO> {
    return this.workflows.update(tenantContext(), id, body);
  }

  /** POST /v1/workflows/:id/draft: design → 200 WorkflowVersionDTO (the existing draft or a new copy of the published graph) */
  @Contract({ response: WorkflowVersionDTOSchema })
  @Post('workflows/:id/draft')
  @ConfigWrite()
  @HttpCode(200)
  @TenantFrom('workflow', 'id')
  draft(@Param('id') id: string): Promise<WorkflowVersionDTO> {
    return this.workflows.createDraft(tenantContext(), id);
  }

  /** GET /v1/workflow-versions/:id: design → the full WorkflowGraphDTO; other members → 404 for a draft, the redacted graph otherwise */
  @Contract({ response: WorkflowGraphDTOSchema })
  @Get('workflow-versions/:id')
  @TenantFrom('workflow_version', 'id')
  graph(@Param('id') id: string): Promise<WorkflowGraphDTO> {
    return this.workflows.loadGraph(tenantContext(), id);
  }

  /** GET /v1/workflow-versions/:id/export: design → the version as a keyed JSON document (no ids, secrets masked) */
  @Contract({ response: WorkflowExportDocSchema })
  @Get('workflow-versions/:id/export')
  @TenantFrom('workflow_version', 'id')
  exportVersion(@Param('id') id: string): Promise<WorkflowExportDoc> {
    return this.workflows.exportVersion(tenantContext(), id);
  }

  /** GET /v1/workflow-versions/:id/diff?against=:other: design → what changed from `against` to `:id` (masked export documents, states/transitions/emitters/timers by key); 404 for a version of another workflow */
  @Contract({ response: WorkflowDiffResponseSchema })
  @Get('workflow-versions/:id/diff')
  @TenantFrom('workflow_version', 'id')
  diff(@Param('id') id: string, @Query(new ZodValidationPipe(DiffQuerySchema)) q: z.infer<typeof DiffQuerySchema>) {
    return this.workflows.diffVersions(tenantContext(), id, q.against);
  }

  /** POST /v1/workflow-versions/:id/rollback: design → 201 WorkflowVersionDTO (a new draft copying the published or archived version `:id`); 409 conflict while a draft exists */
  @Contract({ response: WorkflowVersionDTOSchema, status: 201 })
  @Post('workflow-versions/:id/rollback')
  @ConfigWrite()
  @TenantFrom('workflow_version', 'id')
  rollback(@Param('id') id: string): Promise<WorkflowVersionDTO> {
    return this.workflows.rollbackTo(tenantContext(), id);
  }

  /** POST /v1/workspaces/:ws/workflows/import: design_workflows → 201 {workflow, maskedPaths, unresolved, foreignIds, dropped} (new workflow; `dropped` = forms and role keys not found here, draft v1 from the document); 409 duplicate_key */
  @Contract({ body: ImportWorkflowRequestSchema, response: ImportWorkflowResponseSchema, status: 201 })
  @Post('workspaces/:ws/workflows/import')
  @ConfigWrite()
  @TenantWorkspace()
  importWorkflow(@Body(new ZodValidationPipe(ImportWorkflowRequestSchema)) body: ImportWorkflowRequest): Promise<ImportResult> {
    return this.workflows.importDoc(tenantContext(), body.document, { key: body.key, name: body.name });
  }

  /** POST /v1/workflow-versions/:id/validate: design → 200 ValidationReport (`ok` = no error-level problem) */
  @Contract({ response: ValidationReportSchema })
  @Post('workflow-versions/:id/validate')
  @HttpCode(200)
  @TenantFrom('workflow_version', 'id')
  validate(@Param('id') id: string): Promise<ValidationReport> {
    return this.validation.report(tenantContext(), id);
  }

  // ---- states

  /** POST /v1/workflow-versions/:id/states: design → 201 StateDTO; 409 workflow_locked, duplicate_key */
  @Contract({ body: StateInputSchema, response: StateDTOSchema, status: 201 })
  @Post('workflow-versions/:id/states')
  @ConfigWrite()
  @TenantFrom('workflow_version', 'id')
  createState(@Param('id') id: string, @Body(new ZodValidationPipe(StateInputSchema)) body: StateInput): Promise<StateDTO> {
    return this.workflows.createState(tenantContext(), id, body);
  }

  /** PATCH /v1/states/:id: design → StateDTO; 409 workflow_locked */
  @Contract({ body: PatchStateSchema, response: StateDTOSchema })
  @Patch('states/:id')
  @ConfigWrite()
  @TenantFrom('state', 'id')
  updateState(@Param('id') id: string, @Body(new ZodValidationPipe(PatchStateSchema)) body: Partial<StateInput>): Promise<StateDTO> {
    return this.workflows.updateState(tenantContext(), id, body);
  }

  /** POST /v1/workflow-versions/:id/run-variables/:name/rename: design, drafts only → RenameKeyResult; 409 workflow_locked, duplicate_key; 404 unknown variable; `dryRun` writes nothing */
  @Contract({ body: RenameKeyRequestSchema, response: RenameKeyResultSchema, status: 200 })
  @Post('workflow-versions/:id/run-variables/:name/rename')
  @ConfigWrite()
  @HttpCode(200)
  @TenantFrom('workflow_version', 'id')
  renameRunVariable(@Param('id') id: string, @Param('name') name: string, @Body(new ZodValidationPipe(RenameKeyRequestSchema)) body: RenameKeyRequest): Promise<RenameKeyResult> {
    return this.workflows.renameRunVariable(tenantContext(), id, name, body);
  }

  /** POST /v1/states/:id/rename: design, drafts only → RenameKeyResult; 409 workflow_locked, duplicate_key; `dryRun` writes nothing */
  @Contract({ body: RenameKeyRequestSchema, response: RenameKeyResultSchema, status: 200 })
  @Post('states/:id/rename')
  @ConfigWrite()
  @HttpCode(200)
  @TenantFrom('state', 'id')
  renameState(@Param('id') id: string, @Body(new ZodValidationPipe(RenameKeyRequestSchema)) body: RenameKeyRequest): Promise<RenameKeyResult> {
    return this.workflows.renameState(tenantContext(), id, body);
  }

  /** DELETE /v1/states/:id: design → 204; 409 workflow_locked */
  @Contract({ response: null, status: 204 })
  @Delete('states/:id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantFrom('state', 'id')
  async deleteState(@Param('id') id: string): Promise<void> {
    await this.workflows.deleteState(tenantContext(), id);
  }

  // ---- transitions

  /** POST /v1/workflow-versions/:id/transitions: design → 201 TransitionDTO; 409 workflow_locked, 422 type_mismatch */
  @Contract({ body: TransitionInputSchema, response: TransitionDTOSchema, status: 201 })
  @Post('workflow-versions/:id/transitions')
  @ConfigWrite()
  @TenantFrom('workflow_version', 'id')
  createTransition(@Param('id') id: string, @Body(new ZodValidationPipe(TransitionInputSchema)) body: TransitionInput): Promise<TransitionDTO> {
    return this.workflows.createTransition(tenantContext(), id, body);
  }

  /** PATCH /v1/transitions/:id: design → TransitionDTO; 409 workflow_locked, 422 type_mismatch */
  @Contract({ body: PatchTransitionSchema, response: TransitionDTOSchema })
  @Patch('transitions/:id')
  @ConfigWrite()
  @TenantFrom('transition', 'id')
  updateTransition(@Param('id') id: string, @Body(new ZodValidationPipe(PatchTransitionSchema)) body: Partial<TransitionInput>): Promise<TransitionDTO> {
    return this.workflows.updateTransition(tenantContext(), id, body);
  }

  /** POST /v1/transitions/:id/rename: design, drafts only → RenameKeyResult; 409 workflow_locked, duplicate_key; `dryRun` writes nothing */
  @Contract({ body: RenameKeyRequestSchema, response: RenameKeyResultSchema, status: 200 })
  @Post('transitions/:id/rename')
  @ConfigWrite()
  @HttpCode(200)
  @TenantFrom('transition', 'id')
  renameTransition(@Param('id') id: string, @Body(new ZodValidationPipe(RenameKeyRequestSchema)) body: RenameKeyRequest): Promise<RenameKeyResult> {
    return this.workflows.renameTransition(tenantContext(), id, body);
  }

  /** DELETE /v1/transitions/:id: design → 204; 409 workflow_locked */
  @Contract({ response: null, status: 204 })
  @Delete('transitions/:id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantFrom('transition', 'id')
  async deleteTransition(@Param('id') id: string): Promise<void> {
    await this.workflows.deleteTransition(tenantContext(), id);
  }

  // ---- emitters

  /** POST /v1/workflow-versions/:id/emitters: design → 201 EmitterDTO; 409 workflow_locked, 422 type_mismatch */
  @Contract({ body: EmitterInputSchema, response: EmitterDTOSchema, status: 201 })
  @Post('workflow-versions/:id/emitters')
  @ConfigWrite()
  @TenantFrom('workflow_version', 'id')
  createEmitter(@Param('id') id: string, @Body(new ZodValidationPipe(EmitterInputSchema)) body: EmitterInput): Promise<EmitterDTO> {
    return this.workflows.createEmitter(tenantContext(), id, body);
  }

  /** PATCH /v1/emitters/:id: design → EmitterDTO; 409 workflow_locked, 422 type_mismatch */
  @Contract({ body: PatchEmitterSchema, response: EmitterDTOSchema })
  @Patch('emitters/:id')
  @ConfigWrite()
  @TenantFrom('emitter', 'id')
  updateEmitter(@Param('id') id: string, @Body(new ZodValidationPipe(PatchEmitterSchema)) body: Partial<EmitterInput>): Promise<EmitterDTO> {
    return this.workflows.updateEmitter(tenantContext(), id, body);
  }

  /** DELETE /v1/emitters/:id: design → 204; 409 workflow_locked */
  @Contract({ response: null, status: 204 })
  @Delete('emitters/:id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantFrom('emitter', 'id')
  async deleteEmitter(@Param('id') id: string): Promise<void> {
    await this.workflows.deleteEmitter(tenantContext(), id);
  }

  // ---- timers

  /** POST /v1/workflow-versions/:id/timers: design → 201 StateTimer; 409 workflow_locked */
  @Contract({ body: StateTimerInputSchema, response: StateTimerSchema, status: 201 })
  @Post('workflow-versions/:id/timers')
  @ConfigWrite()
  @TenantFrom('workflow_version', 'id')
  createTimer(@Param('id') id: string, @Body(new ZodValidationPipe(StateTimerInputSchema)) body: StateTimerInput): Promise<StateTimer> {
    return this.workflows.createTimer(tenantContext(), id, body);
  }

  /** PATCH /v1/timers/:id: design → StateTimer; 409 workflow_locked */
  @Contract({ body: PatchTimerSchema, response: StateTimerSchema })
  @Patch('timers/:id')
  @ConfigWrite()
  @TenantFrom('timer', 'id')
  updateTimer(@Param('id') id: string, @Body(new ZodValidationPipe(PatchTimerSchema)) body: Partial<StateTimerInput>): Promise<StateTimer> {
    return this.workflows.updateTimer(tenantContext(), id, body);
  }

  /** DELETE /v1/timers/:id: design → 204; 409 workflow_locked */
  @Contract({ response: null, status: 204 })
  @Delete('timers/:id')
  @ConfigWrite()
  @HttpCode(204)
  @TenantFrom('timer', 'id')
  async deleteTimer(@Param('id') id: string): Promise<void> {
    await this.workflows.deleteTimer(tenantContext(), id);
  }
}
