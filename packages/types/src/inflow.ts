import { z } from 'zod';
import { JsonLogicSchema } from './access.ts';
import { CellValueSchema } from './cells.ts';
import { FunctionRefSchema, type FunctionRef } from './pipeline.ts';
import { RuleInputMappingSchema, type RuleInputMapping } from './rules.ts';
import { TypeSchemaSchema } from './schema/model.ts';

export const InflowAuthEnum = z.enum(['none', 'api_key', 'bearer', 'basic', 'oauth2_client_credentials', 'oauth2_authorization_code']);
export type PaginationKind = 'page' | 'offset' | 'cursor' | 'link_header' | 'none';
export const PaginationKindEnum = z.enum(['page', 'offset', 'cursor', 'link_header', 'none']);

export const StreamManifestSchema = z.object({
  key: z.string(),
  name: z.string(),
  path: z.string(),
  method: z.enum(['GET', 'POST']),
  params: z.record(z.string(), z.unknown()).optional(),
  recordPath: z.string(),
  pagination: z.object({
    kind: PaginationKindEnum,
    param: z.string().optional(),
    sizeParam: z.string().optional(),
    cursorPath: z.string().optional(),
  }),
  cursorField: z.string().optional(),
  primaryKey: z.string().optional(),
  recordSchema: TypeSchemaSchema.optional(),
});
export type StreamManifest = z.infer<typeof StreamManifestSchema>;

export const InflowConnectorManifestSchema = z.object({
  key: z.enum(['rest', 'webhook', 'csv', 'google_sheets']),
  name: z.string(),
  version: z.number(),
  auth: z.array(InflowAuthEnum),
  configSchema: TypeSchemaSchema,
  streams: z.array(StreamManifestSchema),
  rateLimit: z.object({ requestsPerMinute: z.number() }).optional(),
  /** regex the secret must match (e.g. an API key prefix such as '^key_[a-z0-9]+$'); PUT …/secret → invalid_config */
  secretPattern: z.string().optional(),
});
export type InflowConnectorManifest = z.infer<typeof InflowConnectorManifestSchema>;

export const InflowConnectionSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  connectorKey: z.string(),
  name: z.string(),
  config: z.record(z.string(), z.unknown()),
  hasSecret: z.boolean(),
  oauth: z.object({ connected: z.boolean(), expiresAt: z.string().nullable() }).nullable(),
  status: z.enum(['untested', 'ok', 'error']),
  lastTestedAt: z.string().nullable(),
});
export type InflowConnection = z.infer<typeof InflowConnectionSchema>;

/**
 * A mapping transform (Track R Task 53, R-1): a Function, a named rule, or an inline expression. A rule or an
 * expression receives `{value, record}`; a rule's `inputs` say where each declared input comes from (`{input: 'value'}`,
 * `{input: '$.path'}` into the record, `{const}` or `{expr}`), and a declared input with no mapping reads `value` when it
 * is named `value`. `pin: null` follows the version in force on the record's `asOf` date.
 */
export type SyncTransform = FunctionRef | { rule: string; pin?: number | null; inputs?: RuleInputMapping } | { expression: z.infer<typeof JsonLogicSchema> };

export const SyncMappingSchema = z.object({
  source: z.string(), // $.path
  columnId: z.string(),
  transform: z
    .union([
      FunctionRefSchema,
      z.strictObject({ rule: z.string().min(1), pin: z.number().int().positive().nullable().optional(), inputs: RuleInputMappingSchema.optional() }),
      z.strictObject({ expression: JsonLogicSchema }),
    ])
    .optional(),
  /**
   * Link columns only: the source value names the linked row by this column of the LINKED table (unique, ready, visible) instead of by row ID.
   * A transform runs first; the match applies to its output.
   */
  matchBy: z.strictObject({ columnId: z.string().min(1) }).optional(),
});
export type SyncMapping = z.infer<typeof SyncMappingSchema>;

/** Header names a signature scheme may not read: they carry other credentials or framing, not a signature. */
const SIGNATURE_HEADER_FORBIDDEN = new Set(['x-wb-secret', 'x-wb-signature', 'idempotency-key', 'authorization', 'cookie', 'content-type', 'content-length', 'content-encoding', 'host']);
const headerName = z.string().min(1).max(64).regex(/^[a-z0-9-]+$/, 'a lower-case header name').refine((h) => !SIGNATURE_HEADER_FORBIDDEN.has(h), { message: 'this header cannot carry a signature' });

/**
 * (CE-I2) How an inbound webhook endpoint's signature is read. Absent/null = the default `x-wb-signature: sha256=<hex>`.
 * `hmac`: HMAC (`sha256` or `sha512`) of the raw body, in `header`, `hex` or `base64`, optionally behind a literal `prefix`.
 * With `timestampHeader` the MAC covers `<timestamp>.<body>` and a timestamp more than `toleranceSeconds` (default 300) from
 * now is refused. Frappe's `X-Frappe-Webhook-Signature` is `{ scheme: 'hmac', header: 'x-frappe-webhook-signature', encoding: 'base64' }`.
 */
export const WebhookSignatureConfigSchema = z.strictObject({
  scheme: z.literal('hmac'),
  header: headerName,
  algorithm: z.enum(['sha256', 'sha512']).default('sha256'),
  encoding: z.enum(['hex', 'base64']).default('hex'),
  prefix: z.string().max(32).regex(/^[\x21-\x7e]*$/, 'printable ASCII, no spaces').optional(),
  timestampHeader: headerName.optional(),
  toleranceSeconds: z.number().int().min(1).max(86_400).optional(),
});
export type WebhookSignatureConfig = z.infer<typeof WebhookSignatureConfigSchema>;

const syncInputShape = {
  connectionId: z.string().nullable(),
  name: z.string().min(1),
  stream: z.string(),
  params: z.record(z.string(), z.unknown()),
  filters: JsonLogicSchema.nullable(),
  trigger: z.enum(['schedule', 'webhook', 'manual']),
  scheduleCron: z.string().nullable(),
  mapping: z.array(SyncMappingSchema),
  upsertKeyColumnId: z.string().nullable(),
  mode: z.enum(['full', 'incremental']),
  cursorField: z.string().nullable(),
  onDelete: z.enum(['keep', 'mark', 'delete']),
  enabled: z.boolean(),
};

export const InflowSyncSchema = z.object({
  id: z.string(),
  tableId: z.string(),
  ...syncInputShape,
  /** A `$.path` into each record: the date that picks the rule versions (a datetime is read in the workspace time zone). Null = today. */
  asOf: z.string().nullable().optional(),
  /**
   * (CE-M6) A CSV import into this sync's table needs a second person: the file is first dry-run, and a DIFFERENT user
   * with `manage_inflow` approves that dry run, which starts the real import. Absent = false.
   */
  requireApproval: z.boolean().optional(),
  /** (CE-I2) Webhook syncs only; null/absent = the default `x-wb-signature` scheme. */
  webhookSignature: WebhookSignatureConfigSchema.nullable().optional(),
  cursorValue: z.string().nullable(),
  webhookUrl: z.string().nullable(),
});
export type InflowSync = z.infer<typeof InflowSyncSchema>;

export type InflowRunStatus = 'queued' | 'running' | 'paused' | 'succeeded' | 'partial' | 'failed' | 'cancelled';
export const InflowRunStatusEnum = z.enum(['queued', 'running', 'paused', 'succeeded', 'partial', 'failed', 'cancelled']);

export const InflowRunSchema = z.object({
  id: z.string(),
  syncId: z.string(),
  trigger: z.string(),
  status: InflowRunStatusEnum,
  lastProgressAt: z.string().nullable(), // Rev 7b F6
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  pages: z.number(),
  rowsInserted: z.number(),
  rowsUpdated: z.number(),
  rowsUnchanged: z.number(),
  rowsFailed: z.number(),
  error: z.string().nullable(),
  cursorBefore: z.string().nullable(),
  cursorAfter: z.string().nullable(),
  /** (CE-M6) A dry run reads and validates the whole file but writes nothing: the `rows*` counters are WOULD-insert/update/unchanged/fail. */
  dryRun: z.boolean().optional(),
  /** (CE-M6) The user who started a CSV import or dry run. */
  startedBy: z.string().nullable().optional(),
  /** (CE-M6) A dry run's approval: who approved it and the real run that started from it. */
  approvedBy: z.string().nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  approvedRunId: z.string().nullable().optional(),
  /** (CE-M6) A finished full-mode dry run: how many live rows a real run would archive (`onDelete: mark`) or delete (`delete`); null when the policy would not apply. */
  wouldArchive: z.number().int().nullable().optional(),
  wouldDelete: z.number().int().nullable().optional(),
});
export type InflowRun = z.infer<typeof InflowRunSchema>;

export const InflowRunErrorSchema = z.object({
  id: z.string(),
  runId: z.string(),
  rowRef: z.string().nullable(),
  reason: z.string(),
  sample: z.unknown(),
});
export type InflowRunError = z.infer<typeof InflowRunErrorSchema>;

export const InflowRunDetailDTOSchema = z.object({ run: InflowRunSchema, errors: z.array(InflowRunErrorSchema) });
export type InflowRunDetailDTO = z.infer<typeof InflowRunDetailDTOSchema>;

/** PATCH accepts Partial without connectorKey. */
export const InflowConnectionInputSchema = z.strictObject({
  connectorKey: z.string().min(1),
  name: z.string().min(1),
  config: z.record(z.string(), z.unknown()),
});
export type InflowConnectionInput = z.infer<typeof InflowConnectionInputSchema>;

/** Omit<InflowSync, 'id'|'tableId'|'cursorValue'|'webhookUrl'> & {resetCursor?}; PATCH accepts Partial. */
export const InflowSyncInputSchema = z.strictObject({
  ...syncInputShape,
  asOf: z.string().nullable().optional(),
  requireApproval: z.boolean().optional(),
  webhookSignature: WebhookSignatureConfigSchema.nullable().optional(),
  resetCursor: z.boolean().optional(),
});
export type InflowSyncInput = z.infer<typeof InflowSyncInputSchema>;

export const ConnectionTestResultSchema = z.object({
  ok: z.boolean(),
  status: z.number().nullable(),
  message: z.string(),
  sampleCount: z.number().nullable(),
  durationMs: z.number(),
});
export type ConnectionTestResult = z.infer<typeof ConnectionTestResultSchema>;

export const SyncPreviewRequestSchema = z.strictObject({
  overrides: InflowSyncInputSchema.partial().optional(),
  csvPath: z.string().optional(),
  sample: z.array(z.unknown()).optional(),
});
export type SyncPreviewRequest = z.infer<typeof SyncPreviewRequestSchema>;

/** Hidden columns stripped. */
export const SyncPreviewDTOSchema = z.object({
  rows: z.array(
    z.object({
      source: z.unknown(),
      values: z.record(z.string(), CellValueSchema),
      errors: z.record(z.string(), z.string()),
      skipped: z.boolean(),
      /**
       * (Track R Task 54) The calculated columns of the target as a write would compute them (hidden columns stripped).
       * Limitations: every record previews as an INSERT (when the upsert key matches an existing row a real run updates it and keeps
       * its stored values and created_at, so calc/checks can differ); values are the mapped ones with the columns' defaults, not
       * coerced as the writer stores them (rounding, datetime normalisation), so a check on a rounded value can differ.
       */
      calc: z.record(z.string(), z.unknown()).optional(),
      /** (Track R Task 54) The target's row checks on the mapped row plus its calculated values; a failed block check is an error of a real run. */
      checks: z.array(z.object({ key: z.string(), ok: z.boolean(), severity: z.enum(['block', 'warn']), message: z.string() })).optional(),
      /** What each `matchBy` column's reference matched: `from` is the source text, `rowId`/`display` the linked row (null when nothing matched; the reason is then in `errors`). */
      matches: z.record(z.string(), z.object({ from: z.string(), rowId: z.string().nullable(), display: z.string().nullable() })).optional(),
    }),
  ),
  recordSchema: TypeSchemaSchema.nullable(),
  /** Set when a cell was cut or rows were dropped to fit the response cap. */
  truncated: z.boolean().optional(),
});
export type SyncPreviewDTO = z.infer<typeof SyncPreviewDTOSchema>;

export const CsvUploadUrlRequestSchema = z.strictObject({ syncId: z.string(), name: z.string().min(1), size: z.number().int().nonnegative() });
export type CsvUploadUrlRequest = z.infer<typeof CsvUploadUrlRequestSchema>;

export const CsvImportRequestSchema = z.strictObject({
  path: z.string().min(1),
  delimiter: z.enum([',', ';', '\t', '|']).optional(),
  hasHeader: z.boolean().optional(),
  /** (CE-M6) Read, map and validate the whole file and report exact counts and error rows, writing nothing. */
  dryRun: z.boolean().optional(),
});
export type CsvImportRequest = z.infer<typeof CsvImportRequestSchema>;

export const InferSchemaRequestSchema = z.strictObject({
  connectionId: z.string().optional(),
  stream: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  csvPath: z.string().optional(),
  sample: z.array(z.unknown()).optional(),
});
export type InferSchemaRequest = z.infer<typeof InferSchemaRequestSchema>;

export const InflowWebhookResultSchema = z.object({
  inserted: z.number(),
  updated: z.number(),
  unchanged: z.number(),
  failed: z.number(),
  /** (Track R Task 54) rows that landed with a failed warn row check; present only when there were some */
  exceptions: z.number().optional(),
});
export type InflowWebhookResult = z.infer<typeof InflowWebhookResultSchema>;

export const OAuthStartQuerySchema = z.strictObject({ connectionId: z.string() });
export type OAuthStartQuery = z.infer<typeof OAuthStartQuerySchema>;

export const OAuthStartDTOSchema = z.object({ url: z.string() });
export type OAuthStartDTO = z.infer<typeof OAuthStartDTOSchema>;

export const INFLOW_SCHEDULE_PRESETS = Object.freeze({
  every_5_minutes: '*/5 * * * *',
  every_15_minutes: '*/15 * * * *',
  every_30_minutes: '*/30 * * * *',
  hourly: '0 * * * *',
  every_6_hours: '0 */6 * * *',
  daily: '0 0 * * *',
  weekly: '0 0 * * 1',
});

export const INFLOW_LIMITS = Object.freeze({ responseBytes: 5 * 1024 * 1024, timeoutMs: 30_000, csvChunkRows: 5000 });
