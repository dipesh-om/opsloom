import { z } from 'zod';
import { COLUMN_TYPES } from './column-types/registry.ts';
import { COLUMN_KEY_RE, ColumnTypeEnum } from './columns.ts';
import { KEY_RE } from './physical-keys.ts';
import type { FilterOp } from './query/filter-ops.ts';
import { filterValueOk } from './query/filter-values.ts';
import { FilterItemListSchema, LIMITS, RelativeDateEnum } from './query/filters.ts';

// Reports (Track AN, spec 2026-10-03-analytics-reporting-design.md §5.1, §9, §11). The definition is the key form the
// API takes and returns; the server stores the id form (§5.3). Checks that need table metadata (column types, hop
// depth, forward-only links, view access) live on the server (`resolveDefinition`); the checks here are structural.

/** A report key (not a dimension or measure key): single underscores only, so `__` can separate generated suffixes. */
export const REPORT_KEY_RE = /^(?=.{2,40}$)[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

/** Spec §11.3 (new unless noted). Counts and caps; times are milliseconds unless the name says otherwise. */
export const REPORT_LIMITS = Object.freeze({
  keyMin: 2,
  keyMax: 40, // report, dimension, measure and join alias keys
  maxReportsPerWorkspace: 50,
  maxDimensions: 8,
  maxMeasures: 20,
  maxHops: 3,
  maxJoins: 5,
  windowDaysMin: 1,
  windowDaysMax: 400,
  divideByMax: 86_400,
  maxAtTimeDimensions: 2, // phase 2 (§5.5)
  maxRows: 5_000_000, // planner estimate, checked at build and before every refresh
  maxExtraIndexes: 3,
  refreshTimeoutMs: 600_000,
  concurrentRefreshesPerWorkspace: 1,
  concurrentRefreshesPerBox: 2,
  scheduleMinIntervalMinutes: 15,
  manualRefreshPerReportPerMinute: 1,
  manualRefreshPerWorkspacePerHour: 20,
  debounceSecondsMin: 60,
  debounceSecondsMax: 3600,
  debounceSecondsDefault: 300,
  changeRefreshMinGapMinutes: 5,
  rollupMaxGroups: 10_000,
  previewRows: 200,
  previewTimeoutMs: 15_000,
  readTimeoutMs: LIMITS.statementTimeoutMs,
  pageSizeDefault: 100,
  pageSizeMax: 500,
  maxSortKeys: LIMITS.maxSortKeys,
  refreshLogKept: 100,
  kMinMin: 2,
  kMinMax: 100,
  /** The default workspace floor for a hidden-measure override's k (`settings.reports.kMinFloor`, k_min design note §8); lowering below the floor, or `null`, needs an owner or admin. */
  kMinFloor: 5,
  trackedColumnsPerTable: 10, // phase 2
});

/** Job kinds on `wb_maintenance` (registered in apps/server `queues.ts` by the ReportsModule, Task 19). */
export const REPORT_JOB_KINDS = ['build_report', 'refresh_report', 'requeue_blanked_reports'] as const;
export type ReportJobKind = (typeof REPORT_JOB_KINDS)[number];
export const ReportJobKindEnum = z.enum(REPORT_JOB_KINDS);

const reserved = (kind: string, key: string) => `The ${kind} "${key}" is reserved; choose another.`;

// Dimension, measure and join-alias keys: COLUMN_KEY_RE, at most 40 characters, no `__` (generated helper columns).
const ReportItemKeySchema = z
  .string()
  .regex(COLUMN_KEY_RE)
  .max(REPORT_LIMITS.keyMax)
  .refine((k) => !k.includes('__'), { message: 'A key never contains "__" (reserved for generated columns).' });

const JoinAliasSchema = ReportItemKeySchema.refine((k) => k !== 'source' && k !== 'state', { message: reserved('alias', 'source" and "state') });

/** "col" (source) | "<join alias>.col" | "state.key" | "state.day" | "state.seconds". */
const COLUMN_REF_RE = /^[a-z][a-z0-9_]{0,62}(\.[a-z][a-z0-9_]{0,62})?$/;
export const ReportColumnRefSchema = z.string().regex(COLUMN_REF_RE);
export type ReportColumnRef = z.infer<typeof ReportColumnRefSchema>;

const LabelSchema = z.string().trim().min(1).max(120);

export const ReportSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('table'), table: z.string().regex(KEY_RE) }),
  z.strictObject({
    kind: z.literal('state_time'),
    table: z.string().regex(KEY_RE),
    statusColumn: z.string().regex(COLUMN_KEY_RE),
    windowDays: z.number().int().min(REPORT_LIMITS.windowDaysMin).max(REPORT_LIMITS.windowDaysMax),
  }),
]);
export type ReportSource = z.infer<typeof ReportSourceSchema>;

export const ReportJoinSchema = z.union([
  z.strictObject({ as: JoinAliasSchema, from: z.string().min(1), link: z.string().regex(COLUMN_KEY_RE) }), // from = 'source' | an earlier alias
  z.strictObject({ as: JoinAliasSchema, dimension: ReportItemKeySchema }), // phase 2: the target of an at-time link dimension (§5.5)
]);
export type ReportJoin = z.infer<typeof ReportJoinSchema>;

export const ReportBucketEnum = z.enum(['day', 'week', 'month', 'quarter', 'year']);
export type ReportBucket = z.infer<typeof ReportBucketEnum>;

export const ReportDimensionSchema = z
  .strictObject({
    key: ReportItemKeySchema,
    label: LabelSchema,
    ref: ReportColumnRefSchema,
    bucket: ReportBucketEnum.optional(), // date and datetime columns only; in IST
    scope: z.boolean().optional(), // a scope dimension (§8.3)
    at: z.enum(['current', 'at_time']).optional(), // phase 2 (§5.5); default 'current'
  })
  .refine((d) => !(d.scope && d.bucket), { message: 'A scope dimension cannot be bucketed.', path: ['scope'] });
export type ReportDimension = z.infer<typeof ReportDimensionSchema>;

const WhereSchema = FilterItemListSchema;
const DivideBySchema = z.number().int().min(1).max(REPORT_LIMITS.divideByMax);

export const ReportMeasureSchema = z.union([
  z.strictObject({ key: ReportItemKeySchema, label: LabelSchema, fn: z.literal('count'), ref: ReportColumnRefSchema.optional(), where: WhereSchema.optional() }),
  z.strictObject({
    key: ReportItemKeySchema,
    label: LabelSchema,
    fn: z.enum(['sum', 'avg', 'min', 'max']),
    ref: ReportColumnRefSchema,
    where: WhereSchema.optional(),
    divideBy: DivideBySchema.optional(),
  }),
  z.strictObject({ key: ReportItemKeySchema, label: LabelSchema, fn: z.literal('distinct'), ref: ReportColumnRefSchema, where: WhereSchema.optional() }),
  // percent, ratio: two earlier measures (checked on the definition)
  z.strictObject({ key: ReportItemKeySchema, label: LabelSchema, fn: z.literal('percent'), numerator: ReportItemKeySchema, denominator: ReportItemKeySchema }),
  // percent, share of the group's rows
  z.strictObject({ key: ReportItemKeySchema, label: LabelSchema, fn: z.literal('percent'), where: WhereSchema.min(1) }),
]);
export type ReportMeasure = z.infer<typeof ReportMeasureSchema>;

export const ReportDisplaySchema = z.strictObject({
  chart: z.enum(['line', 'bar', 'none']).optional(),
  x: z.string().optional(),
  series: z.string().optional(),
  y: z.array(z.string()).optional(),
  groupBy: z.array(z.string()).max(REPORT_LIMITS.maxDimensions).optional(), // a saved pivot: the rows request refuses more keys than a report has dimensions
});
export type ReportDisplay = z.infer<typeof ReportDisplaySchema>;

export const ReportDefinitionSchema = z
  .strictObject({
    version: z.literal(1),
    source: ReportSourceSchema,
    joins: z.array(ReportJoinSchema).max(REPORT_LIMITS.maxJoins),
    atTimeOf: ReportColumnRefSchema.optional(), // phase 2, table sources only
    filters: FilterItemListSchema,
    dimensions: z.array(ReportDimensionSchema).max(REPORT_LIMITS.maxDimensions),
    measures: z.array(ReportMeasureSchema).min(1).max(REPORT_LIMITS.maxMeasures),
    display: ReportDisplaySchema.optional(),
  })
  .superRefine((def, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const aliases = new Set<string>();
    def.joins.forEach((j, i) => {
      if (aliases.has(j.as)) issue(['joins', i, 'as'], `Duplicate join alias "${j.as}".`);
      if ('from' in j && j.from !== 'source' && !aliases.has(j.from)) issue(['joins', i, 'from'], `"${j.from}" is not "source" or an earlier join alias.`);
      aliases.add(j.as);
    });
    const keys = new Set<string>();
    [...def.dimensions.map((d, i) => ['dimensions', i, d.key] as const), ...def.measures.map((m, i) => ['measures', i, m.key] as const)].forEach(([a, i, key]) => {
      if (keys.has(key)) issue([a, i, 'key'], `Duplicate key "${key}": dimension and measure keys are unique within a report.`);
      keys.add(key);
    });
    // the saved grouping is sent to the rows endpoint as is: refuse here what it would refuse there
    const dimKeys = new Set(def.dimensions.map((d) => d.key));
    const grouped = new Set<string>();
    def.display?.groupBy?.forEach((k, i) => {
      if (!dimKeys.has(k)) issue(['display', 'groupBy', i], `"${k}" is not a dimension of this report.`);
      else if (grouped.has(k)) issue(['display', 'groupBy', i], `"${k}" is grouped twice.`);
      grouped.add(k);
    });
    const earlier = new Map<string, string>(); // measure key -> fn, for the measures before the current one
    def.measures.forEach((m, i) => {
      if (m.fn === 'percent' && 'numerator' in m) {
        for (const f of ['numerator', 'denominator'] as const) {
          const fn = earlier.get(m[f]);
          if (fn === undefined) issue(['measures', i, f], `"${m[f]}" is not an earlier measure.`);
          else if (fn !== 'count' && fn !== 'sum') issue(['measures', i, f], `"${m[f]}" must be a count or a sum measure.`);
        }
      }
      earlier.set(m.key, m.fn);
    });
    // atTimeOf picks the instant for table sources (§5.5); a state_time source has its own interval and takes at_time without it.
    if (def.source.kind === 'state_time') {
      if (def.atTimeOf !== undefined) issue(['atTimeOf'], 'atTimeOf is for table sources only.');
    } else if (def.atTimeOf === undefined) {
      def.dimensions.forEach((d, i) => d.at === 'at_time' && issue(['dimensions', i, 'at'], 'at_time on a table source needs atTimeOf.'));
    }
    if (def.dimensions.filter((d) => d.at === 'at_time').length > REPORT_LIMITS.maxAtTimeDimensions) {
      issue(['dimensions'], `At most ${REPORT_LIMITS.maxAtTimeDimensions} at-time dimensions.`);
    }
  });
export type ReportDefinition = z.infer<typeof ReportDefinitionSchema>;

export const ReportStatusEnum = z.enum(['draft', 'building', 'ready', 'failed', 'broken', 'stale_definition']);
export type ReportStatus = z.infer<typeof ReportStatusEnum>;

const ReportLastRefreshSchema = z.object({ at: z.string(), rows: z.number().nullable(), ms: z.number().nullable() });

/** GET /v1/reports/:id (spec §11.1). `definition` is the key form. `schedule` is the cron (read in IST) or null. */
export const ReportDTOSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  definition: ReportDefinitionSchema,
  status: ReportStatusEnum,
  liveHash: z.string().nullable(),
  /** The draft's SQL-shaping parts (labels and display excluded) hash differently from what was built (`liveHash`). False when nothing is built. */
  draftDiffers: z.boolean(),
  schedule: z.string().nullable(),
  refreshOnChange: z.boolean(),
  debounceSeconds: z.number(),
  /** The last refresh with its rows and time taken. Kept; `lastRefreshAt` below is the same time under the list model's name. */
  lastRefresh: ReportLastRefreshSchema.nullable(),
  /** `lastRefresh.at`, named as in `ReportSummaryDTO` (the list model), so a reader can use one name for both reads. */
  lastRefreshAt: z.string().nullable(),
  nextRefreshAt: z.string().nullable(),
  lockVersion: z.number(),
  /** The k_min blanking in force (an override or the workspace floor) differs from what the live build was made with: readers under an override get `hidden_column` / `rebuild_required` until the rebuild lands. Absent = false. */
  rebuildRequired: z.boolean().optional(),
  /** Problems found when the stored (id form) definition was mapped back to keys: a deleted column or table. Empty when sound. */
  problems: z.array(z.lazy(() => ReportProblemSchema)).optional(),
});
export type ReportDTO = z.infer<typeof ReportDTOSchema>;

/** One row of the reports list: name, source table key, status, last and next refresh, rows (spec §10.1). */
export const ReportSummaryDTOSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  source: z.string(),
  status: ReportStatusEnum,
  lastRefreshAt: z.string().nullable(),
  nextRefreshAt: z.string().nullable(),
  rows: z.number().nullable(),
  /** As on `ReportDTO`. */
  rebuildRequired: z.boolean().optional(),
});
export type ReportSummaryDTO = z.infer<typeof ReportSummaryDTOSchema>;

export const ReportRefreshDTOSchema = z.object({
  id: z.string(),
  reportId: z.string(),
  trigger: z.enum(['build', 'schedule', 'manual', 'change']),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'skipped']),
  requestedBy: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  rows: z.number().nullable(),
  ms: z.number().nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(), // never row data
  createdAt: z.string(),
});
export type ReportRefreshDTO = z.infer<typeof ReportRefreshDTOSchema>;

export const ReportColumnDTOSchema = z.object({
  key: z.string(),
  label: z.string(),
  kind: z.enum(['dimension', 'measure']),
  type: ColumnTypeEnum, // a bucketed dimension is 'date'; measures are 'number'
  bucket: ReportBucketEnum.nullable(),
  fn: z.enum(['count', 'sum', 'avg', 'min', 'max', 'distinct', 'percent']).nullable(), // measures only
  /** How a viewer formats a measure (§12): percent and hours to 1 decimal place; null for dimensions and plain counts. */
  unit: z.enum(['percent', 'hours', 'currency']).nullable(),
  /** Measures only: false when a rollup cannot recompute it exactly from the built rows (distinct), so a rollup shows null. */
  rollupable: z.boolean().optional(),
});
export type ReportColumnDTO = z.infer<typeof ReportColumnDTOSchema>;

/** A note shown under the page header: a dimension taken from the source row counts under its current value (§5.4). */
export const ReportCaveatSchema = z.object({ kind: z.literal('current_value'), dimension: z.string(), message: z.string() });
export type ReportCaveat = z.infer<typeof ReportCaveatSchema>;

export const ReportRowsResultSchema = z.object({
  columns: z.array(ReportColumnDTOSchema),
  rows: z.array(z.record(z.string(), z.unknown())),
  nextCursor: z.string().nullable(),
  total: z.number(),
  totalIsEstimate: z.boolean(),
  truncated: z.boolean(),
  refreshedAt: z.string().nullable(),
  nextRefreshAt: z.string().nullable(),
  stale: z.boolean(),
  /** The last refresh failed: the rows are the previous build's (or none). */
  failed: z.boolean(),
  caveats: z.array(ReportCaveatSchema),
  /** Set for a rollup (`groupBy`): the grouped dimension keys. Its measures are exact decimal strings. */
  rollup: z.object({ groupBy: z.array(z.string()) }).nullable().optional(),
  /** A rollup only, parallel to `rows`: the `cell` param that lists the built rows behind each group. */
  drills: z.array(z.string()).optional(),
  /** Only for a reader whose hidden-measure override blanks small groups (k_min): parallel to `rows`, the measure keys blanked in that row (all of them when a group is below k). */
  suppressed: z.array(z.array(z.string())).optional(),
});
export type ReportRowsResult = z.infer<typeof ReportRowsResultSchema>;

/** GET /v1/reports/:id/rows. Strings as sent (like ListRowsParams); `groupBy` is a comma list of dimension keys. */
export const ReportRowsParamsSchema = z.strictObject({
  filters: z.string().optional(),
  sort: z.string().optional(),
  after: z.string().optional(),
  limit: z.string().optional(),
  groupBy: z.string().optional(),
  /** Drill-down: base64url JSON `{ dimensionKey: value | null }`; only the built rows of exactly that cell (not with `groupBy`). */
  cell: z.string().optional(),
});
export type ReportRowsParams = z.infer<typeof ReportRowsParamsSchema>;

export const ReportAccessDTOSchema = z.object({
  grants: z.array(z.object({ roleKey: z.string(), actions: z.array(z.enum(['view', 'export'])) })),
  overrides: z.array(z.object({ measureKey: z.string(), roleKey: z.string(), kMin: z.number().nullable() })),
  coverage: z.array(z.object({ roleKey: z.string(), ok: z.boolean(), reasons: z.array(z.string()) })),
});
export type ReportAccessDTO = z.infer<typeof ReportAccessDTOSchema>;

/** One problem of a definition (`resolveDefinition` on the server, §11.1): `path` into the definition, e.g. `dimensions.2.ref`. */
export const ReportProblemSchema = z.object({ path: z.string(), code: z.string(), message: z.string() });
export type ReportProblem = z.infer<typeof ReportProblemSchema>;

/** POST /v1/workspaces/:ws/reports (§11.1). `key` is checked by the server (`invalid_key`), not here, so the code is the API's. */
export const ReportCreateRequestSchema = z.strictObject({
  key: z.string().min(1).max(100),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).nullable().optional(),
  definition: ReportDefinitionSchema,
});
export type ReportCreateRequest = z.infer<typeof ReportCreateRequestSchema>;

/** PUT /v1/reports/:id/definition: `lockVersion` is the one the caller read; a stale one is 409 `conflict`. */
export const ReportDefinitionPutRequestSchema = z.strictObject({
  definition: ReportDefinitionSchema,
  lockVersion: z.number().int().min(0),
});
export type ReportDefinitionPutRequest = z.infer<typeof ReportDefinitionPutRequestSchema>;

export const ReportDefinitionSaveDTOSchema = z.object({ report: ReportDTOSchema, problems: z.array(ReportProblemSchema) });
export type ReportDefinitionSaveDTO = z.infer<typeof ReportDefinitionSaveDTOSchema>;

/** GET /v1/workspaces/:ws/reports?q=&status= */
export const ReportListQuerySchema = z.strictObject({
  q: z.string().max(100).optional(),
  status: ReportStatusEnum.optional(),
});
export type ReportListQuery = z.infer<typeof ReportListQuerySchema>;

/** PUT /v1/reports/:id/schedule. The cron is read in IST; the 15-minute minimum is checked by the server (`invalid_config`). */
export const ReportScheduleRequestSchema = z.strictObject({
  cron: z.string().trim().min(1).max(100).nullable(),
  refreshOnChange: z.boolean(),
  debounceSeconds: z.number().int().min(REPORT_LIMITS.debounceSecondsMin).max(REPORT_LIMITS.debounceSecondsMax).optional(),
});
export type ReportScheduleRequest = z.infer<typeof ReportScheduleRequestSchema>;

/** PUT /v1/reports/:id/access. Overrides also need `manage_access` (checked by the server). */
export const ReportAccessPutRequestSchema = z.strictObject({
  grants: z.array(z.strictObject({ roleKey: z.string().min(1).max(100), actions: z.array(z.enum(['view', 'export'])).max(2) })).max(100),
  overrides: z
    .array(
      z.strictObject({
        measureKey: ReportItemKeySchema,
        roleKey: z.string().min(1).max(100),
        kMin: z.number().int().min(REPORT_LIMITS.kMinMin).max(REPORT_LIMITS.kMinMax).nullable(),
      }),
    )
    .max(1000)
    .optional(),
});
export type ReportAccessPutRequest = z.infer<typeof ReportAccessPutRequestSchema>;

/** One item of GET /v1/workspaces/:ws/my-reports: the reports the caller can view. */
export const MyReportItemSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  refreshedAt: z.string().nullable(),
  nextRefreshAt: z.string().nullable(),
  failed: z.boolean(),
  /** The report's dimensions (key and label) for the viewer's filters. */
  dimensions: z.array(z.object({ key: z.string(), label: z.string() })),
});
export type MyReportItem = z.infer<typeof MyReportItemSchema>;

/** GET /v1/reports/:id/diff: compare two built reports of the workspace by key dimensions (CE-L4). */
export const ReportDiffParamsSchema = z.strictObject({
  against: z.string().uuid(),
  /** Comma list of dimension keys present, with the same type, in both reports. */
  keys: z.string().min(1),
  /** Comma list of measure keys present in both reports; default: every measure they share. */
  measures: z.string().optional(),
  /** `only_a`, `only_b`, `changed` or `all` (default: everything that is not equal). */
  show: z.enum(['diff', 'only_a', 'only_b', 'changed', 'all']).optional(),
  limit: z.string().optional(),
  after: z.string().optional(),
});
export type ReportDiffParams = z.infer<typeof ReportDiffParamsSchema>;

export const ReportDiffRowSchema = z.object({
  status: z.enum(['only_a', 'only_b', 'changed', 'same']),
  keys: z.record(z.string(), z.string().nullable()),
  /** Per measure, exact decimal strings (null when missing on that side); `delta` is b - a. */
  measures: z.record(z.string(), z.object({ a: z.string().nullable(), b: z.string().nullable(), delta: z.string().nullable() })),
});
export type ReportDiffRow = z.infer<typeof ReportDiffRowSchema>;

export const ReportDiffResultSchema = z.object({
  keys: z.array(z.string()),
  measures: z.array(z.string()),
  rows: z.array(ReportDiffRowSchema),
  nextCursor: z.string().nullable(),
  counts: z.object({ onlyA: z.number(), onlyB: z.number(), changed: z.number(), same: z.number() }),
  refreshedAtA: z.string().nullable(),
  refreshedAtB: z.string().nullable(),
});
export type ReportDiffResult = z.infer<typeof ReportDiffResultSchema>;

// ---- filters ----

/** The operators of the time-in-state columns that can be filtered, and the column type whose values they take. */
const STATE_FILTERS: Readonly<Record<string, { ops: readonly FilterOp[]; as: string }>> = {
  state_key: { ops: ['eq', 'neq', 'in', 'not_in'], as: 'single_select' },
  state_day: { ops: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between'], as: 'date' },
};

/**
 * What the report build would refuse in a filter clause on a column of this type (`state_key`, `state_day` and `state_seconds` for the
 * time-in-state columns), or null. A type it does not know is null: the reference check covers those.
 */
export function reportFilterProblem(type: string, clause: { op: string; value?: unknown }): { at: 'column' | 'op' | 'value'; message: string } | null {
  if (type === 'state_seconds') return { at: 'column', message: 'The seconds in a state cannot be filtered.' };
  const state = STATE_FILTERS[type];
  if (!state && !COLUMN_TYPES.has(type)) return null;
  const d = COLUMN_TYPES.get(state?.as ?? type);
  const ops = state?.ops ?? d.filterOps;
  const op = clause.op as FilterOp;
  if (!ops.includes(op)) return { at: 'op', message: `The operator "${op}" does not apply to a ${type} column; it takes ${ops.join(', ') || 'no operators'}.` };
  const emptyKey = type === 'state_key' && Array.isArray(clause.value) && clause.value.some((v) => v === null || v === '');
  if (filterValueOk(d, op, clause.value) && !emptyKey) return null;
  const relative = d.storage.compare === 'date' || d.storage.compare === 'timestamptz' ? ` It takes a date, or { relative: <${RelativeDateEnum.options.join(' | ')}> }.` : '';
  return { at: 'value', message: `The operator "${op}" does not take this value on a ${type} column.${relative}` };
}
