import { Injectable } from '@nestjs/common';
import type { AvailableTransitionDTO, WorkflowSampleRunRequest, WorkflowSampleRunResult, MigrationHistoryRequest, MigrationHistoryResult, MigrationBulkRunsRequest, MigrationBulkRunsResult, MigrationRunsRequest, MigrationRunsResult, RunDTO, TransitionRequest, TransitionResult } from '@wb/types';
import type { JobDTO } from '@wb/types';
import type { Transaction } from 'kysely';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { AdoptRunService, type WriteStatus, type WriteStatuses } from './adoption/adopt-run.service';
import { ImportHistoryService } from './adoption/import-history.service';
import type { MigrationWriteToken } from '../rows/migration-token';
import type { PostCommit } from '../../common/post-commit';
import { LedgerService } from './ledger.service';
import { PublishService } from './publish.service';
import { type FireOptions, PipelineService } from './pipeline/pipeline.service';
import { SampleRunService } from './pipeline/sample-run.service';
import { type StartSpec, StartRunService } from './pipeline/start-run.service';

export type { FireOptions, StartSpec };
export type { WriteStatus };
// A track that owns a job kind of its own (Track H: `payments.reconcile`) registers its handler through the façade too.
// (never `registerEngineHandler`: a track registers through the wrapper, which refuses to replace an existing kind.)
export { registerTrackEngineHandler } from './jobs/engine-job-runner';
export type { EngineJobContext, EnginePrepared, ThreePhaseHandler } from './jobs/engine-job-runner';
export type { JobRow } from './jobs/engine-jobs.service';
// The config exporter reads published graphs and writes them as files: it takes the workflow-document mapping and the secret masks through the façade.
export { GraphRepo, toEmitterDTO, toStateDTO, toStateDTOs, toTimerDTO, toTransitionDTO, toVersionDTO, type GraphRows, type GraphSnapshot } from './graph.repo';
export { MASK, maskSecretKeys } from './mask-secret-keys';
export { maskDeep, maskUrl, maskedIn, uuidsIn } from './export-mask';
export { PublishService } from './publish.service';
export { UnpublishService, type UnpublishOptions, type UnpublishResult } from './unpublish.service';
export type { UnpublishPreview } from '@wb/types';
export { pickFallback } from './fallback';
export { lockWorkflowVersions } from './version-locks';
export { ActivationGates, gateError, type GateCode, type GateResult } from './activation-gates';
export type { PublishPins } from './validate.service';
export { WorkflowsService } from './workflows.service';
export { BindingsService } from './bindings.service';
// config apply writes invokers and samples inside its own transaction (their `…InTx` helpers)
export { InvokersService } from './automation/invokers.service';
export { WorkflowSamplesService } from './samples/samples.service';
// The config shadow checks (replay, rules impact) evaluate recorded moves on an in-memory graph: they take the sample evaluator and its helpers through the façade.
export { evaluateSample, type SampleEvaluation } from './pipeline/sample-eval';
export { shapeAnswer } from './pipeline/sample-capture.service';
export { isRuleTransform } from './pipeline/stages/rule-transform';
export type { TransitionRow } from './pipeline/run-move';
export { engineRuleRefs, transitionExprs, type EngineRuleEnv } from './rule-support';
export { selectRowById } from './row-sql';
export { WorkflowExportDocSchema } from './workflow-export';
export { MAX_FREE_STRING, docToRows, formIdsOf, mapEffectTables, mapFnRefs, maskEffects, refIdsOf, rowsToDoc, sensitiveIn, type ExportSource, type WorkflowExportDoc, type WorkflowExtras } from './workflow-export';

/**
 * The engine façade (02 §3 "Module split", Task 18b): the one provider `EngineModule` exports. Other tracks start runs and fire
 * transitions through it and import nothing below `engine.module`. (`available` is an addition to the plan's two methods: the
 * `TransitionsModule` route needs it.)
 */
@Injectable()
export class EngineService {
  constructor(
    private readonly starts: StartRunService,
    private readonly pipeline: PipelineService,
    private readonly ledger: LedgerService,
    private readonly adoption: AdoptRunService,
    private readonly history: ImportHistoryService,
    private readonly sampleRuns: SampleRunService,
    private readonly publisher: PublishService,
  ) {}

  /** (`modules/tables` only: the column rename) Publishes a draft version inside the caller's transaction; `post` runs after the commit. */
  async publishVersionInTx(tx: Transaction<DB>, ctx: TenantContext, versionId: string, opts: { checkLedgerPost?: boolean } = {}): Promise<{ post: PostCommit[] }> {
    const { post } = await this.publisher.publishInTx(tx, ctx, versionId, undefined, opts);
    return { post };
  }

  /** (`modules/tables` only: the column rename's dry run) Whether publishing this version needs the `ledger_post` right. */
  versionNeedsLedgerPost(tx: Transaction<DB>, ws: string, versionId: string): Promise<boolean> {
    return this.publisher.needsLedgerPost(tx, ws, versionId);
  }

  /** (`modules/tables` only: the column rename) The versions of a workspace that still have a running run, with the workflow each belongs to. */
  async versionsWithOpenRuns(tx: Transaction<DB>, ws: string): Promise<{ versionId: string; workflowId: string }[]> {
    const rows = await tx.selectFrom('workflow_runs').select(['version_id', 'workflow_id']).distinct().where('workspace_id', '=', ws).where('status', '=', 'running').execute();
    return rows.map((r) => ({ versionId: r.version_id, workflowId: r.workflow_id }));
  }

  startRun(ctx: TenantContext, s: StartSpec): Promise<RunDTO> {
    return this.starts.start(ctx, s);
  }

  fire(ctx: TenantContext, runId: string, key: string, req: TransitionRequest, opts?: FireOptions): Promise<TransitionResult> {
    return this.pipeline.fire(ctx, runId, key, req, opts);
  }

  /** (CE-M2, `modules/migration` only) Adopt runs for imported rows inside the caller's transaction, holding a minted migration token. */
  adoptRuns(tx: Transaction<DB>, ctx: TenantContext, token: MigrationWriteToken, batch: { id: string; tableId: string }, req: MigrationRunsRequest, writeStatus: WriteStatus): Promise<MigrationRunsResult> {
    return this.adoption.adopt(tx, ctx, token, batch, req, writeStatus);
  }

  /** (MIG1-T2, `modules/migration` only) Adopt up to 5000 runs with set statements; an item that cannot be adopted is refused alone. */
  adoptRunsBulk(tx: Transaction<DB>, ctx: TenantContext, token: MigrationWriteToken, batch: { id: string; tableId: string }, req: MigrationBulkRunsRequest, writeStatuses: WriteStatuses): Promise<MigrationBulkRunsResult> {
    return this.adoption.adoptMany(tx, ctx, token, batch, req, writeStatuses);
  }

  /** (MIG1-T4, `modules/migration` only) Start the held timers of an overdue adopted run from now; clears the flag and logs who did it. */
  restartMigrationTimers(tx: Transaction<DB>, ctx: TenantContext, runId: string): Promise<{ runId: string; timers: number }> {
    return this.adoption.restartTimers(tx, ctx, runId);
  }

  /** (CE-M3, `modules/migration` only) Import run and row history with its original dates inside the caller's transaction. */
  importHistory(tx: Transaction<DB>, ctx: TenantContext, token: MigrationWriteToken, batch: { id: string; tableId: string }, req: MigrationHistoryRequest): Promise<MigrationHistoryResult> {
    return this.history.import(tx, ctx, token, batch, req);
  }

  /** (`modules/config` only) The saved-sample suite run of a workflow; `designChecked` when the config gate replaced the design-rights check. */
  runSamples(ctx: TenantContext, workflowId: string, req: WorkflowSampleRunRequest, opts?: { designChecked?: boolean; budgetMs?: number }): Promise<WorkflowSampleRunResult[]> {
    return this.sampleRuns.run(ctx, workflowId, req, opts);
  }

  available(ctx: TenantContext, runId: string): Promise<AvailableTransitionDTO[]> {
    return this.pipeline.available(ctx, runId);
  }

  /** (`modules/transitions` bulk fire only) Checks the shared form once before any row moves; see `PipelineService.checkSharedForm`. */
  checkSharedForm(ctx: TenantContext, runIds: readonly string[], key: string, input: Record<string, unknown>): Promise<Map<string, string>> {
    return this.pipeline.checkSharedForm(ctx, runIds, key, input);
  }

  /**
   * (Track X) The job ledger's retry body inside the caller's transaction (a member of `ws`: a platform worker transaction for
   * the console's bulk retry and DLQ replay). Same rules and errors as `POST /v1/jobs/:id/retry`.
   */
  retryJobInTx(tx: Transaction<DB>, ws: string, jobId: string): Promise<JobDTO> {
    return this.ledger.retryInTx(tx, ws, jobId);
  }

  /** (Track X) The job-status push after `retryJobInTx`'s transaction committed. */
  notifyJobRetried(ws: string, jobId: string): Promise<void> {
    return this.ledger.notifyRetried(ws, jobId);
  }
}
