import { z } from 'zod';
import { JsonLogicSchema, TransitionAccessSchema } from './access.ts';
import { LinkRefSchema, RowValuesInputSchema } from './cells.ts';
import {
  CommitEffectSchema,
  MappingTargetSchema,
  NamedCheckSchema,
  PipelineStepResultSchema,
  PostActionSchema,
  PreCallSchema,
  ProblemSchema,
  StateTimerSchema,
} from './pipeline.ts';
import { COLUMN_KEY_RE } from './columns.ts';
import { ROLE_KEY_RE } from './permissions.ts';
import { TransformSchema } from './transform.ts';
import { ActorKindEnum, RunStatusEnum, RunSummaryDTOSchema, StateRefSchema } from './runs.ts';
import { TypeSchemaSchema } from './schema/model.ts';

export type { ActorKind, EmitOn, EmitterTarget, RunStatus, RunSummaryDTO } from './runs.ts';
export { ActorKindEnum, EmitOnEnum, EmitterTargetEnum, RunStatusEnum, RunSummaryDTOSchema } from './runs.ts';

export type StateKind = 'initial' | 'normal' | 'final' | 'error';
export const StateKindEnum = z.enum(['initial', 'normal', 'final', 'error']);

/** The colour a state of each kind starts with (grey, blue, green, red): the builder suggests it for a new state or a kind change, and the server gives it to the Start and Done of a new workflow. */
export const STATE_KIND_COLORS: Record<z.infer<typeof StateKindEnum>, string> = { initial: '#64748b', normal: '#2563eb', final: '#16a34a', error: '#dc2626' };
export type InvokerKind = 'manual' | 'webhook' | 'schedule' | 'event' | 'row_created' | 'row_updated' | 'inflow_event';
export const InvokerKindEnum = z.enum(['manual', 'webhook', 'schedule', 'event', 'row_created', 'row_updated', 'inflow_event']);
export type InvokerMode = 'start' | 'signal' | 'create_row_and_start';
export const InvokerModeEnum = z.enum(['start', 'signal', 'create_row_and_start']);
export type StartPolicy = 'manual' | 'on_create' | 'on_condition';
export const StartPolicyEnum = z.enum(['manual', 'on_create', 'on_condition']);
export type RestartPolicy = 'never' | 'when_final';
export const RestartPolicyEnum = z.enum(['never', 'when_final']);
/** `retired`: a published version taken out of service. Open runs finish on it; nothing new starts on it, and it is never a fallback or an adoption target. */
export const VersionStatusEnum = z.enum(['draft', 'published', 'archived', 'retired']);
export type VersionStatus = z.infer<typeof VersionStatusEnum>;

const RowRefInputSchema = z.strictObject({ tableId: z.string(), rowId: z.string() });
const MAX_COMMIT_EFFECTS = 10;

// Bindings (table ↔ workflow). startChecks: rev 5; startEffects: rev 5a (in-commit effects at run start, after start checks).
export const TableWorkflowDTOSchema = z.object({
  id: z.string(),
  tableId: z.string(),
  workflowId: z.string(),
  statusColumnId: z.string(),
  startPolicy: StartPolicyEnum,
  startCondition: JsonLogicSchema.nullable(),
  restartPolicy: RestartPolicyEnum,
  startChecks: z.array(NamedCheckSchema).optional(),
  startEffects: z.array(CommitEffectSchema).optional(),
});
export type TableWorkflowDTO = z.infer<typeof TableWorkflowDTOSchema>;

export const CreateBindingRequestSchema = z.strictObject({
  workflowKey: z.string().min(1),
  workflowName: z.string().trim().min(1),
  statusColumn: z.strictObject({ key: z.string().min(1), label: z.string().min(1) }),
  startPolicy: StartPolicyEnum,
  startCondition: JsonLogicSchema.nullable().optional(),
  restartPolicy: RestartPolicyEnum,
  startChecks: z.array(NamedCheckSchema).optional(),
  startEffects: z.array(CommitEffectSchema).max(MAX_COMMIT_EFFECTS).optional(),
});
export type CreateBindingRequest = z.infer<typeof CreateBindingRequestSchema>;

export const UpdateBindingRequestSchema = z.strictObject({
  startPolicy: StartPolicyEnum.optional(),
  startCondition: JsonLogicSchema.nullable().optional(),
  restartPolicy: RestartPolicyEnum.optional(),
  startChecks: z.array(NamedCheckSchema).optional(),
  startEffects: z.array(CommitEffectSchema).max(MAX_COMMIT_EFFECTS).optional(),
});
export type UpdateBindingRequest = z.infer<typeof UpdateBindingRequestSchema>;

// Runs.
export const RunHistoryEntryDTOSchema = z.object({
  id: z.string(),
  kind: z.enum(['start', 'transition', 'step', 'assignment', 'cancel', 'timer', 'signal', 'migrated', 'timers_restarted']),
  fromState: StateRefSchema.nullable(),
  toState: StateRefSchema.nullable(),
  transitionKey: z.string().nullable(),
  actorKind: ActorKindEnum,
  actorId: z.string().nullable(),
  note: z.string().nullable(),
  input: z.unknown(),
  changes: z.unknown(),
  steps: z.array(PipelineStepResultSchema).nullable(),
  createdAt: z.string(),
});
export type RunHistoryEntryDTO = z.infer<typeof RunHistoryEntryDTOSchema>;

export const EventDTOSchema = z.object({
  id: z.string(),
  source: z.enum(['emitter', 'row', 'inflow', 'timer', 'webhook']),
  type: z.string(),
  emitterId: z.string().nullable(),
  runId: z.string().nullable(),
  rootRunId: z.string().nullable(),
  depth: z.number(),
  tableId: z.string().nullable(),
  rowId: z.string().nullable(),
  payload: z.unknown(),
  createdAt: z.string(),
});
export type EventDTO = z.infer<typeof EventDTOSchema>;

/** attempts = failures (jobs.attempts); deadReason per Rev 7b F8 plus 'permanent' (Rev 7b FinishDead). */
export const JobDTOSchema = z.object({
  id: z.string(),
  kind: z.string(),
  status: z.enum(['pending', 'done', 'failed', 'dead']),
  deadReason: z.enum(['max_attempts', 'max_age', 'dead_job', 'reconcile_failed', 'permanent']).nullable(),
  phase: z.enum(['pending', 'in_flight', 'done', 'failed', 'reconcile']),
  attempts: z.number(),
  maxAttempts: z.number(),
  runAfter: z.string(),
  idempotencyKey: z.string(),
  eventId: z.string().nullable(),
  runId: z.string().nullable(),
  depth: z.number(),
  lastError: z.string().nullable(),
  result: z.unknown(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type JobDTO = z.infer<typeof JobDTOSchema>;

/**
 * SP2-03: a run's job as the run page shows it: the ledger job plus where it came from (the emitter's transition, or its state
 * and `emitOn`) and, for a `connector` job, a scrubbed outcome of its calls. Keys, counts and a status class only: never the
 * job payload, a call's inputs or output, or an upstream error text.
 */
export const RunJobConnectorCallSchema = z.object({
  operation: z.string(),
  outcome: z.enum(['ok', 'failed']),
  httpStatus: z.number().nullable(),
  /** `http_<status>` or `no_response` for a failed newest call; null when it succeeded. */
  errorClass: z.string().nullable(),
  /** Ledger rows of this job's calls, and how many of them failed. */
  calls: z.number(),
  failedCalls: z.number(),
  durationMs: z.number().nullable(),
  /** `integration_calls.id` of the newest call (the run-history `post_actions` steps carry the same ids). */
  callId: z.string(),
});
export const RunJobDTOSchema = JobDTOSchema.extend({
  transitionKey: z.string().nullable(),
  stateKey: z.string().nullable(),
  emitOn: z.string().nullable(),
  connectorCall: RunJobConnectorCallSchema.nullable(),
});
export type RunJobDTO = z.infer<typeof RunJobDTOSchema>;

export const RunDetailDTOSchema = z.object({
  ...RunSummaryDTOSchema.shape,
  context: z.record(z.string(), z.unknown()),
  history: z.array(RunHistoryEntryDTOSchema),
  lineage: z.object({ parentRunId: z.string().nullable(), rootRunId: z.string().nullable(), depth: z.number() }),
  events: z.array(EventDTOSchema),
  jobs: z.array(RunJobDTOSchema),
});
export type RunDetailDTO = z.infer<typeof RunDetailDTOSchema>;

export const AvailableTransitionDTOSchema = z.object({
  key: z.string(),
  name: z.string(),
  toState: z.string(),
  formVersionId: z.string().nullable(),
  /** The transition may be fired on many rows with one shared form (see `TransitionInput.bulkCapable`). */
  bulkCapable: z.boolean(),
  /** Offered, but does not on its own make the record a task (see `TransitionInput.optional`). */
  optional: z.boolean(),
  hasChecks: z.boolean(),
  hasPreCalls: z.boolean(),
});
export type AvailableTransitionDTO = z.infer<typeof AvailableTransitionDTOSchema>;

export const StartRunRequestSchema = z.strictObject({
  input: z.record(z.string(), z.unknown()),
  rowRef: RowRefInputSchema.optional(),
  createRow: RowValuesInputSchema.optional(),
});
export type StartRunRequest = z.infer<typeof StartRunRequestSchema>;

export const StartBoundRunRequestSchema = z.strictObject({ input: z.record(z.string(), z.unknown()) });
export type StartBoundRunRequest = z.infer<typeof StartBoundRunRequestSchema>;

export const TaskDTOSchema = z.object({
  run: RunSummaryDTOSchema,
  row: LinkRefSchema.nullable(),
  transitions: z.array(AvailableTransitionDTOSchema),
});
export type TaskDTO = z.infer<typeof TaskDTOSchema>;

/**
 * `GET /v1/workspaces/:ws/my-tasks/count`: how many tasks the caller has, in total and per table, counted by the very scan and accept path
 * behind `my-tasks`. Counts only (no titles, no values). `capped` is true when the count stopped at its task cap or candidate budget: then
 * `total` is a floor ("1,000 or more") and so is each table's count. Runs with no table are in `total` only.
 */
export const TaskCountDTOSchema = z.object({
  total: z.number().int().nonnegative(),
  byTable: z.record(z.string(), z.number().int().nonnegative()),
  capped: z.boolean(),
});
export type TaskCountDTO = z.infer<typeof TaskCountDTOSchema>;

/**
 * A Recent runs item: the run summary plus the title of the record it is bound to, the same text My tasks gives as
 * `row.title`. `null` for a standalone run, a record the caller cannot view, or a hidden title column.
 */
export const RecentRunDTOSchema = RunSummaryDTOSchema.extend({ recordTitle: z.string().nullable() });
export type RecentRunDTO = z.infer<typeof RecentRunDTOSchema>;

/** Start and cancel responses. */
export const RunDTOSchema = z.object({ ...RunSummaryDTOSchema.shape, context: z.record(z.string(), z.unknown()) });
export type RunDTO = z.infer<typeof RunDTOSchema>;

export const CancelRunRequestSchema = z.strictObject({ reason: z.string().optional() });
export type CancelRunRequest = z.infer<typeof CancelRunRequestSchema>;

// Workflows and versions.
export const CreateWorkflowRequestSchema = z.strictObject({
  key: z.string().min(1),
  name: z.string().trim().min(1),
  description: z.string().optional(),
});
export type CreateWorkflowRequest = z.infer<typeof CreateWorkflowRequestSchema>;

export const UpdateWorkflowRequestSchema = z.strictObject({
  name: z.string().trim().min(1).optional(),
  description: z.string().nullable().optional(),
  correlationPath: z.string().nullable().optional(),
});
export type UpdateWorkflowRequest = z.infer<typeof UpdateWorkflowRequestSchema>;

export const WorkflowSummaryDTOSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  publishedVersionId: z.string().nullable(),
  draftVersionId: z.string().nullable(),
  tableId: z.string().nullable(),
  statusColumnId: z.string().nullable(),
  /** The status column's label, so lists need not fetch each bound table; null when unbound or the column is gone. */
  statusColumnLabel: z.string().nullable(),
  archivedAt: z.string().nullable(),
});
export type WorkflowSummaryDTO = z.infer<typeof WorkflowSummaryDTOSchema>;

/** startChecks: rev 5, standalone only; startEffects: rev 5a, standalone only. */
export const WorkflowVersionDTOSchema = z.object({
  id: z.string(),
  workflowId: z.string(),
  version: z.number(),
  status: VersionStatusEnum,
  inputSchema: TypeSchemaSchema.nullable(),
  runVariablesSchema: TypeSchemaSchema.nullable(),
  startFormId: z.string().nullable(),
  startFormVersionId: z.string().nullable(),
  publishedAt: z.string().nullable(),
  publishedBy: z.string().nullable(),
  startChecks: z.array(NamedCheckSchema).optional(),
  startEffects: z.array(CommitEffectSchema).optional(),
});
export type WorkflowVersionDTO = z.infer<typeof WorkflowVersionDTOSchema>;

/** `POST /v1/workflow-versions/:id/unpublish` (LIM-UNPUBLISH §7.1): `fallback` `auto` activates the previous published version when the publish gates allow it, `none` leaves nothing published. `reason` is audit-only. */
export const UnpublishWorkflowVersionRequestSchema = z.strictObject({
  fallback: z.enum(['auto', 'none']).default('auto'),
  reason: z.string().trim().min(1).max(500).optional(),
});
export type UnpublishWorkflowVersionRequest = z.infer<typeof UnpublishWorkflowVersionRequestSchema>;

/** The gates an `auto` fallback can fail (codes only): the publish gates plus `open_run_states`. */
export const UnpublishGateEnum = z.enum(['validation', 'hub_scope', 'hub_scope_bypass', 'ledger_post', 'read_as', 'open_run_states']);
export type UnpublishGate = z.infer<typeof UnpublishGateEnum>;

/** `published`: the version the workflow points at now (null: none). `fallback.skipped`: set when `auto` landed on none because a gate failed. `statusSync`: `queued` when the bound status column is synced after the commit. */
export const UnpublishWorkflowVersionResultSchema = z.strictObject({
  changed: z.boolean(),
  version: WorkflowVersionDTOSchema,
  published: z.strictObject({ id: z.string(), version: z.number() }).nullable(),
  fallback: z.strictObject({
    requested: z.enum(['auto', 'none']),
    versionId: z.string().nullable(),
    version: z.number().nullable(),
    skipped: z.strictObject({ gates: z.array(UnpublishGateEnum) }).nullable(),
  }),
  openRuns: z.number().int().min(0),
  statusSync: z.enum(['queued', 'none']),
});
export type UnpublishWorkflowVersionResult = z.infer<typeof UnpublishWorkflowVersionResultSchema>;

/** `GET /v1/workflow-versions/:id/unpublish-preview` (§7.2): what `auto` would do (`changed` is false), plus the bound table and the counts of enabled invokers by kind. Counts only, no values. */
export const UnpublishPreviewSchema = UnpublishWorkflowVersionResultSchema.extend({
  boundTable: z.strictObject({ tableId: z.string(), startPolicy: z.string(), autoStarts: z.boolean() }).nullable(),
  enabledInvokers: z.record(z.string(), z.number().int().min(0)),
});
export type UnpublishPreview = z.infer<typeof UnpublishPreviewSchema>;

export const WorkflowDTOSchema = z.object({
  ...WorkflowSummaryDTOSchema.shape,
  correlationPath: z.string().nullable(),
  versions: z.array(WorkflowVersionDTOSchema),
});
export type WorkflowDTO = z.infer<typeof WorkflowDTOSchema>;

/** Rev 5; draft only (workflow_locked otherwise). */
export const UpdateWorkflowVersionRequestSchema = z.strictObject({
  startChecks: z.array(NamedCheckSchema).optional(),
  startEffects: z.array(CommitEffectSchema).max(MAX_COMMIT_EFFECTS).optional(),
  /** The declared run variables (SP3-00 R1e); `null` clears them. Draft only. */
  runVariablesSchema: TypeSchemaSchema.nullable().optional(),
});
export type UpdateWorkflowVersionRequest = z.infer<typeof UpdateWorkflowVersionRequestSchema>;

/** (SP3-00 R2) Rename a state or transition key in a draft; `dryRun` reports what would be rewritten and writes nothing. */
export const RenameKeyRequestSchema = z.strictObject({ key: z.string().min(1), dryRun: z.boolean().optional() });
export type RenameKeyRequest = z.infer<typeof RenameKeyRequestSchema>;
/** `rewritten`: references changed with the key; `kept`: references left on the old key because another version of the workflow still uses it. */
export const RenameKeyResultSchema = z.object({
  id: z.string(),
  key: z.string(),
  previousKey: z.string(),
  dryRun: z.boolean(),
  rewritten: z.record(z.string(), z.number()),
  kept: z.record(z.string(), z.number()),
});
export type RenameKeyResult = z.infer<typeof RenameKeyResultSchema>;

// Graph: states, transitions, emitters, timers.
const PositionSchema = z.object({ x: z.number(), y: z.number() });

/**
 * A state's assignee rule (SP3-00 R9): who a run's row is assigned to on entering the state. R9-0 stores and validates the shape;
 * the engine reads it from R9-1. `role` / `round_robin` name a role (`roleKey`), `column` names a user column of the bound table
 * (`columnKey`); `onEmpty` is what happens when the rule yields nobody. `round_robin` is refused at publish until R9-2.
 */
export const AssigneeRuleKindEnum = z.enum(['role', 'column', 'round_robin']);
export type AssigneeRuleKind = z.infer<typeof AssigneeRuleKindEnum>;
export const AssigneeOnEmptySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('unassigned') }),
  z.strictObject({ kind: z.literal('role'), roleKey: z.string().regex(ROLE_KEY_RE) }),
]);
export type AssigneeOnEmpty = z.infer<typeof AssigneeOnEmptySchema>;
export const AssigneeRuleSchema = z
  .strictObject({
    kind: AssigneeRuleKindEnum,
    roleKey: z.string().regex(ROLE_KEY_RE).optional(),
    columnKey: z.string().regex(COLUMN_KEY_RE).optional(),
    onEmpty: AssigneeOnEmptySchema,
  })
  .superRefine((r, ctx) => {
    const need = r.kind === 'column' ? 'columnKey' : 'roleKey';
    const other = r.kind === 'column' ? 'roleKey' : 'columnKey';
    if (r[need] === undefined) ctx.addIssue({ code: 'custom', path: [need], message: `A ${r.kind} rule needs ${need}` });
    if (r[other] !== undefined) ctx.addIssue({ code: 'custom', path: [other], message: `A ${r.kind} rule has no ${other}` });
  });
export type AssigneeRule = z.infer<typeof AssigneeRuleSchema>;

export const StateInputSchema = z.strictObject({
  key: z.string().min(1),
  name: z.string().min(1),
  kind: StateKindEnum,
  position: PositionSchema.optional(),
  waitsForSignal: z.boolean().optional(),
  color: z.string().optional(),
  assigneeRule: AssigneeRuleSchema.nullable().optional(),
});
export type StateInput = z.infer<typeof StateInputSchema>;

export const StateDTOSchema = z.object({
  key: z.string(),
  name: z.string(),
  kind: StateKindEnum,
  position: PositionSchema,
  waitsForSignal: z.boolean(),
  color: z.string(),
  assigneeRule: AssigneeRuleSchema.nullable(),
  id: z.string(),
  versionId: z.string(),
  signalUrl: z.string().nullable(),
});
export type StateDTO = z.infer<typeof StateDTOSchema>;

const OnPrecheckFailureSchema = z.object({ notify: z.array(z.string()).optional(), fireTransition: z.string().optional() });
const ReadAsEnum = z.enum(['actor', 'workflow']);

export const TransitionInputSchema = z.strictObject({
  key: z.string().min(1),
  name: z.string().min(1),
  fromStateKey: z.string().min(1),
  toStateKey: z.string().min(1),
  formId: z.string().nullable().optional(),
  inputSchema: TypeSchemaSchema.nullable().optional(),
  isAutomatic: z.boolean().optional(),
  priority: z.number().int().optional(),
  checks: z.array(NamedCheckSchema).optional(),
  preCalls: z.array(PreCallSchema).optional(),
  transforms: z.array(TransformSchema).optional(),
  mappings: z.record(z.string(), MappingTargetSchema).optional(),
  onPrecheckFailure: OnPrecheckFailureSchema.nullable().optional(),
  readAs: ReadAsEnum.optional(),
  commitEffects: z.array(CommitEffectSchema).max(MAX_COMMIT_EFFECTS).optional(), // rev 5
  systemOnly: z.boolean().optional(), // rev 5; default false
  /** Offered in the bulk bar with its form shown once. Refused while the form has a per-row field (`perRowFields`). Default false. */
  bulkCapable: z.boolean().optional(),
  /** Offered everywhere, but a run counts as a task (my tasks, the counts, "Waiting on me") only when at least one of its available transitions is not optional. Default false. */
  optional: z.boolean().optional(),
});
export type TransitionInput = z.infer<typeof TransitionInputSchema>;

/** Required<TransitionInput> & TransitionAccess & {id; versionId; formVersionId}; access fields are written through PUT /v1/transitions/:id/access (K). */
export const TransitionDTOSchema = z.object({
  key: z.string(),
  name: z.string(),
  fromStateKey: z.string(),
  toStateKey: z.string(),
  formId: z.string().nullable(),
  inputSchema: TypeSchemaSchema.nullable(),
  isAutomatic: z.boolean(),
  priority: z.number(),
  checks: z.array(NamedCheckSchema),
  preCalls: z.array(PreCallSchema),
  transforms: z.array(TransformSchema),
  mappings: z.record(z.string(), MappingTargetSchema),
  onPrecheckFailure: OnPrecheckFailureSchema.nullable(),
  readAs: ReadAsEnum,
  commitEffects: z.array(CommitEffectSchema),
  systemOnly: z.boolean(),
  bulkCapable: z.boolean(),
  optional: z.boolean(),
  ...TransitionAccessSchema.shape,
  id: z.string(),
  versionId: z.string(),
  formVersionId: z.string().nullable(),
});
export type TransitionDTO = z.infer<typeof TransitionDTOSchema>;

const postActionShape = PostActionSchema.omit({ id: true }).shape;
const emitterPlacementShape = {
  stateKey: z.string().optional(),
  transitionKey: z.string().optional(),
  position: z.number().optional(),
};

/** Omit<PostAction, 'id'> & {stateKey?; transitionKey?; position?}. */
export const EmitterInputSchema = z.strictObject({ ...postActionShape, ...emitterPlacementShape });
export type EmitterInput = z.infer<typeof EmitterInputSchema>;

export const EmitterDTOSchema = z.object({ ...postActionShape, ...emitterPlacementShape, id: z.string(), versionId: z.string() });
export type EmitterDTO = z.infer<typeof EmitterDTOSchema>;

// `channel` is optional on input (a write that omits it keeps the stored value; a new timer gets the column default, in_app)
const stateTimerShape = { ...StateTimerSchema.omit({ id: true, versionId: true, stateId: true }).shape, channel: StateTimerSchema.shape.channel.optional() };

/** Omit<StateTimer, 'id'|'versionId'|'stateId'> & {stateKey}. */
export const StateTimerInputSchema = z.strictObject({ ...stateTimerShape, stateKey: z.string().min(1) });
export type StateTimerInput = z.infer<typeof StateTimerInputSchema>;

/** ok = no error-level problem. */
export const ValidationReportSchema = z.object({ ok: z.boolean(), problems: z.array(ProblemSchema) });
export type ValidationReport = z.infer<typeof ValidationReportSchema>;

export const WorkflowGraphDTOSchema = z.object({
  workflow: WorkflowSummaryDTOSchema,
  version: WorkflowVersionDTOSchema,
  states: z.array(StateDTOSchema),
  transitions: z.array(TransitionDTOSchema),
  emitters: z.array(EmitterDTOSchema),
  timers: z.array(StateTimerSchema),
  binding: TableWorkflowDTOSchema.nullable(),
});
export type WorkflowGraphDTO = z.infer<typeof WorkflowGraphDTOSchema>;

// Invokers and event types.
const invokerInputShape = {
  kind: InvokerKindEnum,
  mode: InvokerModeEnum,
  config: z.record(z.string(), z.unknown()),
  inputMapping: z.record(z.string(), z.unknown()).optional(),
  signalTransitionKey: z.string().nullable().optional(),
  tableId: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
};
export const InvokerInputSchema = z.strictObject(invokerInputShape);
export type InvokerInput = z.infer<typeof InvokerInputSchema>;

export const InvokerDTOSchema = z.object({
  ...invokerInputShape,
  id: z.string(),
  workflowId: z.string(),
  hasSecret: z.boolean(),
  webhookUrl: z.string().nullable(),
  createdAt: z.string(),
});
export type InvokerDTO = z.infer<typeof InvokerDTOSchema>;

const eventTypeInputShape = { key: z.string().min(1), name: z.string().min(1), payloadSchema: TypeSchemaSchema.nullable() };
export const EventTypeInputSchema = z.strictObject(eventTypeInputShape);
export type EventTypeInput = z.infer<typeof EventTypeInputSchema>;
export const EventTypeDTOSchema = z.object({ ...eventTypeInputShape, id: z.string() });
export type EventTypeDTO = z.infer<typeof EventTypeDTOSchema>;

// Query DTOs (parsed from the query string; numeric fields coerce; page limit ≤ 200).
const limit = z.coerce.number().int().min(1).max(200).optional();

export const RunsQuerySchema = z.strictObject({
  workflow: z.string().optional(),
  table: z.string().optional(),
  status: RunStatusEnum.optional(),
  before: z.string().optional(),
  limit,
});
export type RunsQuery = z.infer<typeof RunsQuerySchema>;

/**
 * The SLA view (SP3-00 R9-4): running runs with a pending timer, soonest due first. `breached` = the timer is due and has not fired;
 * `at_risk` = less than 20% of the wait (from arming the timer to its due time) is left; `ok` otherwise. One row per run, for its soonest timer.
 */
export const SlaStatusEnum = z.enum(['ok', 'at_risk', 'breached']);
export type SlaStatus = z.infer<typeof SlaStatusEnum>;
export const SlaQuerySchema = z.strictObject({
  workflow: z.string().optional(),
  state: z.string().optional(),
  status: SlaStatusEnum.optional(),
  before: z.string().optional(),
  limit,
});
export type SlaQuery = z.infer<typeof SlaQuerySchema>;
export const SlaRunDTOSchema = z.object({
  runId: z.string(),
  runNo: z.number(),
  workflowId: z.string(),
  workflowName: z.string(),
  state: StateRefSchema,
  tableId: z.string().nullable(),
  rowId: z.string().nullable(),
  timerKey: z.string(),
  action: z.enum(['fire_transition', 'notify', 'escalate']),
  dueAt: z.string(),
  /** Whole minutes until the timer is due; negative once it is late. */
  remainingMinutes: z.number(),
  status: SlaStatusEnum,
});
export type SlaRunDTO = z.infer<typeof SlaRunDTOSchema>;
/** `runs/sla` item: the run plus its record's title (null for a standalone run, or a row the caller may not view; `targetTitles` rule, as Recent runs). */
export const SlaDueRunDTOSchema = SlaRunDTOSchema.extend({ recordTitle: z.string().nullable() });
export type SlaDueRunDTO = z.infer<typeof SlaDueRunDTOSchema>;

/** ids. */
export const MyTasksQuerySchema = z.strictObject({
  module: z.string().optional(),
  table: z.string().optional(),
  workflow: z.string().optional(),
  before: z.string().optional(),
  limit,
});
export type MyTasksQuery = z.infer<typeof MyTasksQuerySchema>;

export const RecentRunsQuerySchema = z.strictObject({
  status: RunStatusEnum.optional(),
  workflow: z.string().optional(),
  table: z.string().optional(),
  before: z.string().optional(),
  limit,
});
export type RecentRunsQuery = z.infer<typeof RecentRunsQuerySchema>;

/** Shared by events, jobs, connector calls, inflow runs, notifications; fields an endpoint doesn't filter on are ignored. */
export const LedgerQuerySchema = z.strictObject({
  before: z.string().optional(),
  limit,
  status: z.string().optional(),
  kind: z.string().optional(),
  run: z.string().optional(),
});
export type LedgerQuery = z.infer<typeof LedgerQuerySchema>;

/**
 * The time zone every user-facing schedule (sync schedules, schedule invokers) is evaluated in, and the builder's "IST" label
 * (supabase-reduction spec §7.1). IST is UTC+05:30 all year with no DST, so no local time is skipped or repeated.
 */
export const USER_SCHEDULE_TZ = 'Asia/Kolkata';
