import { z } from 'zod';
import { JsonLogicSchema, StateColumnLockSchema } from './access.ts';
import { RowDTOSchema } from './cells.ts';
import { LIMITS } from './query/filters.ts';
import { BindingSchema } from './functions.ts';
import type { RuleTrace } from './rules.ts';
import { EmitOnEnum, EmitterTargetEnum, RunSummaryDTOSchema } from './runs.ts';

export type PipelineStage = 'access' | 'input' | 'checks' | 'pre_calls' | 'transforms' | 'commit' | 'post_actions' | 'timers';
export const PipelineStageEnum = z.enum(['access', 'input', 'checks', 'pre_calls', 'transforms', 'commit', 'post_actions', 'timers']);

export const FunctionRefSchema = z.object({
  functionId: z.string(),
  versionId: z.string().nullable(), // pinned at publish
  bindings: z.array(BindingSchema),
});
export type FunctionRef = z.infer<typeof FunctionRefSchema>;

export type MappingTarget = { column: string } | { run: string /* context path */ };
export const MappingTargetSchema: z.ZodType<MappingTarget> = z.union([
  z.strictObject({ column: z.string().min(1) }),
  z.strictObject({ run: z.string().min(1) }),
]);

const SeverityEnum = z.enum(['block', 'warn']);

/** Exactly one of rule/function. */
export const NamedCheckSchema = z
  .object({
    key: z.string().min(1),
    label: z.string(),
    rule: JsonLogicSchema.optional(),
    function: FunctionRefSchema.optional(),
    message: z.string(),
    severity: SeverityEnum,
  })
  .refine((c) => (c.rule === undefined) !== (c.function === undefined), { message: 'Exactly one of rule or function' });
export type NamedCheck = z.infer<typeof NamedCheckSchema>;

export const PreCallSchema = z.object({
  key: z.string().min(1),
  operation: z.string().min(1), // "connector.operation"
  inputs: z.record(z.string(), z.unknown()), // templates
  map: z.record(z.string(), z.string()), // $.path
  pass: JsonLogicSchema,
  message: z.string(),
  timeoutMs: z.number().int().positive().max(10_000),
  maxAgeMinutes: z.number().nonnegative().default(10),
});
export type PreCall = z.infer<typeof PreCallSchema>;

// `TransformSchema` (a function transform or a rule transform) lives in transform.ts: it needs the rule input schemas of rules.ts, which imports this file.

// Rev 5: in-commit effects (spec §2.8.1 stage 5).
export type RowTarget =
  | { linkColumn: string /* link column key of this transition's row */ }
  | { effect: string /* key of an earlier create_row effect of the same transition */ }
  | { lookup: { column: string /* unique column key of `table` */; value: unknown /* template */ } }
  | { id: unknown /* template: the id of the row, in the effect's table */ };
export const RowTargetSchema: z.ZodType<RowTarget> = z.union([
  z.strictObject({ linkColumn: z.string().min(1) }),
  z.strictObject({ effect: z.string().min(1) }),
  z.strictObject({ lookup: z.strictObject({ column: z.string().min(1), value: z.unknown() }) }),
  z.strictObject({ id: z.string().min(1) }),
]);

/** A `ledger_post` line value: a template string, or `{expr: JsonLogic}` (evaluated with rules, like an effect value). */
const LedgerValueSchema = z.union([z.string(), z.strictObject({ expr: JsonLogicSchema })]);
/** Max lines of one `ledger_post` effect (the poster itself takes more; an effect is a small, fixed entry). */
export const LEDGER_POST_MAX_LINES = 20;
/**
 * The `ledger` config of a `ledger_post` effect (CE-L1 slice 5): one balanced ledger entry per move, posted in the commit
 * transaction. `account`/`amount`/`effectiveAt` are templates over the effect root or `{expr}`; `bucket` is a literal bucket key;
 * `amount` renders to a signed integer minor-units string. `key` is the author part of the idempotency key (template, 1..200; default the effect key); the
 * engine always prefixes it `wf:{run_id}:{move_id}:`, so it is unique per move. `ensureAccounts` creates a missing non-system account.
 */
const LedgerPostingConfigSchema = z.strictObject({
  lines: z
    .array(
      z.strictObject({
        account: LedgerValueSchema,
        bucket: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
        amount: LedgerValueSchema,
        currency: z.string().regex(/^[A-Z]{3}$/).optional(),
      }),
    )
    .min(2) // the poster needs two lines at least
    .max(LEDGER_POST_MAX_LINES),
  key: z.string().min(1).max(200).optional(),
  reason: z.string().max(500).optional(),
  effectiveAt: LedgerValueSchema.optional(),
  ensureAccounts: z.boolean().optional(),
  /** The entry kind (PAY-GAP-5); default `posting`. A `down_payment` is keyed `dp:wf:...` and may touch only the `down_payment` bucket. `refund` is not authorable. */
  kind: z.enum(['posting', 'transfer', 'down_payment']).optional(),
});
export type LedgerPostingConfig = z.infer<typeof LedgerPostingConfigSchema>;
/**
 * `kind: 'reversal'`: undoes the newest post the SAME run made under the key part `reverses` (a template, like `key`). The ledger negates the
 * original itself, so there are no lines. The move is refused when the run has no such post or its newest one is already reversed.
 */
const LedgerReversalConfigSchema = z.strictObject({
  kind: z.literal('reversal'),
  reverses: z.string().min(1).max(200),
  reason: z.string().min(1).max(500),
  key: z.string().min(1).max(200).optional(),
});
export const LedgerPostConfigSchema = z.discriminatedUnion('kind', [LedgerPostingConfigSchema, LedgerReversalConfigSchema]);
export type LedgerPostConfig = z.infer<typeof LedgerPostConfigSchema>;

/**
 * values: column key → template over row/input/run/calls/transforms/effects (Rev 5a: `effects.<key>.id`,
 * `effects.<key>.values.<col>`), or `{expr: JsonLogic}` (Track R Task 56: evaluated with rules, its value of any type; an error rolls the transition back); condition (Rev 5a): skip the effect when false, evaluated in-transaction after locks.
 */
/**
 * At most this many items in one `for_each` (and its default). Its own number, below the bulk limit: one `for_each` step has to commit
 * inside the 20 s pipeline deadline, and measured on the box a created row with an on_create workflow takes about 110 ms (a fired
 * transition with one check about 70 ms), so 100 items take about 11 s and 7 s.
 */
export const FOR_EACH_MAX = 100;
/** The names of the effect root: a `for_each` `as` may not shadow one of them. */
export const FOR_EACH_ROOT_NAMES: readonly string[] = ['row', 'run', 'input', 'now', 'actor', 'calls', 'transition', 'from', 'to', 'effects', 'transforms'];
/** The kinds a `for_each` may run per item. */
export const FOR_EACH_INNER_KINDS = ['create_row', 'fire_transition'] as const;

/**
 * One in-commit effect. `for_each` (one transition writes many rows from a list a function returned) carries `table: ''` like `ledger_post`,
 * has `over` (a path in the transforms root), `as` (the item's name, default `item`), `max`, `onItemFailure` and exactly one inner `effect`
 * (`create_row` or `fire_transition`); it has no `target` or `values` of its own. `input` is for `fire_transition`: the fired transition's input.
 */
export type CommitEffect = {
  key: string;
  kind: 'create_row' | 'update_row' | 'fire_transition' | 'ledger_post' | 'for_each';
  table: string;
  target?: RowTarget;
  values?: Record<string, unknown>;
  transitionKey?: string;
  input?: Record<string, unknown>;
  ledger?: LedgerPostConfig;
  over?: string;
  as?: string;
  max?: number;
  onItemFailure?: 'abort' | 'skip';
  effect?: CommitEffect;
  condition?: z.infer<typeof JsonLogicSchema>;
};
/** The fields of a commit effect (the config format reuses them, with its own `table` default and inner `effect`). */
export const commitEffectShape = {
  key: z.string().min(1),
  kind: z.enum(['create_row', 'update_row', 'fire_transition', 'ledger_post', 'for_each']),
  table: z.string(), // table id
  target: RowTargetSchema.optional(), // update_row, fire_transition
  values: z.record(z.string(), z.unknown()).optional(),
  transitionKey: z.string().optional(), // fire_transition: a systemOnly transition of the target row's bound workflow
  input: z.record(z.string(), z.unknown()).optional(), // fire_transition: the fired transition's input (templates or {expr})
  ledger: LedgerPostConfigSchema.optional(), // ledger_post (table is '')
  over: z.string().min(1).optional(), // for_each: `transforms.<key>.<path>`
  as: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(), // for_each: the item's name (an identifier; not a root name, checked at save)
  max: z.number().int().min(1).max(FOR_EACH_MAX).optional(), // for_each
  onItemFailure: z.enum(['abort', 'skip']).optional(), // for_each
  effect: z.lazy(() => CommitEffectSchema).optional(), // for_each: the one inner effect
  condition: JsonLogicSchema.optional(),
};
/** The cross-field rules of a commit effect: the `for_each` fields belong to `for_each`, which has its own shape. */
export function checkCommitEffect(e: CommitEffect, ctx: z.RefinementCtx): void {
  const bad = (path: string, message: string): void => ctx.addIssue({ code: 'custom', path: [path], message });
  if (e.kind !== 'for_each') {
    for (const f of ['over', 'as', 'max', 'onItemFailure', 'effect'] as const) if (e[f] !== undefined) bad(f, `${f} is only for a for_each effect`);
    return;
  }
  if (e.over === undefined) bad('over', 'a for_each needs over');
  if (e.effect === undefined) bad('effect', 'a for_each needs an inner effect');
  else if (!(FOR_EACH_INNER_KINDS as readonly string[]).includes(e.effect.kind)) bad('effect', `the inner effect of a for_each is create_row or fire_transition, not ${e.effect.kind}`);
  if (e.target !== undefined) bad('target', 'a for_each has no target of its own');
  if (e.values !== undefined) bad('values', 'a for_each has no values of its own');
  if (e.table !== '') bad('table', "a for_each has no table of its own (table is '')");
}
export const CommitEffectSchema: z.ZodType<CommitEffect> = z.object(commitEffectShape).superRefine(checkCommitEffect);

/**
 * retry null = default policy: max 10, full jitter random(0, min(3600, 5 × 2^attempt)) s; 'exponential' = full
 * jitter with baseSeconds in place of 5; 'fixed' = baseSeconds; Retry-After honoured (Rev 7 H7).
 */
export const PostActionSchema = z.object({
  id: z.string(),
  emitOn: EmitOnEnum,
  target: EmitterTargetEnum,
  config: z.record(z.string(), z.unknown()),
  condition: JsonLogicSchema.nullable(),
  payloadMapping: z.record(z.string(), z.unknown()),
  retry: z
    .object({ max: z.number().int().nonnegative(), backoff: z.enum(['exponential', 'fixed']), baseSeconds: z.number().nonnegative() })
    .nullable(),
  onFailure: z.object({ notify: z.array(z.string()).optional(), fireTransition: z.string().optional() }).nullable(),
  writeBack: z.record(z.string(), MappingTargetSchema).nullable(),
  transform: FunctionRefSchema.nullable(),
  enabled: z.boolean(),
});
export type PostAction = z.infer<typeof PostActionSchema>;

/** QueueMessage.payload of wb_jobs kind 'connector' (D produces, D's handler consumes). */
export const ConnectorJobPayloadSchema = z.object({
  actionId: z.string(),
  operation: z.string(), // "connector.operation"
  runId: z.string(),
  rowRef: z.object({ tableId: z.string(), rowId: z.string() }).nullable(),
  inputsSnapshot: z.record(z.string(), z.unknown()), // (Rev 7b F7) inputs rendered at transition commit
});
export type ConnectorJobPayload = z.infer<typeof ConnectorJobPayloadSchema>;

export const StateTimerSchema = z.object({
  id: z.string(),
  versionId: z.string(),
  stateId: z.string(),
  key: z.string(),
  afterMinutes: z.number().positive(),
  businessHours: z.boolean(),
  action: z.enum(['fire_transition', 'notify', 'escalate']),
  transitionKey: z.string().nullable(),
  roles: z.array(z.string()),
  /** Where a `notify` / `escalate` notice goes: in-app (the default) or an email to each recipient's verified address. Ignored by `fire_transition`. */
  channel: z.enum(['in_app', 'email']),
});
export type StateTimer = z.infer<typeof StateTimerSchema>;

/** Max length of a forced hand-fire's written reason (trimmed). */
const FORCE_REASON_MAX = 2000;
/**
 * `force` on a hand-fired automatic transition (human decision 1 Oct 2026): needs the publish right on the run's workflow
 * (`workflowRights.canPublish`, else 403 `missing_permission` `publish_workflows`), and a written reason (trimmed, 1..2000 chars,
 * else 422). Passes failing `block` checks only, never the transition's access `condition`; see docs/reference/features/engine.md.
 */
const ForceRequestSchema = z.strictObject({ reason: z.string().trim().min(1).max(FORCE_REASON_MAX) });

export const TransitionRequestSchema = z.strictObject({
  input: z.record(z.string(), z.unknown()),
  expectedVersion: z.number().int().optional(),
  confirmWarnings: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  force: ForceRequestSchema.optional(),
  /**
   * (SP2-03) Replay a past move: the id of a `run_history` entry of this run for the same transition. Dry run only (never with
   * `force`): the move is judged from that entry's from-state, whatever state the run is in now, even when the run has ended.
   */
  replayOf: z.uuid().optional(),
});
export type TransitionRequest = z.infer<typeof TransitionRequestSchema>;

export const PipelineStepResultSchema = z.object({
  stage: PipelineStageEnum,
  key: z.string().optional(),
  status: z.enum(['passed', 'failed', 'warned', 'skipped', 'queued']),
  message: z.string().optional(),
  durationMs: z.number(),
  callId: z.string().optional(),
  /** Structured facts of the step (the `access`/`hand_fire` step: `{hand_fired, forced, actor, reason?, bypassed?}`). */
  detail: z.record(z.string(), z.unknown()).optional(),
  /**
   * A dry run's skipped `post_action` step (SP2-01): what the move would send, never sent. `inputs` is a connector's rendered
   * `config.inputs` over the caller-visible row, with secret-looking keys masked (`•••`) and capped; other targets carry no inputs.
   */
  planned: z
    .strictObject({
      emitOn: EmitOnEnum,
      target: z.union([EmitterTargetEnum, z.literal('ledger_post')]), // 'ledger_post': an `effect:<key>` step of a ledger_post effect
      operation: z.string().optional(),
      inputs: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});
export type PipelineStepResult = z.infer<typeof PipelineStepResultSchema>;

export const CheckFailureSchema = z.object({ key: z.string(), message: z.string(), severity: SeverityEnum });
export type CheckFailure = z.infer<typeof CheckFailureSchema>;

/**
 * ValidationReport, FunctionsService.checkRef. Rev 5 codes (error): effect_limit, effect_depth, effect_cycle,
 * effect_not_system_only, effect_target, effect_transition, effect_shape, effect_mapping_type, system_only_shape,
 * start_check_calls, start_checks_bound.
 */
export const ProblemSchema = z.object({
  level: z.enum(['error', 'warning']),
  code: z.string(),
  message: z.string(),
  path: z.string().optional(),
});
export type Problem = z.infer<typeof ProblemSchema>;

/** `PUT /v1/workflows/:id/state-locks`: the locks now in force, and a warning (`state_lock_hides_read`) for each check or transform a lock now hides a column from. */
export const StateLocksResultSchema = z.object({ locks: z.array(StateColumnLockSchema), warnings: z.array(ProblemSchema) });
export type StateLocksResult = z.infer<typeof StateLocksResultSchema>;

/**
 * checks_failed details: {failures: CheckFailure[]}; warnings_unconfirmed details: {warnings: CheckFailure[]};
 * invalid_form details: {errors: Record<path, string>}.
 */
export const TransitionResultSchema = z.object({
  committed: z.boolean(), // false for dryRun
  run: RunSummaryDTOSchema,
  row: RowDTOSchema.nullable(),
  steps: z.array(PipelineStepResultSchema),
  warnings: z.array(CheckFailureSchema),
  /** A dry run only, and only when a rule was called: the trace of each rule call the checks made (Track R Task 55). */
  traces: z.array(z.custom<RuleTrace>()).optional(),
});
export type TransitionResult = z.infer<typeof TransitionResultSchema>;
