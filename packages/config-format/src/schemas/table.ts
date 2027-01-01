import { z } from 'zod';
import {
  BirthdayRuleSchema,
  CalcSpecSchema,
  CellValueSchema,
  ColumnOptionsSchema,
  ColumnRulesSchema,
  ColumnTypeEnum,
  CountPillsSchema,
  FilterItemListSchema,
  LinkOnDeleteEnum,
  MaskSpecSchema,
  RecordLayoutSchema,
  RELATED_VIEW_LIMITS,
  RELATED_VIEW_PLACEMENTS,
  RowCheckSchema,
} from '@wb/types';
import { FileKeySchema, RefSchema } from './common.ts';

/** A column of `table.yaml`. System columns (row_no, created_at, ...) are not listed. `position` stays: column order is a builder choice. */
export const ColumnFileSchema = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
  label: z.string().min(1),
  type: ColumnTypeEnum,
  position: z.number(),
  required: z.boolean().optional(),
  unique: z.boolean().optional(),
  defaultValue: CellValueSchema.nullable().optional(),
  options: ColumnOptionsSchema.optional(),
  rules: ColumnRulesSchema.optional(),
  width: z.number().nullable().optional(),
  hidden: z.boolean().optional(),
  /** link columns: the linked table (key) and what happens to this row when the linked row is deleted */
  link: z.strictObject({ table: RefSchema, onDelete: LinkOnDeleteEnum }).optional(),
  /** status columns: the workflow (key) that drives it */
  statusWorkflow: RefSchema.optional(),
  calc: CalcSpecSchema.optional(),
  calcHiddenOverride: z.boolean().optional(),
  mask: MaskSpecSchema.optional(),
});
export type ColumnFile = z.infer<typeof ColumnFileSchema>;

/** Related view of a table; every id of the DTO is a key path: `linkColumn` is `table.column`, the others are column keys. */
export const RelatedViewFileSchema = z.strictObject({
  key: z.string().regex(/^[a-z0-9_-]{1,40}$/),
  label: z.string().trim().min(1).max(RELATED_VIEW_LIMITS.label),
  source: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('link'),
      /** `related_table.link_column`, the link column (of the related table) that points at this table */
      linkColumn: RefSchema,
      /** a column key of the related table */
      groupBy: z.string().min(1).optional(),
      order: z.enum(['row_no', 'created_at']).optional(),
    }),
    /** a status column key of this table */
    z.strictObject({ kind: z.literal('step'), statusColumn: z.string().min(1) }),
  ]),
  /** column keys of the related table */
  columns: z.array(z.string().min(1)).min(1).max(RELATED_VIEW_LIMITS.columns).optional(),
  filters: FilterItemListSchema.min(1).optional(),
  placements: z.array(z.enum(RELATED_VIEW_PLACEMENTS)).min(1),
});
export type RelatedViewFile = z.infer<typeof RelatedViewFileSchema>;

/** `tables/<table>/table.yaml` */
export const TableFileSchema = z
  .strictObject({
    key: FileKeySchema,
    /** the module (key) the table sits in */
    module: RefSchema,
    name: z.string().min(1),
    singularName: z.string().min(1),
    description: z.string().nullable().optional(),
    icon: z.string().nullable().optional(),
    color: z.string().nullable().optional(),
    position: z.number(),
    recordPrefix: z.string().regex(/^[A-Z][A-Z0-9]{0,5}$/),
    /** column key */
    titleColumn: z.string().nullable().optional(),
    data: z.enum(['config', 'operational']),
    /** the unique, immutable column (key) that identifies a row of a config-data table */
    rowKey: z.string().min(1).optional(),
    settings: z
      .strictObject({
        /** form keys */
        createForm: RefSchema.optional(),
        editForm: RefSchema.optional(),
        recordLayout: RecordLayoutSchema.optional(),
        countPills: CountPillsSchema.optional(),
        relatedViews: z.array(RelatedViewFileSchema).max(RELATED_VIEW_LIMITS.views).optional(),
        birthdayRule: BirthdayRuleSchema.optional(),
      })
      .optional(),
    columns: z.array(ColumnFileSchema),
    checks: z.array(RowCheckSchema).optional(),
  })
  .superRefine((t, ctx) => {
    if (t.data === 'config' && t.rowKey === undefined) ctx.addIssue({ code: 'custom', path: ['rowKey'], message: 'a config-data table needs a rowKey column' });
    if (t.rowKey !== undefined && !t.columns.some((c) => c.key === t.rowKey)) ctx.addIssue({ code: 'custom', path: ['rowKey'], message: `rowKey ${t.rowKey} is not a column of the table` });
  });
export type TableFile = z.infer<typeof TableFileSchema>;
