import { z } from 'zod';
import { MyAccessDTOSchema } from './access.ts';
import { LinkRefSchema, RowDTOSchema, RowValuesInputSchema } from './cells.ts';
import { AssigneeDTOSchema, AttachmentDTOSchema } from './collab.ts';
import { ColumnDTOSchema } from './columns.ts';
import { AvailableTransitionDTOSchema, RunSummaryDTOSchema } from './engine.ts';
import { ErrorCodeEnum } from './errors.ts';
import { isUuid } from './ids.ts';
import { LIMITS } from './query/filters.ts';
import { RELATED_VIEW_PLACEMENTS } from './tables.ts';

export type { CellValue, FileRef, LinkRef, RowDTO, RowOrigin, RowValuesInput } from './cells.ts';
export { CellValueSchema, FileRefSchema, LinkRefSchema, RowDTOSchema, RowOriginEnum, RowValuesInputSchema } from './cells.ts';

export const StatusPanelDTOSchema = z.object({
  statusColumnId: z.string(),
  workflowId: z.string(),
  state: z.string().nullable(),
  run: RunSummaryDTOSchema.nullable(),
  runs: z.array(RunSummaryDTOSchema),
  available: z.array(AvailableTransitionDTOSchema),
});
export type StatusPanelDTO = z.infer<typeof StatusPanelDTOSchema>;

export const RowDetailDTOSchema = z.object({
  row: RowDTOSchema,
  columns: z.array(ColumnDTOSchema),
  access: MyAccessDTOSchema,
  statuses: z.array(StatusPanelDTOSchema),
  linksOut: z.array(z.object({ columnKey: z.string(), row: LinkRefSchema })),
  linksIn: z.array(z.object({ tableId: z.string(), columnKey: z.string(), rows: z.array(LinkRefSchema), total: z.number() })),
  attachments: z.array(AttachmentDTOSchema),
  assignees: z.array(AssigneeDTOSchema),
  following: z.boolean(),
});
export type RowDetailDTO = z.infer<typeof RowDetailDTOSchema>;

const uuid = z.string().refine(isUuid, 'Invalid UUID');

export const CreateRowRequestSchema = z.strictObject({
  id: uuid.optional(), // uuidv7
  values: RowValuesInputSchema,
  formVersionId: z.string().optional(),
});
export type CreateRowRequest = z.infer<typeof CreateRowRequestSchema>;

export const UpdateRowRequestSchema = z.strictObject({
  values: RowValuesInputSchema,
  expectedVersion: z.number().int(),
  formVersionId: z.string().optional(),
});
export type UpdateRowRequest = z.infer<typeof UpdateRowRequestSchema>;

export const BulkUpdateRowsRequestSchema = z.strictObject({
  rowIds: z.array(uuid).min(1).max(LIMITS.bulkMax),
  values: RowValuesInputSchema,
});
export type BulkUpdateRowsRequest = z.infer<typeof BulkUpdateRowsRequestSchema>;

export const RowIdsRequestSchema = z.strictObject({ rowIds: z.array(uuid).min(1).max(LIMITS.bulkMax) });
export type RowIdsRequest = z.infer<typeof RowIdsRequestSchema>;

export const BulkResultSchema = z.object({
  updated: z.array(z.string()),
  failed: z.array(z.object({ rowId: z.string(), code: ErrorCodeEnum, message: z.string() })),
});
export type BulkResult = z.infer<typeof BulkResultSchema>;

/** Max length of a bulk transition's shared reason (trimmed). */
export const BULK_TRANSITION_REASON_MAX = 2000;

/**
 * CE-O1: fire one transition on the current run of each listed row. `workflowId` picks which workflow's run a row is
 * addressed by (a row can carry runs of several workflows); the rest is one `TransitionRequest` applied to every row.
 * `reason` is the shared written reason (audit only).
 */
export const BulkTransitionRequestSchema = z.strictObject({
  workflowId: z.string().min(1),
  rowIds: z.array(uuid).min(1).max(LIMITS.bulkMax),
  input: z.record(z.string(), z.unknown()).optional(),
  confirmWarnings: z.boolean().optional(),
  /** Row id → the row `version` the caller saw: a row edited since is reported `row_changed`, not fired. */
  expectedVersions: z.record(uuid, z.number().int()).optional(),
  reason: z.string().trim().min(1).max(BULK_TRANSITION_REASON_MAX).optional(),
});
export type BulkTransitionRequest = z.infer<typeof BulkTransitionRequestSchema>;

/** Per-row outcome: rows are fired independently, so a failure never undoes (or blocks) another row's commit. */
export const BulkTransitionResultSchema = z.object({
  fired: z.array(z.object({ rowId: z.string(), runId: z.string(), state: z.string().nullable() })),
  failed: z.array(z.object({ rowId: z.string(), runId: z.string().nullable(), code: ErrorCodeEnum, message: z.string() })),
});
export type BulkTransitionResult = z.infer<typeof BulkTransitionResultSchema>;

export const FileUploadUrlRequestSchema = z.strictObject({
  columnId: z.string(),
  rowId: z.string(),
  name: z.string().min(1),
  size: z.number().int().nonnegative(),
  mime: z.string(),
});
export type FileUploadUrlRequest = z.infer<typeof FileUploadUrlRequestSchema>;

/** CE-M5b: copy a file held by another cell into this table's row folder (`POST /v1/tables/:id/files/attach`). The ids are validated by the route, as for `upload-url`. */
export const FileAttachRequestSchema = z.strictObject({
  columnId: z.string(),
  rowId: z.string(),
  source: z.strictObject({ tableId: z.string(), rowId: z.string(), columnId: z.string(), path: z.string() }),
});
export type FileAttachRequest = z.infer<typeof FileAttachRequestSchema>;

/** A GCS V4 signed POST policy (spec 11.2): POST a multipart form to `url` with `fields` first and the file last. */
export const SignedUploadDTOSchema = z.object({
  path: z.string(),
  url: z.string(),
  fields: z.record(z.string(), z.string()),
  method: z.literal('POST'),
  expiresAt: z.string(),
});
export type SignedUploadDTO = z.infer<typeof SignedUploadDTOSchema>;

// invalid_values details: { errors: Record<columnKey, string> }

/** One file rule for file columns and attachments (A and P): an allow-list, mime → allowed extensions (decision X3). */
export const FILE_LIMITS = Object.freeze({
  maxBytes: 26_214_400,
  maxName: 255,
  allowed: Object.freeze({
    'application/pdf': ['pdf'],
    'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/gif': ['gif'], 'image/webp': ['webp'],
    'image/heic': ['heic'], 'image/heif': ['heif'],
    'text/plain': ['txt'], 'text/csv': ['csv'],
    'application/msword': ['doc'], 'application/vnd.ms-excel': ['xls'], 'application/vnd.ms-powerpoint': ['ppt'],
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
    'application/vnd.oasis.opendocument.text': ['odt'], 'application/vnd.oasis.opendocument.spreadsheet': ['ods'],
    'application/vnd.oasis.opendocument.presentation': ['odp'],
  } as const),
});

/**
 * mime (lower-cased, parameters dropped) is a key of FILE_LIMITS.allowed AND the file's extension (lower-cased) is in
 * its list; everything else (html, svg, js, archives, executables, empty) is refused.
 */
export function isMimeAllowed(mime: string, fileName: string): boolean {
  const m = mime.split(';')[0]!.trim().toLowerCase();
  if (!Object.hasOwn(FILE_LIMITS.allowed, m)) return false;
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0 || dot === fileName.length - 1) return false;
  const ext = fileName.slice(dot + 1).toLowerCase();
  return (FILE_LIMITS.allowed[m as keyof typeof FILE_LIMITS.allowed] as readonly string[]).includes(ext);
}

/** Keys of FILE_LIMITS.allowed (bucket config, <input accept>). */
export function allowedMimes(): string[] {
  return Object.keys(FILE_LIMITS.allowed);
}

/** NFC, [^A-Za-z0-9._-] → '-', ≤ 120 chars. */
export function safeName(name: string): string {
  return name.normalize('NFC').replace(/[^A-Za-z0-9._-]/gu, '-').slice(0, 120);
}

// CE-O6: related records of one row. Which groups a row has, and what they show, is decided per reader (row scope, hidden and
// masked columns, the `view` grant of every related table); nothing here carries a count.
export const RELATED_KINDS = ['link', 'step', 'field_history'] as const;
export const RelatedKindEnum = z.enum(RELATED_KINDS);
export type RelatedKind = z.infer<typeof RelatedKindEnum>;
export const RELATED_LIMITS = { pageDefault: 20, pageMax: 100, groupsMax: 50, columnsMax: 100, groupValueMax: 1000 } as const;
/** `link` groups page on `row_no` (the default) or on the record's `created_at`; both newest first, then `id` descending. */
export const RELATED_ORDERS = ['row_no', 'created_at'] as const;

export const RelatedRowsQuerySchema = z.strictObject({
  kind: RelatedKindEnum,
  /** link: a link column id; field_history: a column id of this table. Omitted: every group of the kind (latest only). */
  key: z.string().min(1).max(200).optional(),
  /** `all` (needs `key`) adds the older records behind `latest`, paged. */
  history: z.enum(['latest', 'all']).optional(),
  cursor: z.string().max(2000).optional(),
  limit: z.string().optional(),
  /** `link` with a `key`: a column id of the related table; one group per distinct value (empty = no value), latest of each. */
  groupBy: z.string().min(1).max(200).optional(),
  /** With `groupBy` and `history=all`: the group to page (the `group.value` of a group; empty string = the no-value group). */
  groupValue: z.string().max(RELATED_LIMITS.groupValueMax).optional(),
  order: z.enum(RELATED_ORDERS).optional(),
  /** `link`: comma-separated column ids of the related table; only these columns are returned in each row's `values`. */
  columns: z.string().min(1).max(4000).optional(),
});
export type RelatedRowsQuery = z.infer<typeof RelatedRowsQuerySchema>;

export const RelatedItemSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('row'), tableId: z.string(), row: RowDTOSchema }),
  /** The newest run (of the workflow bound to a status column) of this row that the reader may read; its state ref only. */
  z.object({
    type: z.literal('run'),
    run: RunSummaryDTOSchema.pick({ id: true, runNo: true, workflowId: true, workflowName: true, status: true, state: true, startedAt: true, updatedAt: true }),
  }),
  /** One move of this row into a state (a start, transition, timer, signal or import), for `kind=step` with `history=all`: refs and time only. */
  z.object({
    type: z.literal('step'),
    runId: z.string(),
    runNo: z.number(),
    kind: z.string(),
    fromState: z.object({ key: z.string(), name: z.string() }).nullable(),
    toState: z.object({ key: z.string(), name: z.string() }),
    transitionKey: z.string().nullable(),
    actorKind: z.string().nullable(),
    actorId: z.string().nullable(),
    at: z.string(),
  }),
  /** One change of a column of this row (stored form of the value; never for a hidden, masked or file column). */
  z.object({
    type: z.literal('change'),
    at: z.string(),
    origin: z.string(),
    actorId: z.string().nullable(),
    from: z.unknown(),
    to: z.unknown(),
    /** Link column only: the title of the row `from`/`to` names, by the reader's access to the target (null: not visible to the reader, or gone). */
    fromTitle: z.string().nullable().optional(),
    toTitle: z.string().nullable().optional(),
  }),
]);
export type RelatedItem = z.infer<typeof RelatedItemSchema>;

export const RelatedGroupSchema = z.object({
  group: z.object({ kind: RelatedKindEnum, key: z.string(), label: z.string(), /** `groupBy` groups only: the value (text form) all its records share; `''` is the group without a value. */ value: z.string().optional() }),
  latest: RelatedItemSchema.nullable(),
  history: z.array(RelatedItemSchema).optional(),
  nextCursor: z.string().nullable().optional(),
});
export type RelatedGroup = z.infer<typeof RelatedGroupSchema>;

export const RelatedRowsResultSchema = z.object({
  groups: z.array(RelatedGroupSchema),
  /** `groupBy` only: true when groups exist that are not listed (more than `RELATED_LIMITS.groupsMax` values, or a value longer than `RELATED_LIMITS.groupValueMax`). */
  truncated: z.boolean().optional(),
});
export type RelatedRowsResult = z.infer<typeof RelatedRowsResultSchema>;

// CE-O6: the related views a table configures (`settings.relatedViews`), as a reader gets them.
export const RelatedViewDTOSchema = z.object({
  key: z.string(),
  /** `link`: related rows; `step`: the state path of this row's runs. */
  kind: z.enum(['link', 'step']),
  label: z.string(),
  placements: z.array(z.enum(RELATED_VIEW_PLACEMENTS)),
  /** Column ids the reader may see, in the configured order (unreadable ones are left out); empty = the view shows every readable column. */
  columns: z.array(z.string()),
  groupBy: z.string().nullable(),
  order: z.enum(RELATED_ORDERS),
});
export type RelatedViewDTO = z.infer<typeof RelatedViewDTOSchema>;
export const RelatedViewsResultSchema = z.object({ views: z.array(RelatedViewDTOSchema) });
export type RelatedViewsResult = z.infer<typeof RelatedViewsResultSchema>;

/** The paging part of a resolved view: the rest (source, grouping, order, columns) comes from the table's config. */
export const RelatedViewQuerySchema = z.strictObject({
  history: z.enum(['latest', 'all']).optional(),
  groupValue: z.string().max(RELATED_LIMITS.groupValueMax).optional(),
  cursor: z.string().max(2000).optional(),
  limit: z.string().optional(),
});
export type RelatedViewQuery = z.infer<typeof RelatedViewQuerySchema>;
export const RelatedViewResultSchema = RelatedRowsResultSchema.extend({ view: RelatedViewDTOSchema });
export type RelatedViewResult = z.infer<typeof RelatedViewResultSchema>;
