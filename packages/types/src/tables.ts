import { z } from 'zod';
import { TABLE_KEY_RE } from './physical-keys.ts';
import { ColumnDTOSchema } from './columns.ts';
import type { ColumnDTO } from './columns.ts';
import { RowCheckSchema } from './rules.ts';
import { TableWorkflowDTOSchema } from './engine.ts';
import { FilterItemListSchema } from './query/filters.ts';
import { TemplateChannelEnum } from './notification-templates.ts';

export const TableSummaryDTOSchema = z.object({
  id: z.string(),
  moduleId: z.string(),
  key: z.string(),
  name: z.string(),
  icon: z.string().nullable(),
  color: z.string().nullable(),
  position: z.number(),
  rowCountEstimate: z.number(),
});
export type TableSummaryDTO = z.infer<typeof TableSummaryDTOSchema>;

export const ModuleDTOSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  key: z.string(),
  name: z.string(),
  icon: z.string().nullable(),
  color: z.string().nullable(),
  position: z.number(),
  description: z.string().nullable(),
  tables: z.array(TableSummaryDTOSchema),
});
export type ModuleDTO = z.infer<typeof ModuleDTOSchema>;

/** Size caps of a record layout (presentation only; the stored settings JSON stays small). */
export const RECORD_LAYOUT_LIMITS = Object.freeze({ sections: 24, fields: 100, roles: 20, title: 80 });

/**
 * One card of the ops record page (CE-O5): the columns it shows (by key, in this order), one or two grid columns,
 * whether it starts collapsed, and the roles that see it (none listed = everyone). Presentation only: a column the caller's
 * access hides stays hidden whatever the layout says, and `visibleToRoles` never grants anything.
 */
export const RecordLayoutSectionSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9_-]{1,40}$/, 'section id: 1-40 characters, a-z, 0-9, - and _'),
  title: z.string().trim().min(1).max(RECORD_LAYOUT_LIMITS.title),
  columns: z.union([z.literal(1), z.literal(2)]),
  collapsed: z.boolean().optional(),
  fields: z.array(z.string().min(1).max(120)).min(1).max(RECORD_LAYOUT_LIMITS.fields),
  visibleToRoles: z.array(z.string().min(1).max(120)).max(RECORD_LAYOUT_LIMITS.roles).optional(),
});
export type RecordLayoutSection = z.infer<typeof RecordLayoutSectionSchema>;

/** Ordered sections; a column named in no section is shown after them, so a layout can never hide a field by omission. */
export const RecordLayoutSchema = z
  .strictObject({ sections: z.array(RecordLayoutSectionSchema).max(RECORD_LAYOUT_LIMITS.sections) })
  .superRefine((layout, ctx) => {
    const ids = new Set<string>();
    const fields = new Set<string>();
    for (const [i, sec] of layout.sections.entries()) {
      if (ids.has(sec.id)) ctx.addIssue({ code: 'custom', path: ['sections', i, 'id'], message: `duplicate section id ${sec.id}` });
      ids.add(sec.id);
      for (const f of sec.fields) {
        if (fields.has(f)) ctx.addIssue({ code: 'custom', path: ['sections', i, 'fields'], message: `field ${f} is in more than one section (or twice)` });
        fields.add(f);
      }
    }
  });
export type RecordLayout = z.infer<typeof RecordLayoutSchema>;

/** The status or select column (by key) whose values the ops list shows as a strip of count pills. */
export const CountPillsSchema = z.strictObject({ column: z.string().min(1).max(120) });
export type CountPills = z.infer<typeof CountPillsSchema>;

/** Limits of the related views a table configures (CE-O6): the stored settings JSON stays small. */
export const RELATED_VIEW_LIMITS = Object.freeze({ views: 20, columns: 30, label: 80 });
export const RELATED_VIEW_PLACEMENTS = ['card', 'tab', 'sheet', 'step_form', 'page'] as const;

/**
 * One configured related view of a table (CE-O6): a linked table (its link column points at this table), optionally grouped by a
 * column with the latest of each group and the older ones behind it, with chosen columns, and the places it is shown. Presentation
 * and selection only: what a reader gets back is decided per reader by the related-rows read (view grant, row scope, hidden and
 * masked columns), never by this config. Ids are column ids; `columns` of the related table, omitted = all the reader may see.
 */
export const RelatedViewSchema = z.strictObject({
  key: z.string().regex(/^[a-z0-9_-]{1,40}$/, 'view key: 1-40 characters, a-z, 0-9, - and _'),
  label: z.string().trim().min(1).max(RELATED_VIEW_LIMITS.label),
  source: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('link'),
      /** The link column (of the related table) that points at this table. */
      linkColumnId: z.string().uuid(),
      /** A column of the related table: one group per value, latest of each (see `groupBy` of the related read). */
      groupBy: z.string().uuid().optional(),
      order: z.enum(['row_no', 'created_at']).optional(),
    }),
    /** The state path of this row's runs (`kind=step` with `history=all` of the related read) for one status column of this table. */
    z.strictObject({ kind: z.literal('step'), statusColumnId: z.string().uuid() }),
  ]),
  columns: z.array(z.string().uuid()).min(1).max(RELATED_VIEW_LIMITS.columns).optional(),
  /** The rows query filter list (column keys of the related table), ANDed with the link: only matching related rows are in the view. */
  filters: FilterItemListSchema.min(1).optional(),
  placements: z.array(z.enum(RELATED_VIEW_PLACEMENTS)).min(1).max(RELATED_VIEW_PLACEMENTS.length),
});
export type RelatedView = z.infer<typeof RelatedViewSchema>;

export const RelatedViewsSchema = z.array(RelatedViewSchema).max(RELATED_VIEW_LIMITS.views).superRefine((views, ctx) => {
  const keys = new Set<string>();
  for (const [i, v] of views.entries()) {
    if (keys.has(v.key)) ctx.addIssue({ code: 'custom', path: [i, 'key'], message: `duplicate view key ${v.key}` });
    keys.add(v.key);
    if (new Set(v.placements).size !== v.placements.length) ctx.addIssue({ code: 'custom', path: [i, 'placements'], message: 'a placement is listed twice' });
    if (v.source.kind === 'step' && (v.columns || v.filters)) ctx.addIssue({ code: 'custom', path: [i, v.columns ? 'columns' : 'filters'], message: 'a step view has no columns or filters' });
    if (v.columns && new Set(v.columns).size !== v.columns.length) ctx.addIssue({ code: 'custom', path: [i, 'columns'], message: 'a column is listed twice' });
  }
});

/** Limits of the birthday rule a table configures (Q19): the stored settings JSON stays small. */
export const BIRTHDAY_RULE_LIMITS = Object.freeze({ schemes: 50, body: 1000, subject: 200 });
const KEY_PART = /^[A-Za-z0-9_.:-]{1,80}$/;

/**
 * What a scheme gives on a person's birthday (Q19): one system waiver entry in the ledger and one message. Everything is config; no
 * account, bucket, scheme or template is known to the code. `account` may hold `{{rowId}}` (the person's row id) to name a per-person
 * account; the entry credits `account` and debits `counterAccount` by the amount (`+amount` / `-amount`), the amount being either a
 * fixed number of minor units or `days` x the scheme's `dailyRateMinor`.
 */
export const BirthdaySchemeSchema = z.strictObject({
  enabled: z.boolean().default(true),
  waiver: z.strictObject({
    account: z.string().trim().min(1).max(120),
    counterAccount: z.string().trim().min(1).max(120),
    bucket: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    amount: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('fixed'), minor: z.string().regex(/^[1-9][0-9]{0,17}$/, 'positive integer minor units as a string') }),
      z.strictObject({ kind: z.literal('days'), days: z.number().int().min(1).max(366), dailyRateMinor: z.string().regex(/^[1-9][0-9]{0,15}$/, 'positive integer minor units as a string') }),
    ]),
    reason: z.string().trim().min(1).max(200).default('Birthday waiver'),
    ensureAccounts: z.boolean().default(false),
  }),
  message: z.strictObject({
    channel: TemplateChannelEnum,
    subject: z.string().trim().min(1).max(BIRTHDAY_RULE_LIMITS.subject).optional(),
    /** `{{name}}` is replaced by the person's name column; nothing else is substituted. */
    body: z.string().trim().min(1).max(BIRTHDAY_RULE_LIMITS.body),
  }),
});
export type BirthdayScheme = z.infer<typeof BirthdaySchemeSchema>;

/**
 * Q19: a birthday rule on the person's table, configurable per scheme. Off unless `enabled`. `dobColumn`, `schemeColumn` (its value,
 * or the id of a link, picks the entry of `schemes`), `contactColumn` and `nameColumn` are column keys of this table; `eligible` is
 * a rows-query filter list (for example not on leave, not closed) a person must match.
 */
export const BirthdayRuleSchema = z.strictObject({
  enabled: z.boolean().default(false),
  dobColumn: z.string().min(1).max(120),
  schemeColumn: z.string().min(1).max(120),
  contactColumn: z.string().min(1).max(120),
  nameColumn: z.string().min(1).max(120).optional(),
  eligible: FilterItemListSchema.min(1).optional(),
  /** Omitted: the workspace timezone, else Asia/Kolkata (resolved when the tick runs, never stored). */
  timezone: z.string().min(1).max(64).optional(),
  feb29: z.enum(['feb28', 'mar1']).default('feb28'),
  schemes: z.record(z.string().regex(KEY_PART), BirthdaySchemeSchema).refine((r) => Object.keys(r).length <= BIRTHDAY_RULE_LIMITS.schemes, { message: `at most ${BIRTHDAY_RULE_LIMITS.schemes} schemes` }),
});
export type BirthdayRule = z.infer<typeof BirthdayRuleSchema>;

export const TableSettingsSchema = z.object({
  createFormId: z.string().optional(),
  editFormId: z.string().optional(),
  recordLayout: RecordLayoutSchema.optional(),
  countPills: CountPillsSchema.optional(),
  relatedViews: RelatedViewsSchema.optional(),
  birthdayRule: BirthdayRuleSchema.optional(),
});
export type TableSettings = z.infer<typeof TableSettingsSchema>;

export const DataRoleSchema = z.enum(['operational', 'config']);
export type DataRole = z.infer<typeof DataRoleSchema>;

export const TableDTOSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  moduleId: z.string(),
  key: z.string(),
  name: z.string(),
  singularName: z.string(),
  icon: z.string().nullable(),
  color: z.string().nullable(),
  position: z.number(),
  recordPrefix: z.string(),
  titleColumnId: z.string().nullable(),
  settings: TableSettingsSchema,
  archivedAt: z.string().nullable(),
  ddlInProgress: z.boolean(), // Rev 7b F11
  /** (CE-L2 17) 'config' marks a table whose rows are configuration, carried by a config package; absent on hand-built DTOs (read as 'operational'). */
  dataRole: DataRoleSchema.optional(),
  /** (CE-L2 17) The column that identifies a row of a config table (a column id); null for an operational table. */
  rowKeyColumnId: z.string().nullable().optional(),
  columns: z.array(ColumnDTOSchema),
  workflows: z.array(TableWorkflowDTOSchema),
  checks: z.array(RowCheckSchema), // 0013
});
export type TableDTO = z.infer<typeof TableDTOSchema>;

const moduleFields = {
  name: z.string().trim().min(1),
  icon: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
};
export const CreateModuleRequestSchema = z.strictObject({ key: z.string().min(1), ...moduleFields });
export type CreateModuleRequest = z.infer<typeof CreateModuleRequestSchema>;

/** Partial<CreateModuleRequest without key>. */
export const UpdateModuleRequestSchema = z.strictObject(moduleFields).partial();
export type UpdateModuleRequest = z.infer<typeof UpdateModuleRequestSchema>;

export const CreateTableRequestSchema = z.strictObject({
  key: z.string().regex(TABLE_KEY_RE),
  name: z.string().trim().min(1),
  singularName: z.string().trim().min(1).optional(),
  recordPrefix: z.string().regex(/^[A-Z][A-Z0-9]{0,5}$/, 'record prefix: 1-6 characters, A-Z and 0-9, starting with a letter').optional(),
  icon: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
});
export type CreateTableRequest = z.infer<typeof CreateTableRequestSchema>;

export const AlterTableRequestSchema = z.strictObject({
  name: z.string().trim().min(1).optional(),
  singularName: z.string().trim().min(1).optional(),
  recordPrefix: z.string().regex(/^[A-Z][A-Z0-9]{0,5}$/, 'record prefix: 1-6 characters, A-Z and 0-9, starting with a letter').optional(),
  icon: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  position: z.number().optional(),
  titleColumnId: z.string().nullable().optional(),
  settings: z.strictObject(TableSettingsSchema.shape).optional(),
  checks: z.array(RowCheckSchema).optional(),
  /** (CE-L2 17) 'config' needs `rowKeyColumn` (here or already set) and a table with no personal, masked or file column. */
  dataRole: DataRoleSchema.optional(),
  /** (CE-L2 17) The id of the column that identifies a row of a config table (a live column of this table); null clears it (operational only). */
  rowKeyColumn: z.string().nullable().optional(),
});
export type AlterTableRequest = z.infer<typeof AlterTableRequestSchema>;

/** Server-side table metadata (A). */
export interface TableMeta {
  table: TableDTO;
  schema: string;
  physicalName: string;
  /** `data_tables.schema_version` at load time; every data query asserts it (`tableRef(meta).guard`, WB001 on mismatch). */
  schemaVersion: number;
  columnsByKey: Map<string, ColumnDTO & { physicalName: string }>;
  /** (Rev 7 H8) false → RowEvents.publish skips wb_events */
  hasRowSubscribers: boolean;
  /** (Rev 7 H4) data_<ws>.s_<table_uuid_no_dashes> */
  rowSequence: string;
  /**
   * (Track R Task 51) per calculated column key, the columns its rule reads by same-name auto-binding (an input without
   * an explicit mapping whose name is a column), taken over every published version of the rule (the pinned one when
   * pinned) so a later version's inputs cannot bypass the access cap. Set by the table catalog; absent on hand-built metadata.
   */
  calcReads?: ReadonlyMap<string, ReadonlySet<string>>;
  /** (Track R Task 51 review) per calculated column with an override, the read set recorded when it was granted (see `overrideEffective`). */
  calcOverrideReads?: ReadonlyMap<string, ReadonlySet<string>>;
}
