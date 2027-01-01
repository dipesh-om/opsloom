import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { type ConfigExportDTO, ConfigExportDTOSchema, type ConfigSecretListDTO, ConfigSecretListDTOSchema, ConfigSecretSetRequestSchema, SecretNameDTOSchema, type SecretNameDTO, type ConfigSamplesRunDTO, ConfigSamplesRunDTOSchema, type ConfigSamplesRunRequest, ConfigSamplesRunRequestSchema, type ConfigPolicyDTO, ConfigPolicyDTOSchema, type ConfigPolicyRequest, ConfigPolicyRequestSchema, type ApplyPlanRequest, ApplyPlanRequestSchema, type ApprovePlanRequest, ApprovePlanRequestSchema, type ConfigDiffDTO, ConfigDiffDTOSchema, type ApplyResultDTO, ApplyResultDTOSchema, DeploymentDTOSchema, type DeploymentDTO, type PlanAcceptedDTO, PlanAcceptedDTOSchema, type PlanDTO, PlanDTOSchema, type PlanRequest, PlanRequestSchema, type PushRequest, PushRequestSchema, type PushResultDTO, PushResultDTOSchema, type ConfigLockDTO, ConfigLockDTOSchema, type ConfigLockRequest, ConfigLockRequestSchema, type ConfigUnlockRequest, ConfigUnlockRequestSchema, type StatusDTO, StatusDTOSchema, type VerifyAcceptedDTO, VerifyAcceptedDTOSchema, type VerifyDTO, VerifyDTOSchema, type VerifyRequest, VerifyRequestSchema, type WatchDTO, WatchDTOSchema, type WatchRequest, WatchRequestSchema } from '@wb/types';
import { renderPackage } from '@wb/config-format';
import { Contract } from '../../common/contract';
import { RateLimit } from '../../common/rate-limit';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { ApiKeyScope } from '../api-keys/api-key.decorators';
import { TenantWorkspace } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { ConfigApplyService } from './apply/config-apply.service';
import { configGate } from './config-auth';
import { ConfigLockService } from './lock/config-lock.service';
import { ConfigDriftService } from './drift/config-drift';
import { ConfigPlanService } from './plan/config-plan.service';
import { ConfigVerifyService } from './verify/config-verify.service';
import { ConfigSamplesService } from './config-samples.service';
import { ConfigExportService } from './export/config-export.service';
import { NamedSecretsService } from './secrets/named-secrets.service';
import { ConfigWatchService } from './watch/config-watch.service';

/** Workspace config as code (spec 2026-10-16). Sessions need manage_workspace or manage_tables; keys the `config:*` scope of the call. */
@Controller('v1/workspaces/:ws/config')
export class ConfigController {
  constructor(
    private readonly exporter: ConfigExportService,
    private readonly samples: ConfigSamplesService,
    private readonly secrets: NamedSecretsService,
    private readonly apply: ConfigApplyService,
    private readonly plans: ConfigPlanService,
    private readonly lock: ConfigLockService,
    private readonly drift: ConfigDriftService,
    private readonly verifier: ConfigVerifyService,
    private readonly watcher: ConfigWatchService,
  ) {}

  /** The whole configuration as canonical files, plus what the export leaves out and why. Read in one snapshot, after the gate in the same one. */
  @Contract({ response: ConfigExportDTOSchema })
  @Get('export')
  @ApiKeyScope('config:read')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  export(): Promise<ConfigExportDTO> {
    const ctx = tenantContext();
    return this.exporter.exportWithOmitted(ctx, async (tx) => void (await configGate(tx, ctx, 'read')), { drafts: true }).then(({ model, omitted }) => ({ files: Object.fromEntries(renderPackage(model)), formatVersion: 1, omitted }));
  }

  /**
   * Runs the saved samples of the named workflows (default all) of this workspace: plan need. A key not found in the workspace is
   * reported `found: false`, never run. Results carry statuses and keys only (the sample run's own contract).
   */
  @Contract({ body: ConfigSamplesRunRequestSchema, response: ConfigSamplesRunDTOSchema })
  @Post('samples/run')
  @HttpCode(200)
  @ApiKeyScope('config:plan')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  runSamples(@Body(new ZodValidationPipe(ConfigSamplesRunRequestSchema)) body: ConfigSamplesRunRequest): Promise<ConfigSamplesRunDTO> {
    return this.samples.run(tenantContext(), body);
  }

  /** The names set in this workspace (never a value): the read gate. */
  @Contract({ response: ConfigSecretListDTOSchema })
  @Get('secrets')
  @ApiKeyScope('config:read')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  listSecrets(): Promise<ConfigSecretListDTO> {
    return this.secrets.list(tenantContext());
  }

  /**
   * Sets (or rotates) the named secret: the apply gate. The value is write-only: sealed, never returned, audited by name only; a name is
   * UPPER_SNAKE (422 otherwise). The answer is the listing entry of the name.
   */
  @Contract({ body: ConfigSecretSetRequestSchema, response: SecretNameDTOSchema })
  @Put('secrets/:name')
  @ApiKeyScope('config:apply')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  setSecret(@Param('name') name: string, @Body() body: unknown): Promise<SecretNameDTO> {
    // raw name and body: the service checks them after the gate, and a refusal never echoes any of them
    return this.secrets.setFromRequest(tenantContext(), name, body);
  }

  /**
   * Sets the policy that guards apply (four eyes, open mode). Session only: no `@ApiKeyScope`, so a key never reaches it. `manage_workspace`,
   * audited. The policy is in no export, diff or apply: it changes here and nowhere else.
   */
  @Contract({ body: ConfigPolicyRequestSchema, response: ConfigPolicyDTOSchema })
  @Put('policy')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  setPolicy(@Body(new ZodValidationPipe(ConfigPolicyRequestSchema)) body: ConfigPolicyRequest): Promise<ConfigPolicyDTO> {
    return this.apply.setPolicy(tenantContext(), body);
  }

  /** Sets the workspace `locked` (configuration changes only by apply) or `open`: the owner, with a session (no `@ApiKeyScope`, so a key never reaches it). Audited. */
  @Contract({ body: ConfigLockRequestSchema, response: ConfigLockDTOSchema })
  @Post('lock')
  @HttpCode(200)
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  setLock(@Body(new ZodValidationPipe(ConfigLockRequestSchema)) body: ConfigLockRequest): Promise<ConfigLockDTO> {
    return this.lock.setMode(tenantContext(), body);
  }

  /** Break-glass: the owner unlocks a locked workspace for 1-240 minutes with a reason; audited, the owners are notified. Edits made then are drift. */
  @Contract({ body: ConfigUnlockRequestSchema, response: ConfigLockDTOSchema })
  @Post('unlock')
  @HttpCode(200)
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  unlock(@Body(new ZodValidationPipe(ConfigUnlockRequestSchema)) body: ConfigUnlockRequest): Promise<ConfigLockDTO> {
    return this.lock.unlock(tenantContext(), body);
  }

  /** Starts a plan (202 `{planId}`): the plan need. The environment is the workspace's own, set by a person; the request must name it. */
  @Contract({ body: PlanRequestSchema, response: PlanAcceptedDTOSchema })
  @Post('plans')
  @HttpCode(202)
  @ApiKeyScope('config:plan')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  createPlan(@Body(new ZodValidationPipe(PlanRequestSchema)) body: PlanRequest): Promise<PlanAcceptedDTO> {
    return this.plans.create(tenantContext(), body);
  }

  /** The changes the files would make against this workspace (a plan's computation, no checks, nothing stored). */
  @Contract({ body: PlanRequestSchema, response: ConfigDiffDTOSchema })
  @Post('diff')
  @HttpCode(200)
  @ApiKeyScope('config:plan')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  diff(@Body(new ZodValidationPipe(PlanRequestSchema)) body: PlanRequest): Promise<ConfigDiffDTO> {
    return this.plans.diff(tenantContext(), body);
  }

  /** The plan: its status, changes, findings (codes, keys and counts) and report. `expired` is decided on read. */
  @Contract({ response: PlanDTOSchema })
  @Get('plans/:id')
  @ApiKeyScope('config:plan')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  getPlan(@Param('id') id: string): Promise<PlanDTO> {
    return this.plans.get(tenantContext(), id);
  }

  /**
   * A second person's approval of this exact plan. Session only (no `@ApiKeyScope`: a key never reaches it), `manage_workspace`. It is recorded against the
   * plan's id and hashes; the apply takes the approver from it, never from a request.
   */
  @Contract({ body: ApprovePlanRequestSchema, response: PlanDTOSchema })
  @Post('plans/:id/approve')
  @HttpCode(200)
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  approvePlan(@Param('id') id: string, @Body(new ZodValidationPipe(ApprovePlanRequestSchema)) body: ApprovePlanRequest): Promise<PlanDTO> {
    return this.plans.approve(tenantContext(), id, body);
  }

  /** Applies the plan by id: exactly the planned changes. The answer carries the warnings and the new webhook endpoints (the only place a webhook URL is shown). */
  @Contract({ body: ApplyPlanRequestSchema, response: ApplyResultDTOSchema })
  @Post('deployments')
  @HttpCode(201)
  @ApiKeyScope('config:apply')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  applyPlan(@Body(new ZodValidationPipe(ApplyPlanRequestSchema)) body: ApplyPlanRequest): Promise<ApplyResultDTO> {
    return this.plans.applyPlan(tenantContext(), body);
  }

  /** Plan in one call, open mode only (a locked workspace is refused). Applies only an approved, unblocked plan; otherwise answers what is needed. */
  @Contract({ body: PushRequestSchema, response: PushResultDTOSchema })
  @Post('push')
  @HttpCode(200)
  @ApiKeyScope('config:apply')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  push(@Body(new ZodValidationPipe(PushRequestSchema)) body: PushRequest): Promise<PushResultDTO> {
    return this.plans.push(tenantContext(), body);
  }

  /** The lock, the last deployment and the objects edited outside a deploy (ids and hashes only: never a value). Drift is only judged for a locked workspace. */
  @Contract({ response: StatusDTOSchema })
  @Get('status')
  @ApiKeyScope('config:read')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  status(): Promise<StatusDTO> {
    return this.drift.status(tenantContext());
  }

  /**
   * Starts a verify of a deployment (default: the latest) as a job (202 `{deploymentId}`): the plan need (`config:plan`, a session's plan right), as config-auth counts verify
   * with plan. It tests and reads; it changes nothing in the workspace and never calls a write operation of a connector. `accessTests` are the expectations of `tests/access`.
   */
  @Contract({ body: VerifyRequestSchema, response: VerifyAcceptedDTOSchema })
  @Post('verify')
  @HttpCode(202)
  @ApiKeyScope('config:plan')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  startVerify(@Body(new ZodValidationPipe(VerifyRequestSchema)) body: VerifyRequest): Promise<VerifyAcceptedDTO> {
    return this.verifier.request(tenantContext(), body);
  }

  /** The verify result of a deployment: rows of keys, statuses and counts. `finishedAt` is absent while the job runs. */
  @Contract({ response: VerifyDTOSchema })
  @Get('verify/:deploymentId')
  @ApiKeyScope('config:plan')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  getVerify(@Param('deploymentId') deploymentId: string): Promise<VerifyDTO> {
    return this.verifier.get(tenantContext(), deploymentId);
  }

  /** A deployment as recorded: result word and verify rows. The webhook URLs of the apply are in its answer only. */
  @Contract({ response: DeploymentDTOSchema })
  @Get('deployments/:id')
  @ApiKeyScope('config:read')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  getDeployment(@Param('id') id: string): Promise<DeploymentDTO> {
    return this.plans.getDeployment(tenantContext(), id);
  }

  /**
   * Compares the failures of the `forMinutes` before and after the deployment finished and ties them to the objects it changed (stored on the deployment,
   * object ids and counts only). The apply gate: it writes the deployment's `watch`.
   */
  @Contract({ body: WatchRequestSchema, response: WatchDTOSchema })
  @Post('deployments/:id/watch')
  @HttpCode(200)
  @ApiKeyScope('config:apply')
  @TenantWorkspace()
  @RateLimit('config', { capacity: 30, refillPerMinute: 30, perCaller: true })
  watch(@Param('id') id: string, @Body(new ZodValidationPipe(WatchRequestSchema)) body: WatchRequest): Promise<WatchDTO> {
    return this.watcher.window(tenantContext(), id, body.forMinutes);
  }
}
