import { z } from 'zod';
import { PipelineStageEnum } from './pipeline.ts';

/** SP2-02: the most samples one workflow keeps, and the name length (the table checks the name and the 256 KB size too). */
export const WORKFLOW_SAMPLES_MAX = 50;
export const WORKFLOW_SAMPLE_NAME_MAX = 80;

const StageStatusEnum = z.enum(['passed', 'failed', 'warned', 'skipped', 'queued']);

/**
 * What a sample expects of a dry run of its transition: whether it would commit and, per stage, the status the stage ends in.
 * Both optional: only what is stated is compared.
 */
export const WorkflowSampleExpectedSchema = z.strictObject({
  committed: z.boolean().optional(),
  stages: z.partialRecord(PipelineStageEnum, StageStatusEnum).optional(),
});
export type WorkflowSampleExpected = z.infer<typeof WorkflowSampleExpectedSchema>;

/**
 * The actor a sample runs as: roles and attributes, plus an optional `id`: a free label the rules read as `actor.id` (so
 * `row.created_by == actor.id` can be tried). It is data only: it is not a user, and it never reaches an access lookup.
 */
export const WorkflowSampleActorSchema = z.strictObject({
  id: z.string().min(1).max(100).optional(),
  roles: z.array(z.string().min(1).max(100)).max(50).default([]),
  attributes: z.record(z.string(), z.unknown()).default({}),
});
export type WorkflowSampleActor = z.infer<typeof WorkflowSampleActorSchema>;

const NameSchema = z.string().trim().min(1).max(WORKFLOW_SAMPLE_NAME_MAX);

/** A saved test sample of a workflow transition. `rowSnapshot` and `recordedCalls` are written by the server only (never accepted from a client). */
export const WorkflowSampleSchema = z.object({
  id: z.string(),
  workflowId: z.string(),
  name: z.string(),
  transitionKey: z.string(),
  rowSnapshot: z.record(z.string(), z.unknown()).nullable(),
  input: z.record(z.string(), z.unknown()),
  actor: WorkflowSampleActorSchema,
  /** Keys of the columns the saver could not see: their values are not in the snapshot. */
  hiddenColumns: z.array(z.string()),
  /** Keys of the columns whose snapshot value is masked. */
  maskedColumns: z.array(z.string()),
  /** Dotted paths of `input` values stored as `•••` because their key looks like a secret. */
  maskedInputKeys: z.array(z.string()),
  recordedCalls: z.record(z.string(), z.unknown()),
  /** Keys of the transition's pre-calls the save did not record (they run as `skipped:<key>`): no data, so every reader sees them. */
  unrecordedCalls: z.array(z.string()),
  /** True when the sample holds data read from a run's row and the reader is neither its creator nor a `manage_access` holder: `rowSnapshot` is null and the saver's attributes are withheld. */
  snapshotRestricted: z.boolean(),
  expected: WorkflowSampleExpectedSchema,
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkflowSample = z.infer<typeof WorkflowSampleSchema>;

export const WorkflowSampleCreateSchema = z.strictObject({
  name: NameSchema,
  transitionKey: z.string().trim().min(1).max(100),
  input: z.record(z.string(), z.unknown()).default({}),
  actor: WorkflowSampleActorSchema.default({ roles: [], attributes: {} }),
  expected: WorkflowSampleExpectedSchema.default({}),
});
export type WorkflowSampleCreate = z.infer<typeof WorkflowSampleCreateSchema>;

/** Rename or restate a sample; its transition and row snapshot stay (save a new sample for those). */
export const WorkflowSampleUpdateSchema = z.strictObject({
  name: NameSchema.optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  actor: WorkflowSampleActorSchema.optional(),
  expected: WorkflowSampleExpectedSchema.optional(),
});
export type WorkflowSampleUpdate = z.infer<typeof WorkflowSampleUpdateSchema>;

export const WorkflowSampleListSchema = z.array(WorkflowSampleSchema);

/** Save the inputs of a dry run as a sample: the server reads the run's row and the saver's roles itself (the client sends neither). */
export const WorkflowSampleFromDryRunSchema = z.strictObject({
  name: NameSchema,
  runId: z.string().uuid(),
  transitionKey: z.string().trim().min(1).max(100),
  input: z.record(z.string(), z.unknown()).default({}),
  expected: WorkflowSampleExpectedSchema.default({}),
  /** Record the answers of the transition's pre-calls the dry run made (default yes); a pre-call that read a column the saver cannot see in full is never recorded. */
  recordCalls: z.boolean().default(true),
});
export type WorkflowSampleFromDryRun = z.infer<typeof WorkflowSampleFromDryRunSchema>;

/** `POST /v1/workflows/:id/samples/run`: run these samples (default: all of the workflow's) against the newest version. */
export const WorkflowSampleRunRequestSchema = z.strictObject({
  sampleIds: z.array(z.string().uuid()).max(WORKFLOW_SAMPLES_MAX).optional(),
});
export type WorkflowSampleRunRequest = z.infer<typeof WorkflowSampleRunRequestSchema>;

/**
 * One stage of a sample run: statuses and keys only, never a value or a message (a sample's snapshot may hold what the reader
 * cannot see). `keys` are the failing or warning check keys, the pre-call and transform keys of the stage.
 */
export const WorkflowSampleRunStageSchema = z.object({
  stage: PipelineStageEnum,
  expected: StageStatusEnum.nullable(),
  actual: StageStatusEnum,
  keys: z.array(z.string()),
  ok: z.boolean(),
});

export const WorkflowSampleRunResultSchema = z.object({
  sampleId: z.string(),
  name: z.string(),
  transitionKey: z.string(),
  /** `stale`: the transition no longer exists; `restricted`: the sample holds a snapshot the reader may not read, so it is not run for them. */
  outcome: z.enum(['pass', 'fail', 'stale', 'restricted', 'skipped']),
  /** Whether the transition would commit (every stage passed or warned); null when not run. */
  committed: z.boolean().nullable(),
  stages: z.array(WorkflowSampleRunStageSchema),
});
export type WorkflowSampleRunResult = z.infer<typeof WorkflowSampleRunResultSchema>;

export const WorkflowSampleRunListSchema = z.array(WorkflowSampleRunResultSchema);
