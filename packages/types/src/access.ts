import { z } from 'zod';
import { ErrorCodeEnum } from './errors.ts';
import type { ErrorCode } from './errors.ts';

const TABLE_ACTION_LIST = ['view', 'create', 'edit', 'delete', 'comment', 'assign', 'export', 'manage'] as const;
export type TableAction = (typeof TABLE_ACTION_LIST)[number];
export const TableActionEnum = z.enum(TABLE_ACTION_LIST);

export type AccessLevel = 'hidden' | 'read' | 'edit';
export const AccessLevelEnum = z.enum(['hidden', 'read', 'edit']);

/**
 * The level as stored in `column_access` (CE-A3): `masked` sits between `hidden` and `read` (ranked in
 * `common/access/column-levels.ts`, the one rank table). It is never part of `EffectiveAccess.columns`, which keeps
 * the three levels above and reads a masked column as `hidden` so every check that only asks "is it hidden?" stays closed.
 */
export type ColumnAccessLevel = 'hidden' | 'masked' | 'read' | 'edit';
export const ColumnAccessLevelEnum = z.enum(['hidden', 'masked', 'read', 'edit']);

/** How a masked column renders (design ce-a3-masking.md §4); a closed list, no regex or user code. */
export const MaskSpecSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('full') }),
  z.strictObject({ kind: z.literal('last'), n: z.int().min(1).max(4).default(4) }),
  z.strictObject({ kind: z.literal('first_last'), a: z.int().min(0).max(4), b: z.int().min(0).max(4) }).refine((m) => m.a + m.b >= 1 && m.a + m.b <= 4, {
    message: 'Reveal at least 1 and at most 4 characters in total',
  }),
  z.strictObject({ kind: z.literal('email') }),
]);
export type MaskSpec = z.infer<typeof MaskSpecSchema>;

const MASK_CHAR = '•';
const MASK_WIDTH = 10;
const dots = (n: number): string => MASK_CHAR.repeat(n);

/**
 * CE-A3 (design ce-a3-masking.md §4): the masked rendering of one value. Every output is exactly 10 characters, so neither
 * the value's length nor its length class leaks. null/empty stays null (an empty cell is not secret). A value that is not
 * clearly longer than what the format reveals (`length < 2 × revealed`) renders as `full`. Counts code points, not UTF-16
 * units. Pure: the server calls it, the UI only renders the result.
 */
export function maskValue(spec: MaskSpec, value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  const chars = Array.from(value);
  const full = dots(MASK_WIDTH);
  switch (spec.kind) {
    case 'last': {
      return chars.length < 2 * spec.n ? full : dots(MASK_WIDTH - spec.n) + chars.slice(-spec.n).join('');
    }
    case 'first_last': {
      const revealed = spec.a + spec.b;
      if (chars.length < 2 * revealed) return full;
      return chars.slice(0, spec.a).join('') + dots(MASK_WIDTH - revealed) + (spec.b > 0 ? chars.slice(-spec.b).join('') : '');
    }
    case 'email':
      return chars.length < 2 ? full : chars[0]! + dots(MASK_WIDTH - 1);
    default:
      return full;
  }
}

export type JsonLogic = Record<string, unknown> | boolean;
export const JsonLogicSchema: z.ZodType<JsonLogic> = z.union([z.record(z.string(), z.unknown()), z.boolean()]);

const ScopesSchema = z.partialRecord(TableActionEnum, JsonLogicSchema.nullable());

export const TableAccessGrantSchema = z.object({
  id: z.string(),
  tableId: z.string(),
  roleKey: z.string(),
  actions: z.array(TableActionEnum),
  scopes: ScopesSchema,
});
export type TableAccessGrant = z.infer<typeof TableAccessGrantSchema>;
export const TableAccessGrantInputSchema = z.strictObject({ actions: z.array(TableActionEnum), scopes: ScopesSchema });
export type TableAccessGrantInput = z.infer<typeof TableAccessGrantInputSchema>;

export const ModuleAccessGrantSchema = z.object({
  id: z.string(),
  moduleId: z.string(),
  roleKey: z.string(),
  actions: z.array(TableActionEnum),
  scopes: ScopesSchema,
});
export type ModuleAccessGrant = z.infer<typeof ModuleAccessGrantSchema>;
export const ModuleAccessGrantInputSchema = z.strictObject({ actions: z.array(TableActionEnum), scopes: ScopesSchema });
export type ModuleAccessGrantInput = z.infer<typeof ModuleAccessGrantInputSchema>;

export const ColumnAccessSchema = z.object({ tableId: z.string(), columnId: z.string(), roleKey: z.string(), level: ColumnAccessLevelEnum });
export type ColumnAccess = z.infer<typeof ColumnAccessSchema>;
/** level null = inherit. `masked` (CE-A3) is accepted only on a maskable column (`mask_not_supported` otherwise). */
export const ColumnAccessInputSchema = z.strictObject({ columnId: z.string(), roleKey: z.string(), level: ColumnAccessLevelEnum.nullable() });
export type ColumnAccessInput = z.infer<typeof ColumnAccessInputSchema>;

export const WorkflowAccessSchema = z.object({
  workflowId: z.string(),
  roleKey: z.string(),
  canStart: z.boolean(),
  startCondition: JsonLogicSchema.nullable(),
  canViewRuns: z.boolean(),
  canDesign: z.boolean(),
  canPublish: z.boolean(),
});
export type WorkflowAccess = z.infer<typeof WorkflowAccessSchema>;
export const WorkflowAccessInputSchema = z.strictObject({
  canStart: z.boolean(),
  startCondition: JsonLogicSchema.nullable(),
  canViewRuns: z.boolean(),
  canDesign: z.boolean(),
  canPublish: z.boolean(),
});
export type WorkflowAccessInput = z.infer<typeof WorkflowAccessInputSchema>;

const transitionAccessShape = {
  allowedRoles: z.array(z.string()),
  condition: JsonLogicSchema.nullable(),
  /** SP-CB-06: a hub limit no role's row scope and no edit of `condition` lifts; owner and admin are held to it too. */
  hubScope: JsonLogicSchema.nullable(),
  requireAssignee: z.boolean(),
  fourEyes: z.object({ notActorOf: z.string() }).nullable(),
  escalateAfterHours: z.number().nullable(),
  escalationRoles: z.array(z.string()),
};
export const TransitionAccessSchema = z.object(transitionAccessShape);
export type TransitionAccess = z.infer<typeof TransitionAccessSchema>;
export const TransitionAccessInputSchema = z.strictObject({
  ...transitionAccessShape,
  fourEyes: z.strictObject({ notActorOf: z.string() }).nullable(),
  /** Absent keeps the scope the transition has; `null` clears it (an admin only). */
  hubScope: JsonLogicSchema.nullable().optional(),
});
export type TransitionAccessInput = z.infer<typeof TransitionAccessInputSchema>;

export const StateColumnLockSchema = z.object({
  workflowId: z.string(),
  stateKey: z.string(),
  columnId: z.string(),
  level: z.enum(['read', 'hidden']),
});
export type StateColumnLock = z.infer<typeof StateColumnLockSchema>;
export const StateColumnLockInputSchema = z.strictObject({ stateKey: z.string(), columnId: z.string(), level: z.enum(['read', 'hidden']) });
export type StateColumnLockInput = z.infer<typeof StateColumnLockInputSchema>;

const effectiveAccessShape = {
  tableId: z.string(),
  actions: z.array(TableActionEnum),
  columns: z.record(z.string(), AccessLevelEnum),
  /** Columns the subject sees masked (key → format). Absent = none. A masked column is `hidden` in `columns`; only paths that render masks read this. */
  maskedColumns: z.record(z.string(), MaskSpecSchema).optional(),
  transitions: z.record(z.string() /* workflowId */, z.array(z.object({ key: z.string(), condition: JsonLogicSchema.nullable() }))),
  /** ids of this table's bound workflows the subject may start (can_start; start_condition is checked at start) */
  startable: z.array(z.string()),
  canManage: z.boolean(),
};
export const EffectiveAccessSchema = z.object(effectiveAccessShape);
export type EffectiveAccess = z.infer<typeof EffectiveAccessSchema>;

/** Client-safe: no predicates. */
export const MyAccessDTOSchema = z.object({
  ...effectiveAccessShape,
  /** rules are never sent to the client: only whether a transition has one */
  transitions: z.record(z.string() /* workflowId */, z.array(z.object({ key: z.string(), hasCondition: z.boolean() }))),
  scoped: z.partialRecord(TableActionEnum, z.boolean()),
});
export type MyAccessDTO = z.infer<typeof MyAccessDTOSchema>;

/**
 * Server-side. sql references the generated table aliased "r" ("r"."c_<uuid>", "r"."id", "r"."created_by");
 * placeholders $1…$n local to the predicate; link traversal is a correlated subquery inside sql; params may hold
 * ActorParam markers until bindActor (effectiveAccess returns bound predicates); embed only via predicateSql.
 */
export interface SqlPredicate {
  sql: string;
  params: unknown[];
}

/** Server-side. rowPredicate null = all rows. */
export interface ResolvedAccess extends EffectiveAccess {
  rowPredicate: Partial<Record<TableAction, SqlPredicate | null>>;
}

export const TableAccessDTOSchema = z.object({
  grants: z.array(TableAccessGrantSchema),
  columns: z.array(ColumnAccessSchema),
  inherited: z.array(ModuleAccessGrantSchema),
});
export type TableAccessDTO = z.infer<typeof TableAccessDTOSchema>;

export const WorkflowAccessDTOSchema = z.object({ grants: z.array(WorkflowAccessSchema), stateLocks: z.array(StateColumnLockSchema) });
export type WorkflowAccessDTO = z.infer<typeof WorkflowAccessDTOSchema>;

export type ViewAsSubject = { roleKey: string } | { userId: string };
export const ViewAsSubjectSchema = z.union([z.strictObject({ roleKey: z.string() }), z.strictObject({ userId: z.string() })]);

export const ExplainRequestSchema = z.strictObject({ rowId: z.string().optional(), as: ViewAsSubjectSchema });
export type ExplainRequest = z.infer<typeof ExplainRequestSchema>;

export const ExplainResultSchema = z.object({
  access: EffectiveAccessSchema,
  reasons: z.array(
    z.object({ subject: z.enum(['action', 'column', 'transition']), key: z.string(), allowed: z.boolean(), because: z.string() }),
  ),
});
export type ExplainResult = z.infer<typeof ExplainResultSchema>;

export const AccessCheckSchema = z.object({
  ok: z.boolean(),
  code: ErrorCodeEnum.optional(),
  message: z.string().optional(),
});
export interface AccessCheck {
  ok: boolean;
  code?: ErrorCode;
  message?: string;
}

/** SP1-08c: every module, table and workflow grant of a workspace in one read (the access overview). Same rows as the per-object access reads. */
export const AccessOverviewDTOSchema = z.object({
  moduleGrants: z.array(ModuleAccessGrantSchema),
  tableGrants: z.array(TableAccessGrantSchema),
  workflowGrants: z.array(WorkflowAccessSchema),
  /** The transitions of each published workflow version that carry a hub scope (SP-CB-06), by key only: the rule itself stays on the workflow's access screen. */
  hubScopes: z.array(z.object({ workflowId: z.string(), transitionKey: z.string() })),
});
export type AccessOverviewDTO = z.infer<typeof AccessOverviewDTOSchema>;
