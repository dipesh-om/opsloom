import { z } from 'zod';
import { JsonLogicSchema } from './access.ts';
import { RowOriginEnum } from './cells.ts';
import { RuleEvalErrorCodeEnum } from './rule-issue.ts';
import type { RuleEvalErrorCode } from './rule-issue.ts';

export { RuleEvalErrorCodeEnum, RuleIssueSchema } from './rule-issue.ts';
export type { RuleEvalErrorCode, RuleIssue } from './rule-issue.ts';
import { ProblemSchema } from './pipeline.ts';
import type { JsonLogic } from './access.ts';

// Rule definitions, traces and limits (Track R, spec 2026-09-30-rules-engine-design.md §4 to §5, §11).
// The API DTOs (Task 20) follow the definition schemas below. Bodies and declarations are strict: a misspelt field
// (say a term line's `multipler`) is refused rather than silently dropped.

export const RULE_KEY_RE = /^[a-z][a-z0-9_]{1,40}$/;

// Names that reach the prototype chain. A result never keeps such a key and a `var` path never reads one, so a table
// output, an input or a record field of this name would vanish without a word (an input read with a default would give
// the default): refuse them up front. Params are read by name, not by path, and may use them.
const RESERVED_FIELD_NAMES: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const reserved = (kind: string, name: string) => `The ${kind} name "${name}" is reserved; choose another.`;

export const RuleKindEnum = z.enum(['expression', 'decision_table', 'term_list', 'code']);
export type RuleKind = z.infer<typeof RuleKindEnum>;

export const LOGIC_LIMITS = {
  nodes: 5000,
  depth: 64,
  tableRows: 1000,
  termLines: 200,
  ops: 100_000,
  listItems: 10_000,
  textBytes: 102_400,
  outputBytes: 1_048_576,
  callDepth: 10,
} as const;
export type LogicLimit = keyof typeof LOGIC_LIMITS;

const SCALAR_TYPES = ['number', 'currency', 'text', 'boolean', 'date', 'datetime'] as const;
export type RuleType =
  | (typeof SCALAR_TYPES)[number]
  | { list: RuleType }
  | { record: Record<string, RuleType> };
export const RuleTypeSchema: z.ZodType<RuleType> = z.lazy(() =>
  z.union([
    z.enum(SCALAR_TYPES),
    z.strictObject({ list: RuleTypeSchema }),
    z.strictObject({ record: z.record(z.string(), RuleTypeSchema) }),
  ]),
);

export const RuleInputDeclSchema = z.strictObject({
  type: RuleTypeSchema,
  required: z.boolean(),
  default: z.unknown().optional(),
});
export type RuleInputDecl = { type: RuleType; required: boolean; default?: unknown };

export const RuleParamDeclSchema = z.strictObject({ type: RuleTypeSchema, value: z.unknown() });
export type RuleParamDecl = { type: RuleType; value: unknown };

export const RuleOutputDeclSchema = z.strictObject({ type: RuleTypeSchema });
export type RuleOutputDecl = { type: RuleType };


export const RuleTestSchema = z.strictObject({
  name: z.string(),
  input: z.record(z.string(), z.unknown()),
  asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  // A value, or {$error: RuleEvalErrorCode} when the test expects that error.
  expect: z.unknown(),
});
export type RuleTest = { name: string; input: Record<string, unknown>; asOf?: string; expect: unknown };

// ---- bodies ----------------------------------------------------------------------------------------------------

export const ExpressionBodySchema = JsonLogicSchema;
export type ExpressionBody = JsonLogic;

const one = z.tuple([z.unknown()]);
export const CellTestSchema = z.union([
  z.strictObject({ '==': one }),
  z.strictObject({ '!=': one }),
  z.strictObject({ '<': one }),
  z.strictObject({ '<=': one }),
  z.strictObject({ '>': one }),
  z.strictObject({ '>=': one }),
  z.strictObject({ between: z.tuple([z.unknown(), z.unknown()]) }),
  z.strictObject({ in: one }),
  z.strictObject({ empty: z.tuple([]) }),
]);
export type CellTest =
  | { '==': [unknown] }
  | { '!=': [unknown] }
  | { '<': [unknown] }
  | { '<=': [unknown] }
  | { '>': [unknown] }
  | { '>=': [unknown] }
  | { between: [unknown, unknown] }
  | { in: [unknown] }
  | { empty: [] };

export const DecisionTableBodySchema = z.strictObject({
  hitPolicy: z.enum(['first', 'collect']),
  inputs: z.array(z.strictObject({ name: z.string(), expr: JsonLogicSchema })),
  outputs: z.array(
    z.strictObject({
      name: z.string().superRefine((n, ctx) => {
        if (RESERVED_FIELD_NAMES.includes(n)) ctx.addIssue({ code: 'custom', message: reserved('output', n) });
      }),
      type: RuleTypeSchema,
    }),
  ),
  rows: z.array(z.strictObject({ tests: z.array(CellTestSchema.nullable()), outputs: z.array(z.unknown()) })),
  default: z.array(z.unknown()).nullable().optional(),
});
export type DecisionTableBody = {
  hitPolicy: 'first' | 'collect';
  inputs: { name: string; expr: JsonLogic }[];
  outputs: { name: string; type: RuleType }[];
  rows: { tests: (CellTest | null)[]; outputs: unknown[] }[];
  default?: unknown[] | null;
};

export const TermListBodySchema = z.strictObject({
  lines: z.array(
    z.strictObject({
      sign: z.union([z.literal(1), z.literal(-1)]),
      source: JsonLogicSchema,
      multiplier: JsonLogicSchema.optional(),
      when: JsonLogicSchema.optional(),
      label: z.string().optional(),
    }),
  ),
  brackets: z.array(z.strictObject({ lines: z.array(z.number().int().min(0)), when: JsonLogicSchema })).optional(),
  round: z.number().int().nullable(),
});
export type TermListBody = {
  lines: { sign: 1 | -1; source: JsonLogic; multiplier?: JsonLogic; when?: JsonLogic; label?: string }[];
  brackets?: { lines: number[]; when: JsonLogic }[];
  round: number | null;
};

export const CodeBodySchema = z.strictObject({ language: z.literal('js'), source: z.string() });
export type CodeBody = { language: 'js'; source: string };

// ---- definition ------------------------------------------------------------------------------------------------

const NameSchema = z.string().regex(RULE_KEY_RE, 'invalid_key');

const baseShape = {
  inputs: z.record(NameSchema, RuleInputDeclSchema),
  params: z.record(NameSchema, RuleParamDeclSchema),
  output: RuleOutputDeclSchema,
  tests: z.array(RuleTestSchema),
};

export const RuleDefinitionSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('expression'), ...baseShape, body: ExpressionBodySchema }),
    z.object({ kind: z.literal('decision_table'), ...baseShape, body: DecisionTableBodySchema }),
    z.object({ kind: z.literal('term_list'), ...baseShape, body: TermListBodySchema }),
    z.object({ kind: z.literal('code'), ...baseShape, body: CodeBodySchema }),
  ])
  .superRefine((def, ctx) => {
    if (Object.hasOwn(def.inputs, 'as_of')) {
      ctx.addIssue({ code: 'custom', path: ['inputs', 'as_of'], message: 'as_of is reserved' });
    }
    for (const name of Object.keys(def.params)) {
      if (Object.hasOwn(def.inputs, name)) {
        ctx.addIssue({ code: 'custom', path: ['params', name], message: `"${name}" is both an input and a param` });
      }
    }
    for (const name of Object.keys(def.inputs)) {
      if (RESERVED_FIELD_NAMES.includes(name)) ctx.addIssue({ code: 'custom', path: ['inputs', name], message: reserved('input', name) });
    }
    // Record fields anywhere in a declared type (zod's record already drops a "__proto__" key on its own).
    const fields = (t: RuleType, path: (string | number)[]): void => {
      if (typeof t !== 'object' || t === null) return;
      if ('list' in t) return fields(t.list, [...path, 'list']);
      for (const k of Object.keys(t.record)) {
        if (RESERVED_FIELD_NAMES.includes(k)) ctx.addIssue({ code: 'custom', path: [...path, 'record', k], message: reserved('field', k) });
        fields(t.record[k], [...path, 'record', k]);
      }
    };
    for (const [name, d] of Object.entries(def.inputs)) fields(d.type, ['inputs', name, 'type']);
    for (const [name, d] of Object.entries(def.params)) fields(d.type, ['params', name, 'type']);
    fields(def.output.type, ['output', 'type']);
    if (def.kind === 'decision_table') def.body.outputs.forEach((o, i) => fields(o.type, ['body', 'outputs', i, 'type']));
  });

type DefinitionBase = {
  inputs: Record<string, RuleInputDecl>;
  params: Record<string, RuleParamDecl>;
  output: RuleOutputDecl;
  tests: RuleTest[];
};
export type RuleDefinition =
  | (DefinitionBase & { kind: 'expression'; body: ExpressionBody })
  | (DefinitionBase & { kind: 'decision_table'; body: DecisionTableBody })
  | (DefinitionBase & { kind: 'term_list'; body: TermListBody })
  | (DefinitionBase & { kind: 'code'; body: CodeBody });

// ---- errors and traces -----------------------------------------------------------------------------------------

export const RuleEvalErrorSchema = z.object({
  code: RuleEvalErrorCodeEnum,
  message: z.string(),
  path: z.string().optional(), // JSON pointer into the body
  limit: z.enum(Object.keys(LOGIC_LIMITS) as [LogicLimit, ...LogicLimit[]]).optional(),
  rule: z.string().optional(),
});
export type RuleEvalError = {
  code: RuleEvalErrorCode;
  message: string;
  path?: string;
  limit?: LogicLimit;
  rule?: string;
};

export const TraceNodeSchema = z.object({
  path: z.string(),
  op: z.string().nullable(),
  text: z.string(),
  value: z.unknown(),
});
export type TraceNode = { path: string; op: string | null; text: string; value: unknown };

export type RuleTrace = {
  rule: { key: string | null; versionNo: number | null; kind: RuleKind };
  asOf: string;
  input: Record<string, unknown>;
  value: unknown;
  errors: RuleEvalError[];
  nodes: TraceNode[];
  table?: { matched: number[]; usedDefault: boolean };
  lines?: { index: number; amount: number | null; skipped: boolean; reason?: 'when' | 'bracket' }[];
  calls: RuleTrace[];
};
export const RuleTraceSchema: z.ZodType<RuleTrace> = z.lazy(() =>
  z.object({
    rule: z.object({ key: z.string().nullable(), versionNo: z.number().int().nullable(), kind: RuleKindEnum }),
    asOf: z.string(),
    input: z.record(z.string(), z.unknown()),
    value: z.unknown(),
    errors: z.array(RuleEvalErrorSchema),
    nodes: z.array(TraceNodeSchema),
    table: z.object({ matched: z.array(z.number().int()), usedDefault: z.boolean() }).optional(),
    lines: z
      .array(
        z.object({
          index: z.number().int(),
          amount: z.number().nullable(),
          skipped: z.boolean(),
          reason: z.enum(['when', 'bracket']).optional(),
        }),
      )
      .optional(),
    calls: z.array(RuleTraceSchema),
  }),
);


// ---- API DTOs (Task 20; spec 2026-09-30-rules-engine-design.md §9) ----------------------------------------------

const Id = z.string();
const Ts = z.string();
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const KeySchema = z.string().regex(RULE_KEY_RE);
const VersionStamp = z.strictObject({ versionNo: z.number().int(), effectiveFrom: IsoDate });

export const RuleStatusEnum = z.enum(['draft', 'published', 'retired']);

export const RuleVersionDTOSchema = z.strictObject({
  id: Id,
  ruleId: Id,
  versionNo: z.number().int().nullable(),
  status: RuleStatusEnum,
  effectiveFrom: IsoDate.nullable(),
  inputs: z.record(z.string(), RuleInputDeclSchema),
  params: z.record(z.string(), RuleParamDeclSchema),
  body: z.unknown(),
  output: RuleOutputDeclSchema,
  tests: z.array(RuleTestSchema),
  contentHash: z.string(),
  editedBy: Id.nullable(),
  editedAt: Ts,
  publishedBy: Id.nullable(),
  publishedAt: Ts.nullable(),
});
export type RuleVersionDTO = z.infer<typeof RuleVersionDTOSchema>;

export const RuleDTOSchema = z.strictObject({
  id: Id,
  workspaceId: Id,
  key: KeySchema,
  name: z.string(),
  kind: RuleKindEnum,
  description: z.string().nullable(),
  createdBy: Id.nullable(),
  createdAt: Ts,
  archivedAt: Ts.nullable(),
  inForce: VersionStamp.nullable(),
  latest: VersionStamp.nullable(), // the highest-numbered published version that is not retired (a retired one never counts)
  draft: z.strictObject({ id: Id, editedBy: Id.nullable(), editedAt: Ts, problems: z.number().int() }).nullable(),
  testsCount: z.number().int(),
  usageCount: z.number().int(),
});
export type RuleDTO = z.infer<typeof RuleDTOSchema>;

export const RuleCalleeDTOSchema = z.strictObject({ ruleId: Id, key: KeySchema, name: z.string(), archived: z.boolean() });
export type RuleCalleeDTO = z.infer<typeof RuleCalleeDTOSchema>;

/** `versions`: published and retired, newest first. */
export const RuleDetailDTOSchema = z.strictObject({
  rule: RuleDTOSchema,
  versions: z.array(RuleVersionDTOSchema),
  draft: RuleVersionDTOSchema.nullable(),
  /** The rules this rule's draft and latest published body call, in this workspace only (at most 100; a key that is not a rule here is left out). */
  callees: z.array(RuleCalleeDTOSchema).max(100).optional(),
});
export type RuleDetailDTO = z.infer<typeof RuleDetailDTOSchema>;

export const RuleRefSchema = z.strictObject({ key: KeySchema, version: z.number().int().positive().optional() });
export type RuleRef = z.infer<typeof RuleRefSchema>;

export const RuleInputSourceSchema = z.union([
  z.strictObject({ column: z.string() }),
  z.strictObject({ const: z.unknown() }),
  z.strictObject({ link: z.string(), column: z.string() }),
  z.strictObject({ input: z.string() }),
  z.strictObject({ run: z.string() }),
  z.strictObject({ actor: z.string() }),
  z.strictObject({ calls: z.string() }),
  z.strictObject({ transforms: z.string() }),
  z.strictObject({ expr: JsonLogicSchema }),
]);
export type RuleInputSource =
  | { column: string }
  | { const: unknown }
  | { link: string; column: string }
  | { input: string }
  | { run: string }
  | { actor: string }
  | { calls: string }
  | { transforms: string }
  | { expr: JsonLogic };
export const RuleInputMappingSchema = z.record(z.string(), RuleInputSourceSchema);
export type RuleInputMapping = Record<string, RuleInputSource>;

/**
 * A row check's own input sources: the shared ones plus `previous`, the value a column had before this write (empty on an insert). Only a row check takes it:
 * calculated columns, Inflow sync inputs and workflow rule transforms keep `RuleInputSourceSchema`, so none of them can store a `previous` source.
 */
export const RowCheckInputSourceSchema = z.union([RuleInputSourceSchema, z.strictObject({ previous: z.string() })]);
export type RowCheckInputSource = RuleInputSource | { previous: string };
export const RowCheckInputMappingSchema = z.record(z.string(), RowCheckInputSourceSchema);
export type RowCheckInputMapping = Record<string, RowCheckInputSource>;

/** Allowlists checked by the consumer: a table (calculated column, row check) takes only these. */
export const TABLE_INPUT_SOURCES = ['column', 'const'] as const;
/** A row check takes the table's sources and `previous`. */
export const CHECK_INPUT_SOURCES = [...TABLE_INPUT_SOURCES, 'previous'] as const;
export const ENGINE_INPUT_SOURCES = ['column', 'const', 'link', 'input', 'run', 'actor', 'calls', 'transforms', 'expr'] as const;

export const RuleAsOfSchema = z.union([
  z.strictObject({ column: z.string() }),
  z.strictObject({ input: z.string() }),
  z.strictObject({ run: z.string() }),
]);
export type RuleAsOf = { column: string } | { input: string } | { run: string };

const oneOfRuleOrExpression = (v: { rule?: unknown; expression?: unknown }, ctx: z.RefinementCtx) => {
  if ((v.rule === undefined) === (v.expression === undefined)) {
    ctx.addIssue({ code: 'custom', message: 'exactly one of rule and expression is required' });
  }
};

/** `asOf: null` means the date of `created_at`. */
export const CalcSpecSchema = z
  .strictObject({
    rule: KeySchema.optional(),
    expression: JsonLogicSchema.optional(),
    pin: z.number().int().positive().nullable(),
    inputs: RuleInputMappingSchema,
    asOf: z.strictObject({ column: z.string() }).nullable(),
  })
  .superRefine(oneOfRuleOrExpression);
export type CalcSpec = {
  rule?: string;
  expression?: JsonLogic;
  pin: number | null;
  inputs: RuleInputMapping;
  asOf: { column: string } | null;
};

export const RowCheckSchema = z
  .strictObject({
    key: KeySchema,
    label: z.string(),
    rule: KeySchema.optional(),
    expression: JsonLogicSchema.optional(),
    pin: z.number().int().positive().nullable().optional(),
    inputs: RowCheckInputMappingSchema.optional(),
    severity: z.enum(['block', 'warn']),
    message: z.string(),
    columns: z.array(z.string()),
  })
  .superRefine(oneOfRuleOrExpression);
export type RowCheck = {
  key: string;
  label: string;
  rule?: string;
  expression?: JsonLogic;
  pin?: number | null;
  inputs?: RowCheckInputMapping;
  severity: 'block' | 'warn';
  message: string;
  columns: string[];
};


export const RuleTryRequestSchema = z.strictObject({ input: z.record(z.string(), z.unknown()), asOf: IsoDate });
export type RuleTryRequest = z.infer<typeof RuleTryRequestSchema>;
export const RuleTryDTOSchema = z.strictObject({
  value: z.unknown(),
  errors: z.array(RuleEvalErrorSchema),
  trace: RuleTraceSchema,
});
export type RuleTryDTO = z.infer<typeof RuleTryDTOSchema>;

export const RuleTestsRunDTOSchema = z.strictObject({
  passed: z.number().int(),
  failed: z.number().int(),
  results: z.array(
    z.strictObject({ name: z.string(), ok: z.boolean(), value: z.unknown(), errors: z.array(RuleEvalErrorSchema) }),
  ),
});
export type RuleTestsRunDTO = z.infer<typeof RuleTestsRunDTOSchema>;

export const RuleImpactRequestSchema = z.union([
  z.strictObject({ tableId: Id, columnKey: z.string().optional() }),
  z.strictObject({ inputs: z.array(z.record(z.string(), z.unknown())).max(1000), asOf: IsoDate.optional() }),
]);
export type RuleImpactRequest =
  | { tableId: string; columnKey?: string }
  | { inputs: Record<string, unknown>[]; asOf?: string };

export const RuleImpactDTOSchema = z.strictObject({
  sampled: z.boolean(),
  rowsEvaluated: z.number().int(),
  rowsChanged: z.number().int(),
  outputType: RuleTypeSchema,
  totalChange: z.number().nullable(),
  largest: z.array(
    z.strictObject({
      rowId: Id.nullable(),
      index: z.number().int().nullable(),
      before: z.unknown(),
      after: z.unknown(),
      delta: z.number().nullable(),
    }),
  ).max(20),
  errors: z.array(z.strictObject({ rowId: Id.nullable(), index: z.number().int().nullable(), message: z.string() })).max(50),
  moves: z.array(z.strictObject({ from: z.unknown(), to: z.unknown(), count: z.number().int() })).nullable(),
});
export type RuleImpactDTO = z.infer<typeof RuleImpactDTOSchema>;

export const RulePublishRequestSchema = z.strictObject({ effectiveFrom: IsoDate });
export type RulePublishRequest = z.infer<typeof RulePublishRequestSchema>;

export const RuleUsageDTOSchema = z.strictObject({
  consumerKind: z.enum(['column', 'row_check', 'sync', 'workflow_version', 'form_version', 'rule']),
  consumerId: Id,
  consumerPath: z.string(),
  follows: z.boolean(),
  pinnedVersionNo: z.number().int().nullable(),
  /** The consumer's name; null when it is on a table or column the viewer cannot see (then `hidden` is true, and there is no `owner`). */
  label: z.string().nullable(),
  /** True when the consumer is on a table or column the viewer cannot see: the entry stays, but names nothing. Absent otherwise. */
  hidden: z.literal(true).optional(),
  /** The ids a console needs to link to the consumer (all in this workspace; absent when the consumer no longer exists). */
  owner: z
    .strictObject({
      tableId: Id.optional(), // column, sync
      columnKey: z.string().optional(), // column
      syncId: Id.optional(),
      workflowId: Id.optional(), // workflow_version (the consumerId is the version)
      formId: Id.optional(), // form_version (the consumerId is the version)
      ruleId: Id.optional(), // rule (the consumerId; also the rule's key below)
      ruleKey: z.string().optional(),
    })
    .optional(),
});
export type RuleUsageDTO = z.infer<typeof RuleUsageDTOSchema>;

const NameChange = z.strictObject({ name: z.string(), before: z.unknown(), after: z.unknown() });
const IndexChange = z.strictObject({ index: z.number().int(), before: z.unknown(), after: z.unknown() });
export const RuleDiffDTOSchema = z.strictObject({
  a: z.number().int().nullable(), // version numbers; null is the draft
  b: z.number().int().nullable(),
  params: z.array(NameChange),
  inputs: z.array(NameChange),
  output: z.strictObject({ before: z.unknown(), after: z.unknown() }).nullable(),
  body: z.union([
    z.strictObject({ kind: z.literal('text'), before: z.string(), after: z.string() }),
    z.strictObject({ kind: z.literal('rows'), changes: z.array(IndexChange) }),
    z.strictObject({ kind: z.literal('lines'), changes: z.array(IndexChange) }),
    z.strictObject({ kind: z.literal('code'), before: z.string(), after: z.string() }),
  ]),
});
export type RuleDiffDTO = z.infer<typeof RuleDiffDTOSchema>;

export const RuleExplainRequestSchema = z.strictObject({ tableId: Id, rowId: Id, columnKey: z.string() });
export type RuleExplainRequest = z.infer<typeof RuleExplainRequestSchema>;
export const RuleExplainDTOSchema = z.strictObject({
  trace: RuleTraceSchema,
  inputs: z.array(
    z.union([
      z.strictObject({
        name: z.string(),
        value: z.unknown(),
        origin: z.union([
          z.strictObject({
            column: z.string(),
            historyId: Id.nullable(),
            at: Ts.nullable(),
            actorId: Id.nullable(),
            origin: RowOriginEnum.nullable(),
          }),
          z.strictObject({ const: z.literal(true) }),
        ]),
      }),
      /** An input read from a column the caller cannot see: named, never valued. */
      z.strictObject({ name: z.string(), hidden: z.literal(true) }),
    ]),
  ),
  stored: z.unknown(),
  matchesStored: z.boolean(),
  /** Why the stored value may differ from the computed one, when the row says so: `locked_stale` (left alone by a recompute under a state lock). */
  staleReason: z.literal('locked_stale').nullable().optional(),
  /** Which version was evaluated: the one `row_history.rule_ref` recorded for the stored value, the one in force on the row's date, the column's pin, or an inline expression. */
  versionSource: z.enum(['recorded', 'in_force', 'pinned', 'inline']).optional(),
});
export type RuleExplainDTO = z.infer<typeof RuleExplainDTOSchema>;

export const CompareReportDTOSchema = z.strictObject({
  id: Id,
  workspaceId: Id,
  tableId: Id,
  columnKey: z.string(),
  ruleId: Id,
  versionNo: z.number().int(),
  status: z.enum(['building', 'ready', 'failed', 'signed_off']),
  counts: z.strictObject({ rows: z.number().int(), equal: z.number().int(), different: z.number().int(), errors: z.number().int() }),
  differences: z.array(
    z.strictObject({
      rowId: Id,
      stored: z.unknown(),
      computed: z.unknown(),
      difference: z.number().nullable(),
      suggestedCause: z.string().nullable(),
      note: z.string().nullable(),
    }),
  ),
  signedOffBy: Id.nullable(),
  signedOffAt: Ts.nullable(),
  createdAt: Ts,
});
export type CompareReportDTO = z.infer<typeof CompareReportDTOSchema>;
export const CompareRequestSchema = z.strictObject({ tableId: Id, columnKey: z.string() });
export type CompareRequest = z.infer<typeof CompareRequestSchema>;
export const CompareNoteRequestSchema = z.strictObject({ rowId: Id, note: z.string().trim().min(1).max(2000) });
export type CompareNoteRequest = z.infer<typeof CompareNoteRequestSchema>;

/** `key` is checked against `RULE_KEY_RE` by the service, so a malformed key answers 422 `invalid_key` (not `validation_failed`). */
export const RuleCreateRequestSchema = z.strictObject({
  key: z.string().min(1).max(100),
  name: z.string().trim().min(1).max(120),
  kind: RuleKindEnum,
  description: z.string().max(2000).optional(),
});
export type RuleCreateRequest = z.infer<typeof RuleCreateRequestSchema>;

/** `body` is unknown on purpose: autosave never fails on problems; `validateRule` reports them. */
export const RuleDraftSaveRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  inputs: z.record(z.string(), RuleInputDeclSchema),
  params: z.record(z.string(), RuleParamDeclSchema),
  body: z.unknown(),
  output: RuleOutputDeclSchema,
  tests: z.array(RuleTestSchema),
});
export type RuleDraftSaveRequest = z.infer<typeof RuleDraftSaveRequestSchema>;
export const RuleDraftSaveDTOSchema = z.strictObject({ draft: RuleVersionDTOSchema, problems: z.array(ProblemSchema) });
export type RuleDraftSaveDTO = z.infer<typeof RuleDraftSaveDTOSchema>;

export const TableRulesDTOSchema = z.strictObject({
  rules: z.array(
    z.strictObject({ key: KeySchema, versionNo: z.number().int(), effectiveFrom: IsoDate, definition: RuleDefinitionSchema }),
  ),
});
export type TableRulesDTO = { rules: { key: string; versionNo: number; effectiveFrom: string; definition: RuleDefinition }[] };
