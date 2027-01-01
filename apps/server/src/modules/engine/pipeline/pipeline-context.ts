import type { CheckFailure, NamedCheck, FormRoot, PipelineStepResult, RowDTO, RowValuesInput, TableMeta, TransitionRequest } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import type { AccessService } from '../../access/access.service';
import type { FormsService } from '../../forms/forms.service';
import type { IntegrationsService } from '../../integrations/integrations.service';
import type { FunctionsService } from '../../functions/functions.service';
import type { LedgerWorkflowPost } from '../../ledger/ledger-workflow-post';
import type { GraphSnapshot } from '../graph.repo';
import type { EngineRuleEnv } from '../rule-support';
import type { SqlPreCallLedger } from './pre-call.port';
import type { RunRow, TransitionRow } from './run-move';

/** `effect`: a `fire_transition` in-commit effect (Task 12b); only a `system_only` transition, only by the engine itself. */
export type Trigger =
  | 'user' | 'automatic' | 'signal' | 'timer' | 'fallback' | 'effect';

/** The services the stages call, carried on the context so every stage keeps the plan's `stage(p)` signature (and unit tests hand in fakes). */
export interface PipelineServices {
  forms: Pick<FormsService, 'validateSubmission'>;
  functions: Pick<FunctionsService, 'invoke'>;
  access: Pick<AccessService, 'transitionAccess'>;
  /** Whether these function checks read, as the workflow, a table other than `boundTableId` on which the caller lacks `manage` (their failure message could quote a cell it hides). Absent: false (a test's fakes). */
  readsUnmanagedTable?: (ctx: TenantContext, checks: readonly NamedCheck[], boundTableId: string | null) => Promise<boolean>;
  /** Stage 4: O's `IntegrationsService.execute` (fail-closed stand-in until Track O) and the ledger reads (reuse, read-only). */
  integrations: Pick<IntegrationsService, 'execute'>;
  callLedger: Pick<SqlPreCallLedger, 'operation' | 'findReusable'>;
  /** The `ledger_post` effect's writer (CE-L1 slice 5b); an engine built without the ledger fails such a move closed. */
  ledgerPost?: Pick<LedgerWorkflowPost, 'post' | 'reverse'>;
}

/**
 * Everything one fire of one transition carries from stage to stage (Task 10). Stages 1-4b only read; the commit stage
 * (Task 12) takes the locks and compares `seen` with what it finds.
 */
export interface PipelineContext {
  ctx: TenantContext;
  run: RunRow;
  version: GraphSnapshot;
  transition: TransitionRow;
  /** The row as the caller may see it (hidden columns absent); null for a standalone run. */
  row: RowDTO | null;
  /** Every column's value, for the engine's own evaluation (checks, conditions); null for a standalone run. */
  rowValues: Record<string, unknown> | null;
  table: TableMeta | null;
  trigger: Trigger;
  request: TransitionRequest;
  /** Only a user trigger is interactive: it may be asked to confirm warnings, other triggers count warnings as confirmed. */
  interactive: boolean;
  /** `row.version` and `run.lock_version` as the plain reads of stages 1-4b saw them (Task 12's commit compares). */
  seen: { rowVersion: number | null; lockVersion: number };
  /** The validated input (a pinned form's `values`, else the request input); set by stage 2. */
  input: Record<string, unknown>;
  /** The input split by mappings (stage 2); transforms (Task 11) add to it. */
  values: { columns: RowValuesInput; context: Record<string, unknown> };
  /** Pre-call outputs (`calls.<key>`, Task 11). */
  calls: Record<string, unknown>;
  /** The outputs of the transforms of stage 4b by transform key (Track R Task 56): `transforms.<key>.<field>` in checks after them, effect values and conditions. */
  transformOutputs?: Record<string, unknown>;
  /** The caller's window on the transform answers (`FireOptions.observe`): stage 4b copies `transformOutputs` into it after each transform, so a refused fire is observable too. */
  observe?: { transforms?: Record<string, unknown> };
  /** Aborts when the pipeline's deadline passes (Task 12c; stage 4 and stage 4b stop waiting on it, executors receive it). */
  signal?: AbortSignal;
  /** Wall-clock start of this attempt of stages 1-4b, and the moment (`startedAt + PIPELINE_DEADLINE_MS`) it runs out (Task 12c, H5). Unset: no deadline. */
  startedAt?: number;
  deadlineAt?: number;
  /** The transaction's instant (`now` root) when the stages run inside the commit transaction (a fired child); unset: the current instant is read. */
  now?: string;
  steps: PipelineStepResult[];
  warnings: CheckFailure[];
  /** The key of the state the run is in now, and where the transition leads. */
  fromStateKey: string;
  toStateKey: string;
  services: PipelineServices;
  /**
   * Set when a USER fires an `is_automatic` transition by hand (see `PipelineService`): the commit audits it and writes the
   * run_history note. `bypassed` collects what a forced fire got past (access condition, failing checks).
   */
  handFire?: HandFire;
  /** Set when the trigger is `fallback`: what the failure policy answered (see `FallbackOf`). */
  fallback?: FallbackOf;
  /** The rules the transition's expressions call, as of the transition date (Track R Task 55); unset when none calls a rule. A dry run collects `traces` here. */
  ruleEnv?: EngineRuleEnv;
}

/** Where a fallback fire came from: the transition that failed and its failure code (an emitter's `on_failure` has neither). */
export interface FallbackOf {
  failedTransition?: string;
  code?: string;
}

/** A hand-fire of an automatic transition (human decision 1 Oct 2026). */
export interface HandFire {
  forced: boolean;
  /** The trimmed written reason; set exactly when `forced`. */
  reason?: string;
  bypassed: { stage: 'checks'; key: string; message: string }[];
}

/** `FormRoot` of a run for a pinned form (stage 2). */
export function formRootOf(p: Pick<PipelineContext, 'ctx' | 'row' | 'run' | 'version' | 'fromStateKey'>): FormRoot {
  const a = p.ctx.actor;
  return {
    ...(p.row ? { row: { ...p.row.values, id: p.row.id } } : {}),
    run: { id: p.run.id, status: p.run.status, state: p.fromStateKey, context: (p.run.context ?? {}) as Record<string, unknown> },
    workflow: { id: p.version.workflow.id },
    actor: { id: a.userId, role: a.roles[0] ?? '', roles: a.roles, attributes: a.attributes },
  };
}

/** Records a step with its wall-clock duration. */
export async function timed<T>(p: Pick<PipelineContext, 'steps'>, stage: PipelineStepResult['stage'], fn: () => Promise<T>, done: (r: T) => Partial<PipelineStepResult> = () => ({})): Promise<T> {
  const t0 = Date.now();
  try {
    const r = await fn();
    p.steps.push({ stage, status: 'passed', ...done(r), durationMs: Date.now() - t0 });
    return r;
  } catch (err) {
    p.steps.push({ stage, status: 'failed', message: err instanceof Error ? err.message : String(err), durationMs: Date.now() - t0 });
    throw err;
  }
}

/** The pipeline's budget for stages 1-4b of one attempt (Rev 7 H5); the test module may lower it through `PipelineHooks.deadlineMs`. */
export const PIPELINE_DEADLINE_MS = 20_000;

/** Milliseconds left before the deadline (may be <= 0); `Infinity` for a context without one. */
export const remainingMs = (p: Pick<PipelineContext, 'deadlineAt'>): number => (p.deadlineAt === undefined ? Number.POSITIVE_INFINITY : p.deadlineAt - Date.now());

/** `504 pipeline_timeout` (PT504) `{stage, elapsedMs}`. */
export function pipelineTimeout(p: Pick<PipelineContext, 'startedAt'>, stage: PipelineStepResult['stage']): PlatformError {
  return new PlatformError('pipeline_timeout', 'The transition took too long to check', { stage, elapsedMs: p.startedAt === undefined ? null : Date.now() - p.startedAt });
}

/** Throws `pipeline_timeout` when no time is left; called before every stage, pre-call and transform. */
export function assertTime(p: Pick<PipelineContext, 'startedAt' | 'deadlineAt'>, stage: PipelineStepResult['stage']): void {
  if (remainingMs(p) <= 0) throw pipelineTimeout(p, stage);
}

/** Waits for `work`, but gives up with `pipeline_timeout` the moment the deadline passes (`work` itself keeps running unobserved). */
export async function withinDeadline<T>(p: Pick<PipelineContext, 'startedAt' | 'deadlineAt' | 'signal'>, stage: PipelineStepResult['stage'], work: () => Promise<T>): Promise<T> {
  assertTime(p, stage);
  const signal = p.signal;
  if (!signal) return work();
  if (signal.aborted) throw pipelineTimeout(p, stage);
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([work(), new Promise<never>((_, reject) => signal.addEventListener('abort', (onAbort = () => reject(pipelineTimeout(p, stage))), { once: true }))]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
