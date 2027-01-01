import { z } from 'zod';
import {
  EmitOnEnum,
  EmitterTargetEnum,
  InvokerKindEnum,
  InvokerModeEnum,
  JsonLogicSchema,
  NamedCheckSchema,
  PostActionSchema,
  RestartPolicyEnum,
  StartPolicyEnum,
  StateKindEnum,
  StateTimerSchema,
} from '@wb/types';
import { DraftOnlySchema, FileKeySchema, JsonObjectSchema, RefSchema } from './common.ts';
import { CommitEffectFileSchema } from './commit-effect.ts';

const keyStr = z.string().min(1).max(200);
const MAX_COMMIT_EFFECTS = 10;
const rule = JsonLogicSchema.nullable();

export const StateFileSchema = z.strictObject({
  key: keyStr,
  name: z.string().min(1),
  kind: StateKindEnum,
  /** canvas coordinates; free-form */
  position: z.unknown().nullable(),
  waitsForSignal: z.boolean(),
  color: z.string().nullable(),
});

export const EmitterFileSchema = z.strictObject({
  emitOn: EmitOnEnum,
  stateKey: keyStr.nullable(),
  transitionKey: keyStr.nullable(),
  target: EmitterTargetEnum,
  config: JsonObjectSchema,
  condition: rule,
  payloadMapping: JsonObjectSchema.nullable(),
  retry: PostActionSchema.shape.retry,
  onFailure: PostActionSchema.shape.onFailure,
  writeBack: PostActionSchema.shape.writeBack,
  transform: PostActionSchema.shape.transform,
  enabled: z.boolean(),
  position: z.number().int(),
});

export const TimerFileSchema = z.strictObject({
  key: keyStr.refine((k) => !k.startsWith('escalate:'), "timer keys starting with 'escalate:' are reserved"),
  stateKey: keyStr,
  afterMinutes: z.number().int().positive(),
  businessHours: z.boolean(),
  action: StateTimerSchema.shape.action,
  transitionKey: z.string().nullable(),
  roles: z.array(z.string()),
  channel: StateTimerSchema.shape.channel,
});

/** A table binding: table, workflow and status column are key references. */
export const BindingFileSchema = z.strictObject({
  table: RefSchema,
  /** the status column (key) of `table` */
  statusColumn: z.string().min(1),
  startPolicy: StartPolicyEnum,
  startCondition: rule.optional(),
  restartPolicy: RestartPolicyEnum,
  startChecks: z.array(NamedCheckSchema).optional(),
  startEffects: z.array(CommitEffectFileSchema).max(MAX_COMMIT_EFFECTS).optional(),
});

/** An invoker (schedule, webhook, row event, ...). It has no key in the database, so the file carries one. A webhook's URL and secret are per environment and never written. */
export const InvokerFileSchema = z.strictObject({
  key: FileKeySchema,
  kind: InvokerKindEnum,
  mode: InvokerModeEnum,
  config: JsonObjectSchema,
  inputMapping: JsonObjectSchema.optional(),
  /** transition key; for `signal` mode */
  signalTransition: z.string().nullable().optional(),
  /** table key */
  table: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
});

export const WorkflowAccessGrantFileSchema = z.strictObject({
  role: RefSchema,
  canStart: z.boolean(),
  startCondition: rule,
  canViewRuns: z.boolean(),
  canDesign: z.boolean(),
  canPublish: z.boolean(),
});

/** `workflows/<workflow>/workflow.yaml`: `wb.workflow` formatVersion 2 without `transitions` and `samples` (their own files). Version 1 documents have no bindings, invokers, access or locks. */
export const WorkflowFileSchema = z
  .strictObject({
    format: z.literal('wb.workflow'),
    formatVersion: z.literal(2),
    /** `draft-only`: the object has no published version; the file holds a stub and an apply leaves the object alone. Absent means published. */
    status: DraftOnlySchema.optional(),
    workflow: z.strictObject({ key: FileKeySchema, name: z.string().trim().min(1), description: z.string().nullable(), correlationPath: z.string().nullable() }),
    version: z.strictObject({
      inputSchema: JsonObjectSchema,
      runVariablesSchema: JsonObjectSchema,
      startFormKey: z.string().nullable(),
      startChecks: z.array(NamedCheckSchema),
      startEffects: z.array(CommitEffectFileSchema).max(MAX_COMMIT_EFFECTS),
    }),
    states: z.array(StateFileSchema).max(200),
    emitters: z.array(EmitterFileSchema).max(200),
    timers: z.array(TimerFileSchema).max(200),
    bindings: z.array(BindingFileSchema),
    invokers: z.array(InvokerFileSchema),
    access: z.strictObject({ grants: z.array(WorkflowAccessGrantFileSchema) }),
    /** state locks: from the state (key) a column (`table.column`) is read-only or hidden */
    stateLocks: z.array(z.strictObject({ state: keyStr, column: RefSchema, level: z.enum(['read', 'hidden']) })),
  })
  .superRefine((d, ctx) => {
    const states = new Set(d.states.map((s) => s.key));
    if (states.size !== d.states.length) ctx.addIssue({ code: 'custom', path: ['states'], message: 'duplicate state key' });
    if (d.states.filter((s) => s.kind === 'initial').length > 1) ctx.addIssue({ code: 'custom', path: ['states'], message: 'at most one initial state' });
    d.timers.forEach((t, i) => !states.has(t.stateKey) && ctx.addIssue({ code: 'custom', path: ['timers', i, 'stateKey'], message: `unknown state ${t.stateKey}` }));
  });
export type WorkflowFile = z.infer<typeof WorkflowFileSchema>;
