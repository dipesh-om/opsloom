import { z } from 'zod';
import { AccessLevelEnum, TableActionEnum } from './access.ts';
import { COLUMN_KEY_RE } from './columns.ts';
import { KEY_RE, TABLE_KEY_RE } from './physical-keys.ts';
import { WorkflowSampleRunListSchema } from './workflow-samples.ts';

// Workspace configuration as code: the wire shapes between the server `config` module and the `wb` CLI. Nothing here carries
// a secret value, an internal id inside the exported files, or a record field value: findings carry counts and record keys only.

/**
 * What an export leaves out of the files and why (objects with no published version, archived objects nothing refers to, ...): the apply
 * step must not read "absent from the files" as "absent from the workspace".
 */
export const ConfigOmittedSchema = z
  .object({
    kind: z.enum(['workflow', 'form', 'function', 'rule', 'report', 'inflow', 'connection']),
    key: z.string(),
    reason: z.enum(['unpublished', 'archived', 'key_form', 'table_archived', 'no_sync', 'depends_on_omitted']),
  })
  .strict();
export type ConfigOmitted = z.infer<typeof ConfigOmittedSchema>;

/** `GET /config/export`: the package as canonical files (path to text) and the `omitted` list. */
export const ConfigExportDTOSchema = z.object({ files: z.record(z.string(), z.string()), formatVersion: z.literal(1), omitted: z.array(ConfigOmittedSchema) }).strict();
export type ConfigExportDTO = z.infer<typeof ConfigExportDTOSchema>;

/** `POST /config/samples/run`: the workflows to run the saved samples of, by key (default: every workflow of the workspace). */
export const ConfigSamplesRunRequestSchema = z.strictObject({ workflows: z.array(z.string().trim().min(1).max(100)).max(200).optional() });
export type ConfigSamplesRunRequest = z.infer<typeof ConfigSamplesRunRequestSchema>;

/** One entry per requested workflow, by key; `found: false` (no such workflow in this workspace) has no results; `skipped` (found, not run: past the per-request cap, past the deadline, the run rate limit, or `error`: its run failed, `error.code` is the error code only, never a message) has none either. Statuses and keys only. */
export const ConfigSamplesRunDTOSchema = z.object({ workflows: z.array(z.object({ key: z.string(), found: z.boolean(), results: WorkflowSampleRunListSchema, skipped: z.enum(['cap', 'deadline', 'rate_limited', 'error']).optional(), error: z.object({ code: z.string() }).strict().optional() })) }).strict();
export type ConfigSamplesRunDTO = z.infer<typeof ConfigSamplesRunDTOSchema>;

/** A named secret: upper case, as `private.set_named_secret` and `config_secret_names` enforce (`{ secret: NAME }` references in the files use the same names). */
export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const SecretNameSchema = z.string().regex(SECRET_NAME_RE, 'a secret name is 1-64 characters: upper case letters, digits and _, starting with a letter');

/** The most bytes of one secret value. */
export const SECRET_VALUE_MAX_BYTES = 16 * 1024;

/**
 * `PUT /config/secrets/:name`: the value is write-only. It is in this request and in no response, audit entry or log; the schema is strict
 * so a stray field is refused rather than stored or echoed.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export const ConfigSecretSetRequestSchema = z.strictObject({
  value: z
    .string()
    .min(1)
    .refine((v) => new TextEncoder().encode(v).length <= SECRET_VALUE_MAX_BYTES, 'too large')
    .refine((v) => !LONE_SURROGATE.test(v), 'not valid UTF-8'),
});
export type ConfigSecretSetRequest = z.infer<typeof ConfigSecretSetRequestSchema>;

/**
 * An environment as the CLI resolved it from `environments/<env>.yaml`. `values` are the non-secret `${NAME}` placeholders only;
 * secret values are never sent (they are set per environment through the secrets API and read by name on the server).
 */
export const ResolvedEnvDTOSchema = z
  .object({
    name: z.string().min(1),
    values: z.record(z.string(), z.string()),
    schedules: z.object({ run: z.array(z.string()) }).strict(),
    allowedHosts: z.array(z.string()).nullable(),
    mocks: z.record(z.string(), z.unknown()).nullable(),
  })
  .strict();
export type ResolvedEnvDTO = z.infer<typeof ResolvedEnvDTOSchema>;

/** Plan size defaults: replay this many transitions per workflow. */
export const PLAN_REPLAY_MAX = 5000;

export const PlanRequestSchema = z
  .object({
    files: z.record(z.string(), z.string()),
    environment: ResolvedEnvDTOSchema,
    replay: z.number().int().min(0).max(PLAN_REPLAY_MAX).optional(),
    minPlatformVersion: z.string().min(1),
  })
  .strict();
export type PlanRequest = z.infer<typeof PlanRequestSchema>;

export const PlanStatusEnum = z.enum(['running', 'ready', 'failed', 'expired', 'applied']);
export type PlanStatus = z.infer<typeof PlanStatusEnum>;

export const VerdictEnum = z.enum(['blocks', 'warns', 'safe']);
export type Verdict = z.infer<typeof VerdictEnum>;

/** One finding of a plan check. `recordKeys` are row keys (for example `car_drop #48213`), never field values. */
export const CheckFindingSchema = z
  .object({
    check: z.string().min(1),
    verdict: VerdictEnum,
    objectId: z.string().min(1),
    code: z.string().min(1),
    message: z.string(),
    count: z.number().int().min(0).optional(),
    recordKeys: z.array(z.string()).optional(),
  })
  .strict();
export type CheckFinding = z.infer<typeof CheckFindingSchema>;

/** A change of the plan (`op` add, change, remove or rename of one keyed object). The field diffs are opaque to this contract. */
export const ConfigChangeSchema = z.looseObject({
  op: z.enum(['add', 'change', 'remove', 'rename']),
  id: z.string(),
  kind: z.string(),
  key: z.string(),
  fromKey: z.string().optional(),
});
export type ConfigChange = z.infer<typeof ConfigChangeSchema>;

export const PlanDTOSchema = z
  .object({
    id: z.string(),
    status: PlanStatusEnum,
    changes: z.array(ConfigChangeSchema),
    findings: z.array(CheckFindingSchema),
    blocked: z.boolean(),
    reportMarkdown: z.string(),
    targetHash: z.string(),
    expiresAt: z.string(),
    /** Whether a second person approved this exact plan (the approval is tied to the plan id, its files and its target hash). */
    approved: z.boolean().optional(),
  })
  .strict();
export type PlanDTO = z.infer<typeof PlanDTOSchema>;

export const VerifyRowSchema = z
  .object({
    objectId: z.string(),
    check: z.string(),
    status: z.enum(['working', 'failing', 'skipped']),
    detail: z.string(),
    /**
     * Set (true) on a `skipped` row that is NOT neutral: a check that was left out for a reason that hides a possible problem (the deadline, a missing right,
     * a rate limit, a limit reached, a kind with no check). `wb verify` exits 1 on it. Absent or false: skipped by design (a write operation, a paused schedule,
     * no samples). Optional, so an older server's rows (all neutral, as they were) still parse.
     */
    blocking: z.boolean().optional(),
  })
  .strict();
/** `finishedAt` is set when a verify run has finished; a stored result without it is a run in flight (or only the post-commit rows an apply recorded). */
export const VerifyDTOSchema = z
  .object({
    deploymentId: z.string(),
    rows: z.array(VerifyRowSchema),
    finishedAt: z.string().optional(),
    /** The token of the run this result belongs to (the `runId` the POST answered); absent on a result stored before the token existed. */
    runId: z.string().max(100).optional(),
  })
  .strict();
export type VerifyDTO = z.infer<typeof VerifyDTOSchema>;

/** The key of an access test (its file name): letters, digits, `-` and `_` (the package's file-key shape), so no control or bidi character gets into a row. */
const ACCESS_TEST_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/**
 * One view-as expectation of `tests/access/<key>.yaml`, sent by the CLI with a verify request (the server holds no row for an access test, only its hash):
 * "role can do these actions on the table" and "role gets this level on this column".
 */
export const VerifyAccessTestSchema = z.strictObject({
  key: z.string().regex(ACCESS_TEST_KEY_RE),
  role: z.string().regex(KEY_RE),
  table: z.string().regex(TABLE_KEY_RE),
  actions: z.partialRecord(TableActionEnum, z.boolean()).optional(),
  columns: z.record(z.string().regex(COLUMN_KEY_RE), AccessLevelEnum).optional(),
});
export type VerifyAccessTest = z.infer<typeof VerifyAccessTestSchema>;

/** `POST /config/verify`: the deployment to verify (default: the latest) and the access expectations to check. */
export const VerifyRequestSchema = z.strictObject({ deploymentId: z.uuid().optional(), accessTests: z.array(VerifyAccessTestSchema).max(200).optional() });
export type VerifyRequest = z.infer<typeof VerifyRequestSchema>;

/** `POST /config/verify` answer (202): the verify runs as a job; poll `GET /config/verify/:deploymentId` until `finishedAt` is set. */
/** `runId` names this run: the stored result carries it, and a reader waits for its own. */
export const VerifyAcceptedDTOSchema = z.object({ deploymentId: z.string(), runId: z.string().max(100).optional() }).strict();
export type VerifyAcceptedDTO = z.infer<typeof VerifyAcceptedDTOSchema>;

export const WatchRowSchema = z
  .object({ objectId: z.string(), before: z.number(), after: z.number(), changedByDeploy: z.boolean(), via: z.string().optional() })
  .strict();
export type WatchRow = z.infer<typeof WatchRowSchema>;
export const WatchDTOSchema = z.object({ deploymentId: z.string(), forMinutes: z.number().int().positive(), rows: z.array(WatchRowSchema) }).strict();
export type WatchDTO = z.infer<typeof WatchDTOSchema>;

/** The window of a watch: minutes before and after the deploy finished (at most a day). */
export const WatchRequestSchema = z.object({ forMinutes: z.number().int().min(1).max(1440) }).strict();
export type WatchRequest = z.infer<typeof WatchRequestSchema>;

export const DeploymentDTOSchema = z
  .object({
    id: z.string(),
    planId: z.string().nullable(),
    commit: z.string().nullable(),
    environment: z.string(),
    actorKind: z.enum(['user', 'api_key']),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
    result: z.string().nullable(),
    verify: VerifyDTOSchema.nullable(),
    watch: WatchDTOSchema.nullable(),
  })
  .strict();
export type DeploymentDTO = z.infer<typeof DeploymentDTOSchema>;

/**
 * A warning of an apply: a code and the key of the object it is about, never a value. Codes today: `workflow_binding_autostart` (a table binding was
 * applied: runs start on table events by themselves), `schedule_paused` (a schedule was left paused by the environment).
 */
export const ApplyWarningSchema = z.object({ code: z.string().regex(/^[a-z0-9_]{1,60}$/), key: z.string() }).strict();
export type ApplyWarning = z.infer<typeof ApplyWarningSchema>;

/**
 * A webhook endpoint an apply made: the kind (`invoker` or `inflow`), the key of the object, the URL (it holds the id of the object, never a secret: a
 * webhook is made with no secret, and deliveries are refused until a person sets one) and `secretSet` (always false here).
 */
export const ApplyWebhookSchema = z.object({ kind: z.enum(['invoker', 'inflow']), key: z.string(), url: z.string(), status: z.enum(['new', 'changed']), secretSet: z.boolean() }).strict();
export type ApplyWebhook = z.infer<typeof ApplyWebhookSchema>;

/** What an apply returns: the deployment and what the apply says beside it (warnings, new webhook endpoints). */
export const ApplyResultDTOSchema = DeploymentDTOSchema.extend({ warnings: z.array(ApplyWarningSchema), webhooks: z.array(ApplyWebhookSchema) }).strict();
export type ApplyResultDTO = z.infer<typeof ApplyResultDTOSchema>;

/** An object whose current hash differs from the hash last applied (a locked workspace edited outside a deploy). `currentHash` is null for an object deleted since. */
export const DriftItemSchema = z
  .object({ objectId: z.string(), appliedHash: z.string(), currentHash: z.string().nullable(), changedAt: z.string().optional() })
  .strict();
export type DriftItem = z.infer<typeof DriftItemSchema>;

export const ConfigModeEnum = z.enum(['open', 'locked']);
export type ConfigMode = z.infer<typeof ConfigModeEnum>;

export const StatusDTOSchema = z
  .object({ mode: ConfigModeEnum, unlockedUntil: z.string().nullable(), lastDeployment: DeploymentDTOSchema.nullable(), drift: z.array(DriftItemSchema) })
  .strict();
export type StatusDTO = z.infer<typeof StatusDTOSchema>;

/** A named secret as listed: the name and who/when only; never the value and never the storage id. */
export const SecretNameDTOSchema = z
  .object({ name: z.string().min(1), set: z.boolean(), updatedBy: z.string().nullable(), updatedAt: z.string().nullable() })
  .strict();
export type SecretNameDTO = z.infer<typeof SecretNameDTOSchema>;

/** `GET /config/secrets`: the names set in the workspace, by name. */
export const ConfigSecretListDTOSchema = z.array(SecretNameDTOSchema);
export type ConfigSecretListDTO = z.infer<typeof ConfigSecretListDTOSchema>;

/**
 * The four-eyes setting of config apply, workspace level. `strict` (the default and the only value): a plan-based apply needs a second person's
 * approval. There is deliberately no exemption value and no open mode (a plan-and-apply in one call, no approval):
 * neither is built until the question of who may be exempt is answered; the push design returns with Task 18.
 */
export const ConfigFourEyesEnum = z.enum(['strict']);
export type ConfigFourEyes = z.infer<typeof ConfigFourEyesEnum>;

/**
 * The policy that guards config apply (stored in the workspace settings under `settings.configPolicy`). It is NOT part of the exported package, of a diff or
 * of an apply: a package that could set it could relax the check that guards its own apply. It changes only through
 * `PUT /v1/workspaces/:ws/config/policy`, with a session (an API key is refused) and `manage_workspace`.
 */
/** The name of the environment a workspace is: `dev`, `qa`, `prod`, ... (the file `environments/<name>.yaml`). */
export const ConfigEnvironmentNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/, 'an environment name is 1-40 characters: letters, digits, - and _');

/**
 * `environment` is the environment this workspace IS, set by a person with a session and decided on the server: a plan, an apply and a push refuse
 * until it is set, and refuse a request that names another one. It is absent until it is set.
 */
export const ConfigPolicyDTOSchema = z.object({ fourEyes: ConfigFourEyesEnum, environment: ConfigEnvironmentNameSchema.optional() }).strict();
export type ConfigPolicyDTO = z.infer<typeof ConfigPolicyDTOSchema>;

/** `PUT /config/policy`: the fields to set (at least one); an omitted field keeps its value. */
export const ConfigPolicyRequestSchema = z
  .strictObject({ fourEyes: ConfigFourEyesEnum.optional(), environment: ConfigEnvironmentNameSchema.optional() })
  .refine((p) => p.fourEyes !== undefined || p.environment !== undefined, 'set at least one field');
export type ConfigPolicyRequest = z.infer<typeof ConfigPolicyRequestSchema>;

/** `POST /config/lock`: set the workspace to `locked` (configuration changes only by apply) or back to `open`. Owner only, a session only. */
/** `reason` is required when a locked workspace is opened (the server refuses without it): that is a break-glass of unlimited length. */
export const ConfigLockRequestSchema = z.strictObject({ mode: ConfigModeEnum, reason: z.string().trim().min(3).max(500).optional() });
export type ConfigLockRequest = z.infer<typeof ConfigLockRequestSchema>;

/** `POST /config/unlock` (break-glass): lets a locked workspace be edited for 1-240 minutes. The reason is required and audited; edits made then are drift. */
export const ConfigUnlockRequestSchema = z.strictObject({ minutes: z.number().int().min(1).max(240), reason: z.string().trim().min(3).max(500) });
export type ConfigUnlockRequest = z.infer<typeof ConfigUnlockRequestSchema>;

/** The lock state of a workspace: the mode and, while a break-glass unlock runs, when it ends. */
export const ConfigLockDTOSchema = z.object({ mode: ConfigModeEnum, unlockedUntil: z.string().nullable() }).strict();
export type ConfigLockDTO = z.infer<typeof ConfigLockDTOSchema>;

/** `POST /config/plans` answer (202): the plan is made by a worker; poll `GET /config/plans/:id`. */
export const PlanAcceptedDTOSchema = z.object({ planId: z.string() }).strict();
export type PlanAcceptedDTO = z.infer<typeof PlanAcceptedDTOSchema>;

/** The blockers a person accepts, by code (`drift` only outside dev; a refusal of the package, the platform or a placeholder is never acceptable). */
const AcceptSchema = z.array(z.string().regex(/^[a-z0-9_]{1,60}$/)).max(20);

/** `POST /config/plans/:id/approve`: the blockers the approver agrees may be accepted by the applier (the apply's `accept` must be within it; none by default). */
export const ApprovePlanRequestSchema = z.strictObject({ accept: AcceptSchema.optional() });
export type ApprovePlanRequest = z.infer<typeof ApprovePlanRequestSchema>;

/** `POST /config/diff`: the changes the request's files would make (the plan's own computation, with no checks and no stored plan): paths and keys only. */
export const ConfigDiffDTOSchema = z.object({ changes: z.array(ConfigChangeSchema) }).strict();
export type ConfigDiffDTO = z.infer<typeof ConfigDiffDTOSchema>;

/** `POST /config/deployments`: apply the plan by id (exactly the planned changes). `approvedBy` is deliberately not a field: the approval is recorded on the server. */
export const ApplyPlanRequestSchema = z.strictObject({ planId: z.uuid(), accept: AcceptSchema.optional(), commit: z.string().trim().min(1).max(100).optional() });
export type ApplyPlanRequest = z.infer<typeof ApplyPlanRequestSchema>;

/** `POST /config/push` (open mode only): the plan request, planned and applied in one call when nothing more is needed. */
export const PushRequestSchema = PlanRequestSchema.extend({ accept: AcceptSchema.optional(), commit: z.string().trim().min(1).max(100).optional() }).strict();
export type PushRequest = z.infer<typeof PushRequestSchema>;

/** What a push did: the plan, the deployment when it applied, and what is still needed when it did not (`approval`: a second person approves the plan; `accept`: blockers to accept). */
export const PushResultDTOSchema = z
  .object({ plan: PlanDTOSchema, deployment: ApplyResultDTOSchema.nullable(), needs: z.enum(['approval', 'accept']).nullable() })
  .strict();
export type PushResultDTO = z.infer<typeof PushResultDTOSchema>;
