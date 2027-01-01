import { z } from 'zod';
import { RowValuesInputSchema } from './cells.ts';

// CE-M1 (docs/architecture/design/ce-m1-m2-import-mode.md): import mode. Request shapes of the migration API. There is no `origin` field
// anywhere: the migration origin is never named by a request.

export const MIGRATION_BATCH_MAX_ROWS = 1000;
export const MIGRATION_WINDOW_MAX_HOURS = 168;

export const OpenMigrationWindowRequestSchema = z.object({ hours: z.number().int().min(1).max(MIGRATION_WINDOW_MAX_HOURS) }).strict();
export type OpenMigrationWindowRequest = z.infer<typeof OpenMigrationWindowRequestSchema>;

export const MigrationWindowDTOSchema = z.object({ id: z.string(), openedAt: z.string(), expiresAt: z.string() });
export type MigrationWindowDTO = z.infer<typeof MigrationWindowDTOSchema>;

/** The deployment of the key's own workspace that was started last (`null` before the first one): the id and the workspace id, nothing else. */
export const MigrationCurrentDeploymentDTOSchema = z.strictObject({ workspaceId: z.string(), deploymentId: z.string().nullable() });
export type MigrationCurrentDeploymentDTO = z.infer<typeof MigrationCurrentDeploymentDTOSchema>;

// ---- read surface: aggregates and ids of the key's own workspace, never a row body (docs/reference/features/migration-import.md, "Read surface") ----

/** Ids one `POST migration/legacy-ids` call may name. */
export const MIGRATION_READ_MAX_IDS = 5000;
/** The longest string an `eq` count may compare. */
export const MIGRATION_READ_MAX_VALUE = 200;

// no NUL byte: Postgres text cannot hold one. The messages never repeat the input.
const noNul = (s: z.ZodString) => s.regex(/^[^\u0000]*$/, 'must not contain a NUL byte');
/** A table of the key's workspace: its id or its key. */
const readTable = noNul(z.string().min(1).max(200));
/** A column of that table: its key. */
const readColumn = noNul(z.string().min(1).max(200));

/**
 * `POST migration/count`: the rows of one table, optionally those where one column is null, not null or equal to a value. `op` defaults to `eq` when a
 * value is given; `eq` needs a value, `null` and `not_null` take none.
 */
export const MigrationCountRequestSchema = z.strictObject({
  table: readTable,
  where: z
    .strictObject({
      column: readColumn,
      op: z.enum(['eq', 'null', 'not_null']).optional(),
      value: z.union([noNul(z.string().max(MIGRATION_READ_MAX_VALUE)), z.number().finite(), z.boolean()]).optional(),
    })
    .refine((w) => ((w.op ?? (w.value === undefined ? undefined : 'eq')) === 'eq' ? w.value !== undefined : w.op !== undefined && w.value === undefined), {
      message: 'eq needs a value; null and not_null take none',
      path: ['value'],
    })
    .optional(),
});
export type MigrationCountRequest = z.infer<typeof MigrationCountRequestSchema>;

/** `POST migration/count-not-null` and `POST migration/distinct-count`: one table and one of its columns. */
export const MigrationColumnCountRequestSchema = z.strictObject({ table: readTable, column: readColumn });
export type MigrationColumnCountRequest = z.infer<typeof MigrationColumnCountRequestSchema>;

/** The answer of every count route: a non-negative integer, with the workspace and the resolved table id. */
export const MigrationCountResultSchema = z.strictObject({ workspaceId: z.string(), tableId: z.string(), count: z.number().int().min(0) });
export type MigrationCountResult = z.infer<typeof MigrationCountResultSchema>;

/**
 * `POST migration/legacy-ids`: which rows of a table the old system's ids became (1 to 5000 ids of one source; a repeated id is answered once). Without
 * `source`, the table's one legacy source is used; a table with none or with several answers `400 source_required`.
 */
export const MigrationLegacyIdsRequestSchema = z.strictObject({
  table: readTable,
  source: noNul(z.string().min(1).max(200)).optional(),
  ids: z.array(noNul(z.string().min(1).max(200))).min(1).max(MIGRATION_READ_MAX_IDS),
});
export type MigrationLegacyIdsRequest = z.infer<typeof MigrationLegacyIdsRequestSchema>;

/** `map`: legacy id to row id, for the ids that were imported; `missing`: the others, in request order. */
export const MigrationLegacyIdsResultSchema = z.strictObject({ map: z.record(z.string(), z.string()), missing: z.array(z.string()) });
export type MigrationLegacyIdsResult = z.infer<typeof MigrationLegacyIdsResultSchema>;

/** `GET migration/workflows`: the workspace's workflows by id and key; `family` is the key of the table the workflow is attached to (`null` when none). */
export const MigrationWorkflowSchema = z.strictObject({ id: z.string(), key: z.string(), family: z.string().nullable() });
export type MigrationWorkflow = z.infer<typeof MigrationWorkflowSchema>;
export const MigrationWorkflowsResultSchema = z.strictObject({ items: z.array(MigrationWorkflowSchema) });
export type MigrationWorkflowsResult = z.infer<typeof MigrationWorkflowsResultSchema>;

/**
 * `POST migration/run-counts`: the runs of one workflow of the key's workspace (its id or its key), of every status, by current state; with
 * `state` (a state key of that workflow), the runs in that state only.
 */
export const MigrationRunCountsRequestSchema = z.strictObject({
  workflow: noNul(z.string().min(1).max(200)),
  state: noNul(z.string().min(1).max(200)).optional(),
});
export type MigrationRunCountsRequest = z.infer<typeof MigrationRunCountsRequestSchema>;

/**
 * The runs of the workflow: `count`, and without `state` in the request, `byState` (state key to runs; every state of the workflow's published,
 * or else latest, version, with 0 when no run is in it, and every other state key a run is in), whose counts add up to `count`.
 */
export const MigrationRunCountsResultSchema = z.strictObject({
  workspaceId: z.string(),
  workflowId: z.string(),
  count: z.number().int().min(0),
  byState: z.record(z.string(), z.number().int().min(0)).optional(),
});
export type MigrationRunCountsResult = z.infer<typeof MigrationRunCountsResultSchema>;

export const OpenMigrationBatchRequestSchema = z
  .object({ key: z.string().trim().min(1).max(200), kind: z.enum(['rows', 'runs', 'history', 'ledger', 'members']), tableId: z.string().uuid().optional(), source: z.string().trim().min(1).max(200) })
  .strict()
  // a ledger or members batch belongs to the workspace, every other kind to one table
  .refine((b) => (b.kind === 'ledger' || b.kind === 'members') === (b.tableId === undefined), { message: 'tableId is required for a rows, runs or history batch and not allowed for a ledger or members batch', path: ['tableId'] });
export type OpenMigrationBatchRequest = z.infer<typeof OpenMigrationBatchRequestSchema>;

export const MigrationBatchDTOSchema = z.object({
  id: z.string(),
  key: z.string(),
  kind: z.string(),
  tableId: z.string().nullable(),
  source: z.string(),
  status: z.enum(['open', 'closed']),
  inserted: z.number(),
  updated: z.number(),
  unchanged: z.number(),
});
export type MigrationBatchDTO = z.infer<typeof MigrationBatchDTOSchema>;

/** (CE-M4) The row's identity in the system it came from; unique per table and source, and fixed once recorded. */
// no NUL byte: Postgres text cannot hold one, so it would be a 500 instead of a 422
const legacyPart = z.string().min(1).max(200).regex(/^[^\u0000]*$/, 'must not contain a NUL byte');
export const MigrationLegacyRefSchema = z.object({ source: legacyPart, id: legacyPart }).strict();
export type MigrationLegacyRef = z.infer<typeof MigrationLegacyRefSchema>;

/** (CE-M4) `GET /v1/tables/:id/rows/by-legacy-id?source=&id=`: find the row an old system's row became. Matched on the exact bytes of both parts. */
export const LegacyRowQuerySchema = z.object({ source: legacyPart, id: legacyPart }).strict();
export type LegacyRowQuery = z.infer<typeof LegacyRowQuerySchema>;

/** `id` is required: a retry after a lost response is then an upsert of the same row, never a second one. */
export const MigrationRowsRequestSchema = z
  .object({
    rows: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            values: RowValuesInputSchema,
            legacy: MigrationLegacyRefSchema.optional(),
            /** (CE-M4b) When the row was created in the old system. Insert only; refused if in the future or before 1970. `updated_at` and history keep real time. */
            createdAt: z.string().datetime({ offset: true }).optional(),
          })
          .strict(),
      ).min(1).max(MIGRATION_BATCH_MAX_ROWS),
  })
  .strict();
export type MigrationRowsRequest = z.infer<typeof MigrationRowsRequestSchema>;

export const MigrationRowsResultSchema = z.object({ inserted: z.number(), updated: z.number(), unchanged: z.number() });
export type MigrationRowsResult = z.infer<typeof MigrationRowsResultSchema>;

// ---- MIG1-T1: bulk rows (docs/reference/features/migration-import.md, "Bulk rows") ---------------------------------------------------

/** Rows one bulk call may carry. The single-row path keeps `MIGRATION_BATCH_MAX_ROWS`. */
export const MIGRATION_BULK_MAX_ROWS = 5000;

/** The same row shape as `MigrationRowsRequestSchema`, up to 5000 rows. A refused row does not stop the others. */
export const MigrationBulkRowsRequestSchema = z
  .object({
    rows: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            values: RowValuesInputSchema,
            legacy: MigrationLegacyRefSchema.optional(),
            createdAt: z.string().datetime({ offset: true }).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(MIGRATION_BULK_MAX_ROWS),
  })
  .strict();
export type MigrationBulkRowsRequest = z.infer<typeof MigrationBulkRowsRequestSchema>;

/** One entry per request row, in request order. `reason` (refused rows only) is a code such as `user_modified` or `invalid_values`, never a value. */
export const MigrationBulkRowsResultSchema = z.object({
  results: z.array(z.object({ id: z.string(), status: z.enum(['inserted', 'updated', 'unchanged', 'refused']), reason: z.string().optional() })),
  inserted: z.number(),
  updated: z.number(),
  unchanged: z.number(),
  refused: z.number(),
});
export type MigrationBulkRowsResult = z.infer<typeof MigrationBulkRowsResultSchema>;

// ---- CE-M2: adopting runs (docs/architecture/design/ce-m1-m2-import-mode.md section 5) ---------------------------------------------------

export const MIGRATION_RUNS_MAX_ITEMS = 200;
export const MIGRATION_TIMER_POLICIES = ['from_original_start', 'from_adoption', 'none'] as const;

/** A person who performed a transition in the old system; written as a `migrated` history entry so four-eyes still holds. */
export const MigrationPriorActorSchema = z.object({ transitionKey: z.string().min(1).max(200), userId: z.guid() }).strict();
export type MigrationPriorActor = z.infer<typeof MigrationPriorActorSchema>;

/** What to do with a timer that was already due in the old system: `fire` (clamp to now, the default) or `hold` (no timer, flag the run overdue). */
export const MIGRATION_OVERDUE_POLICIES = ['fire', 'hold'] as const;

export const MigrationRunItemSchema = z
  .object({
    workflowId: z.string().uuid(),
    rowId: z.string().uuid(),
    stateKey: z.string().min(1).max(200),
    startedAt: z.string().datetime({ offset: true }),
    /** When the current state was entered; defaults to `startedAt`. Send it when known: it sets the timers' clock. */
    stateEnteredAt: z.string().datetime({ offset: true }).optional(),
    versionNo: z.number().int().min(1).optional(),
    context: z.record(z.string(), z.unknown()).optional(),
    priorActors: z.array(MigrationPriorActorSchema).max(50).optional(),
    assignees: z.array(z.guid()).max(50).optional(),
    overduePolicy: z.enum(MIGRATION_OVERDUE_POLICIES).default('fire'),
  })
  .strict();
export type MigrationRunItem = z.infer<typeof MigrationRunItemSchema>;

export const MigrationRunsRequestSchema = z
  .object({
    items: z.array(MigrationRunItemSchema).min(1).max(MIGRATION_RUNS_MAX_ITEMS),
    timerPolicy: z.enum(MIGRATION_TIMER_POLICIES).default('from_original_start'),
  })
  .strict();
export type MigrationRunsRequest = z.infer<typeof MigrationRunsRequestSchema>;

/** `adopted` runs were created by this call; `unchanged` ones were already adopted in the same state (a re-run); `moved` ones were adopted in another state and now are in this one (MIG1-T3). */
export const MigrationRunsResultSchema = z.object({ adopted: z.number(), unchanged: z.number(), moved: z.number() });
export type MigrationRunsResult = z.infer<typeof MigrationRunsResultSchema>;

// ---- MIG1-T2: bulk run adoption (docs/reference/features/migration-import.md, "Bulk runs") --------------------------------------------

/** Items one bulk runs call may carry. The single route keeps `MIGRATION_RUNS_MAX_ITEMS`. */
export const MIGRATION_BULK_RUNS_MAX_ITEMS = 5000;

/** The same items and timer policy as `MigrationRunsRequestSchema`, up to 5000 items. A refused item does not stop the others. */
export const MigrationBulkRunsRequestSchema = z
  .object({
    items: z.array(MigrationRunItemSchema).min(1).max(MIGRATION_BULK_RUNS_MAX_ITEMS),
    timerPolicy: z.enum(MIGRATION_TIMER_POLICIES).default('from_original_start'),
  })
  .strict();
export type MigrationBulkRunsRequest = z.infer<typeof MigrationBulkRunsRequestSchema>;

/** One entry per request item, in request order. `reason` (refused items only) is a code such as `live_run` or `unknown_state`, never a value. */
export const MigrationBulkRunsResultSchema = z.object({
  results: z.array(z.object({ rowId: z.string(), status: z.enum(['adopted', 'moved', 'unchanged', 'refused']), reason: z.string().optional() })),
  adopted: z.number(),
  moved: z.number(),
  unchanged: z.number(),
  refused: z.number(),
});
export type MigrationBulkRunsResult = z.infer<typeof MigrationBulkRunsResultSchema>;

// ---- CE-M3: history import (docs/architecture/design/ce-m3-history-import.md) -----------------------------------------------------------

export const MIGRATION_HISTORY_MAX_ENTRIES = 500;
/** Entries one `history` batch may take in total (inserted + unchanged), across its calls. */
export const MIGRATION_HISTORY_BATCH_MAX_ENTRIES = 5000;

const entryKey = z.string().min(1).max(200).regex(/^[^\u0000]*$/, 'must not contain a NUL byte');
const at = z.string().datetime({ offset: true });

/** One step of an adopted run's old path. `key` is the importer's own id of the entry (unique within the run): it makes a retry harmless. */
export const MigrationRunHistoryEntrySchema = z
  .object({
    key: entryKey,
    at,
    toStateKey: z.string().min(1).max(200),
    fromStateKey: z.string().min(1).max(200).optional(),
    transitionKey: z.string().min(1).max(200).optional(),
    actorUserId: z.guid().optional(),
  })
  .strict();
export type MigrationRunHistoryEntry = z.infer<typeof MigrationRunHistoryEntrySchema>;

/** One past edit of an imported row: `changes` names columns by key, each with the value before and after. */
export const MigrationRowHistoryEntrySchema = z
  .object({
    key: entryKey,
    at,
    changes: z.record(z.string().min(1).max(200), z.object({ from: z.unknown().optional(), to: z.unknown().optional() }).strict()),
    actorUserId: z.guid().optional(),
  })
  .strict()
  .refine((e) => Object.keys(e.changes).length > 0, { message: 'changes must name at least one column' });
export type MigrationRowHistoryEntry = z.infer<typeof MigrationRowHistoryEntrySchema>;

export const MigrationHistoryRequestSchema = z
  .object({
    runs: z.array(z.object({ workflowId: z.string().uuid(), rowId: z.string().uuid(), entries: z.array(MigrationRunHistoryEntrySchema).min(1) }).strict()).optional(),
    rows: z.array(z.object({ rowId: z.string().uuid(), entries: z.array(MigrationRowHistoryEntrySchema).min(1) }).strict()).optional(),
  })
  .strict()
  .refine((r) => (r.runs?.length ?? 0) + (r.rows?.length ?? 0) > 0, { message: 'send runs, rows or both' })
  .refine(
    (r) => (r.runs ?? []).reduce((n, x) => n + x.entries.length, 0) + (r.rows ?? []).reduce((n, x) => n + x.entries.length, 0) <= MIGRATION_HISTORY_MAX_ENTRIES,
    { message: `at most ${MIGRATION_HISTORY_MAX_ENTRIES} entries per call` },
  );
export type MigrationHistoryRequest = z.infer<typeof MigrationHistoryRequestSchema>;

export const MigrationHistoryResultSchema = z.object({ inserted: z.number(), unchanged: z.number() });
export type MigrationHistoryResult = z.infer<typeof MigrationHistoryResultSchema>;

// ---- CE-L2: ledger history (docs/reference/features/migration-import.md, "Ledger history") ------------------------------------------------

export const MIGRATION_LEDGER_MAX_ENTRIES = 500;
export const MIGRATION_LEDGER_BATCH_MAX_ENTRIES = 5000;

const ledgerText = z.string().min(1).max(200).regex(/^[^\u0000]*$/, 'must not contain a NUL byte');

/** One imported historical ledger entry. `key` is the caller's stable id of it (the ledger key is `hist:{key}`), so a retry never doubles it. */
export const MigrationLedgerEntrySchema = z
  .object({
    key: ledgerText,
    effectiveAt: z.string().datetime({ offset: true }),
    lines: z
      .array(z.object({ account: ledgerText, bucket: z.string().min(1).max(64), amountMinor: z.string().min(1).max(25), currency: z.string().length(3).optional() }).strict())
      .min(2)
      .max(200),
    reason: z.string().min(1).max(2000).optional(),
    source: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type MigrationLedgerEntry = z.infer<typeof MigrationLedgerEntrySchema>;

export const MigrationLedgerRequestSchema = z.object({ entries: z.array(MigrationLedgerEntrySchema).min(1).max(MIGRATION_LEDGER_MAX_ENTRIES) }).strict();
export type MigrationLedgerRequest = z.infer<typeof MigrationLedgerRequestSchema>;

export const MigrationLedgerResultSchema = z.object({ inserted: z.number(), unchanged: z.number() });
export type MigrationLedgerResult = z.infer<typeof MigrationLedgerResultSchema>;

/** Rows in one members request. */
export const MIGRATION_MEMBERS_MAX_ROWS = 1000;

/**
 * One person of the source's staff. `key` is the caller's opaque id (never the phone); `phone` is optional and checked per row, so a
 * missing or bad phone refuses that row and never the request; `email` is only a pending-invitation refusal signal and is never stored.
 */
export const MigrationMemberRowSchema = z
  .object({
    key: z.string().min(1).max(200),
    phone: z.string().max(40).optional(),
    name: z.string().max(200).optional(),
    email: z.string().max(320).optional(),
    role: z.string().max(40).optional(),
    roleKeys: z.array(z.string().max(60)).max(50).optional(),
    attributes: z.record(z.string(), z.unknown()).optional(),
    status: z.enum(['active', 'suspended']).optional(),
  })
  .strict();
export type MigrationMemberRow = z.infer<typeof MigrationMemberRowSchema>;

export const MigrationMembersRequestSchema = z.object({ rows: z.array(MigrationMemberRowSchema).min(1).max(MIGRATION_MEMBERS_MAX_ROWS) }).strict();
export type MigrationMembersRequest = z.infer<typeof MigrationMembersRequestSchema>;

export const MIGRATION_MEMBER_REASONS = [
  'invalid_phone',
  'key_is_phone',
  'owner_or_admin_refused',
  'unknown_role',
  'unmask_role_refused',
  'bad_attributes',
  'member_attribute_in_first_pass',
  'legacy_id_conflict',
  'person_already_keyed',
  'user_conflict',
  'no_phone',
  'existing_privileged_member',
  'existing_member_not_migrated',
  'removed_by_owner',
  'pending_invitation',
  'changed_since_migration',
  'duplicate_key_in_request',
  'internal',
] as const;
export type MigrationMemberReason = (typeof MIGRATION_MEMBER_REASONS)[number];

export const MigrationMembersResultSchema = z.object({
  results: z.array(z.object({ key: z.string(), status: z.enum(['inserted', 'updated', 'unchanged', 'refused']), reason: z.enum(MIGRATION_MEMBER_REASONS).optional() })),
  inserted: z.number(),
  updated: z.number(),
  unchanged: z.number(),
  refused: z.number(),
});
export type MigrationMembersResult = z.infer<typeof MigrationMembersResultSchema>;

// ---- MIG1-T4: the overdue queue and the timer restart -----------------------------------------------------------------------------------

export const MIGRATION_OVERDUE_LIST_MAX = 200;

export const MigrationOverdueQuerySchema = z
  .object({
    workflowId: z.string().uuid().optional(),
    tableId: z.string().uuid().optional(),
    minAgeHours: z.coerce.number().min(0).max(100_000).optional(),
    cursor: z.string().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(MIGRATION_OVERDUE_LIST_MAX).default(50),
  })
  .strict();
export type MigrationOverdueQuery = z.infer<typeof MigrationOverdueQuerySchema>;

export const MigrationOverdueItemSchema = z.object({
  runId: z.string().uuid(),
  rowId: z.string().uuid(),
  workflowId: z.string().uuid(),
  tableId: z.string().uuid(),
  stateKey: z.string(),
  overdueSince: z.string(),
});
export type MigrationOverdueItem = z.infer<typeof MigrationOverdueItemSchema>;

export const MigrationOverduePageSchema = z.object({ items: z.array(MigrationOverdueItemSchema), cursor: z.string().nullable() });
export type MigrationOverduePage = z.infer<typeof MigrationOverduePageSchema>;

export const MigrationRestartTimersResultSchema = z.object({ runId: z.string().uuid(), timers: z.number().int() });
export type MigrationRestartTimersResult = z.infer<typeof MigrationRestartTimersResultSchema>;
