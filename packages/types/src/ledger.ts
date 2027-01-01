import { z } from 'zod';

// CE-L1 ledger names (docs/architecture/design/ce-l1-ledger.md). Amounts are signed integer minor units carried as STRINGS (a bigint
// does not fit a JSON number); the server never rounds.

export const LEDGER_ENTRY_KINDS = ['posting', 'transfer', 'reversal', 'opening', 'down_payment', 'refund'] as const;
export type LedgerEntryKind = (typeof LEDGER_ENTRY_KINDS)[number];

/** A line on an account the reader can see. A reader holding only `ledger_read_owned` sees the lines on other accounts as one collapsed line per currency: `account` and `bucket` null, `label` 'Other accounts'. */
export const LedgerLineDTOSchema = z.object({
  account: z.string().nullable(),
  bucket: z.string().nullable(),
  amountMinor: z.string(),
  currency: z.string(),
  label: z.string().optional(),
});
export type LedgerLineDTO = z.infer<typeof LedgerLineDTOSchema>;

export const LedgerEntryDTOSchema = z.object({
  id: z.string().uuid(),
  seq: z.string(),
  kind: z.enum(LEDGER_ENTRY_KINDS),
  /** `idempotencyKey`, `reason` and `source` are absent for an owned reader on an entry that touches an account they cannot see. */
  idempotencyKey: z.string().optional(),
  reverses: z.string().uuid().nullable(),
  transferGroup: z.string().uuid().nullable(),
  reason: z.string().nullable().optional(),
  source: z.record(z.string(), z.unknown()).optional(),
  postedBy: z.string().uuid().nullable(),
  approvedBy: z.string().uuid().nullable(),
  historical: z.boolean(),
  effectiveAt: z.string(),
  createdAt: z.string(),
  lines: z.array(LedgerLineDTOSchema),
});
export type LedgerEntryDTO = z.infer<typeof LedgerEntryDTOSchema>;

export const LedgerEntryPageSchema = z.object({ items: z.array(LedgerEntryDTOSchema), nextCursor: z.string().nullable() });
export type LedgerEntryPage = z.infer<typeof LedgerEntryPageSchema>;

/** Newest first (by `seq`). `account` / `bucket` are keys; they keep the entries that have a line on them. */
export const LedgerEntryListQuerySchema = z.strictObject({
  before: z.string().min(1).max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  account: z.string().min(1).max(200).optional(),
  bucket: z.string().min(1).max(64).optional(),
  kind: z.enum(LEDGER_ENTRY_KINDS).optional(),
});
export type LedgerEntryListQuery = z.infer<typeof LedgerEntryListQuerySchema>;

export const LedgerBalanceDTOSchema = z.object({
  account: z.string(),
  bucket: z.string(),
  currency: z.string(),
  balanceMinor: z.string(),
  lineCount: z.number().int(),
  lastSeq: z.string(),
});
export type LedgerBalanceDTO = z.infer<typeof LedgerBalanceDTOSchema>;

/** The balances of ONE account (by key), optionally one bucket: the cache the poster maintains, never an aggregate over the workspace. */
export const LedgerBalanceQuerySchema = z.strictObject({
  account: z.string().min(1).max(200),
  bucket: z.string().min(1).max(64).optional(),
});
export type LedgerBalanceQuery = z.infer<typeof LedgerBalanceQuerySchema>;

/** One cached balance of an account in one bucket (amounts are integer minor units, as strings). */
export const LedgerAccountBalanceDTOSchema = z.object({ bucket: z.string(), currency: z.string(), balanceMinor: z.string() });
export type LedgerAccountBalanceDTO = z.infer<typeof LedgerAccountBalanceDTOSchema>;

export const LedgerAccountDTOSchema = z.object({
  key: z.string(),
  label: z.string(),
  system: z.boolean(),
  /** only with `balances=true` */
  balances: z.array(LedgerAccountBalanceDTOSchema).optional(),
});
export type LedgerAccountDTO = z.infer<typeof LedgerAccountDTOSchema>;

export const LedgerAccountPageSchema = z.object({ items: z.array(LedgerAccountDTOSchema), nextCursor: z.string().nullable() });
export type LedgerAccountPage = z.infer<typeof LedgerAccountPageSchema>;

/** Accounts by key, ascending; `after` is the cursor of the previous page. */
export const LedgerAccountListQuerySchema = z.strictObject({
  after: z.string().min(1).max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  balances: z.enum(['true', 'false']).optional(),
});
export type LedgerAccountListQuery = z.infer<typeof LedgerAccountListQuerySchema>;

export const LedgerStatementBucketDTOSchema = z.object({ bucket: z.string(), currency: z.string(), openingMinor: z.string(), closingMinor: z.string() });
export type LedgerStatementBucketDTO = z.infer<typeof LedgerStatementBucketDTOSchema>;

export const LedgerStatementLineDTOSchema = z.object({
  entryId: z.string().uuid(),
  seq: z.string(),
  kind: z.string(),
  effectiveAt: z.string(),
  bucket: z.string(),
  currency: z.string(),
  amountMinor: z.string(),
  /** the bucket's running balance after this line, from the period opening */
  runningMinor: z.string(),
  tag: z.string().nullable(),
});
export type LedgerStatementLineDTO = z.infer<typeof LedgerStatementLineDTOSchema>;

export const LedgerStatementPageSchema = z.object({
  account: z.string(),
  label: z.string(),
  buckets: z.array(LedgerStatementBucketDTOSchema),
  items: z.array(LedgerStatementLineDTOSchema),
  nextCursor: z.string().nullable(),
});
export type LedgerStatementPage = z.infer<typeof LedgerStatementPageSchema>;

/** Period on `effective_at`: `from` inclusive, `to` exclusive. Oldest first by entry seq. */
export const LedgerStatementQuerySchema = z.strictObject({
  bucket: z.string().min(1).max(64).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  after: z.string().min(1).max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type LedgerStatementQuery = z.infer<typeof LedgerStatementQuerySchema>;

/** POST accounts: a plain (non-system) account. `@` keys are the engine's; owner table / row are not settable over HTTP. */
export const LedgerAccountCreateRequestSchema = z.strictObject({
  // no comma and no edge whitespace: every created key can be named in the summary's comma separated `accounts` filter
  key: z
    .string()
    .min(1)
    .max(200)
    .refine((k) => !k.includes(',') && k === k.trim(), { message: 'key may not contain a comma or start or end with whitespace' }),
  label: z.string().min(1).max(200),
});
export type LedgerAccountCreateRequest = z.infer<typeof LedgerAccountCreateRequestSchema>;

export const LedgerAccountCreatedDTOSchema = z.object({ key: z.string(), label: z.string(), system: z.literal(false) });
export type LedgerAccountCreatedDTO = z.infer<typeof LedgerAccountCreatedDTOSchema>;

/** GET balances/summary: `accounts` (comma separated keys, at most 100) and `prefix` are exclusive; default is every non-system account. */
export const LedgerBalanceSummaryQuerySchema = z.strictObject({
  bucket: z.string().min(1).max(64).optional(),
  accounts: z.string().min(1).max(20000).optional(),
  prefix: z.string().min(1).max(200).optional(),
  includeSystem: z.enum(['true', 'false']).optional(),
});
export type LedgerBalanceSummaryQuery = z.infer<typeof LedgerBalanceSummaryQuerySchema>;

/** `scope` says what was summed: 'all' accounts (`ledger_read`) or only the 'owned' ones the reader can see (`ledger_read_owned`). */
export const LedgerBalanceSummaryDTOSchema = z.object({ bucket: z.string(), currency: z.string(), totalMinor: z.string(), accountCount: z.number().int(), scope: z.enum(['all', 'owned']) });
export type LedgerBalanceSummaryDTO = z.infer<typeof LedgerBalanceSummaryDTOSchema>;

/** GET accounts/:key/statement/export: the statement's filters without paging. */
export const LedgerStatementExportQuerySchema = z.strictObject({
  bucket: z.string().min(1).max(64).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});
export type LedgerStatementExportQuery = z.infer<typeof LedgerStatementExportQuerySchema>;

export const LedgerBucketDTOSchema = z.object({
  id: z.string().uuid(),
  key: z.string(),
  label: z.string(),
  currency: z.string(),
  allowNegative: z.boolean(),
  archived: z.boolean(),
});
export type LedgerBucketDTO = z.infer<typeof LedgerBucketDTOSchema>;

/** POST buckets: key and currency are fixed at creation (the database refuses changing them once lines exist). */
export const LedgerBucketCreateRequestSchema = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    label: z.string().min(1).max(200),
    // INR only until the ledger knows other currencies' minor units (an unchecked code would store amounts of an unknown scale)
    currency: z.literal('INR').default('INR'),
    allowNegative: z.boolean().default(false),
  })
  .strict();
export type LedgerBucketCreateRequest = z.infer<typeof LedgerBucketCreateRequestSchema>;

/** PATCH buckets/:id: label, allowNegative, archived. At least one field. */
export const LedgerBucketUpdateRequestSchema = z
  .object({
    label: z.string().min(1).max(200).optional(),
    allowNegative: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'at least one field' });
export type LedgerBucketUpdateRequest = z.infer<typeof LedgerBucketUpdateRequestSchema>;

export const LedgerSettingsDTOSchema = z.object({
  settlementBucketKey: z.string().nullable(),
  outstandingBucketKeys: z.array(z.string()),
  cutoverAt: z.string().nullable(),
});
export type LedgerSettingsDTO = z.infer<typeof LedgerSettingsDTOSchema>;

/** PUT settings replaces the whole row. The settlement bucket must be one of the outstanding buckets; every key a live bucket (the database checks). */
export const LedgerSettingsPutRequestSchema = z
  .object({
    settlementBucketKey: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).nullable(),
    outstandingBucketKeys: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(50),
    /** Absent = unchanged. The date is set by POST cutover only: a PUT may repeat the current value, anything else is 409 ledger_cutover_via_service. */
    cutoverAt: z.string().datetime().nullable().optional(),
  })
  .strict()
  .refine((b) => b.settlementBucketKey === null || b.outstandingBucketKeys.includes(b.settlementBucketKey), {
    message: 'settlementBucketKey must be one of outstandingBucketKeys',
    path: ['settlementBucketKey'],
  });
export type LedgerSettingsPutRequest = z.infer<typeof LedgerSettingsPutRequestSchema>;

export const LEDGER_MANUAL_STATES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export const LEDGER_MANUAL_KINDS = ['post', 'reverse'] as const;

export const LedgerManualRequestDTOSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(LEDGER_MANUAL_KINDS),
  /** `post`: {kind, lines, effectiveAt, source}; `reverse`: {entryId}. Frozen once filed. */
  payload: z.record(z.string(), z.unknown()),
  reason: z.string(),
  requestedBy: z.string().uuid(),
  state: z.enum(LEDGER_MANUAL_STATES),
  decidedBy: z.string().uuid().nullable(),
  decidedAt: z.string().nullable(),
  decisionNote: z.string().nullable(),
  entryId: z.string().uuid().nullable(),
  createdAt: z.string(),
});
export type LedgerManualRequestDTO = z.infer<typeof LedgerManualRequestDTOSchema>;

export const LedgerManualRequestPageSchema = z.object({ items: z.array(LedgerManualRequestDTOSchema), nextCursor: z.string().nullable() });
export type LedgerManualRequestPage = z.infer<typeof LedgerManualRequestPageSchema>;

/** POST manual-requests: a manual posting that waits for a second person. Amounts are integer minor-unit strings. */
export const LedgerManualPostRequestSchema = z
  .object({
    kind: z.enum(['posting', 'transfer']).default('posting'),
    lines: z
      .array(
        z
          .object({
            account: z.string().min(1).max(200),
            bucket: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
            amountMinor: z.string().max(21),
            currency: z.string().regex(/^[A-Z]{3}$/).optional(),
          })
          .strict(),
      )
      .min(2)
      .max(200),
    effectiveAt: z.string().datetime().optional(),
    reason: z.string().min(1).max(2000),
    source: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type LedgerManualPostRequest = z.infer<typeof LedgerManualPostRequestSchema>;

/** POST entries/:id/reverse: files a reverse request; the API never reverses on its own authority. */
export const LedgerReverseRequestSchema = z.object({ reason: z.string().min(1).max(2000) }).strict();
export type LedgerReverseRequest = z.infer<typeof LedgerReverseRequestSchema>;

export const LedgerManualDecisionSchema = z.object({ note: z.string().min(1).max(2000).optional() }).strict();
export type LedgerManualDecision = z.infer<typeof LedgerManualDecisionSchema>;

export const LedgerManualListQuerySchema = z.strictObject({
  state: z.enum(LEDGER_MANUAL_STATES).optional(),
  before: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type LedgerManualListQuery = z.infer<typeof LedgerManualListQuerySchema>;

// Openings (CE-L1 slice 4): recompute, drift list and drift review.
const MINOR_UNITS = /^(0|-?[1-9][0-9]{0,18})$/;
const BUCKET_KEY = /^[a-z][a-z0-9_]{0,63}$/;

/** POST openings/recompute. `asOf` (T) is when the old system produced `displayedMinor` (D); `expectedGeneration` is the latest generation the caller saw (0 for none). */
export const LedgerOpeningRecomputeRequestSchema = z
  .strictObject({
    account: z.string().min(1).max(200),
    asOf: z.string().datetime(),
    displayedMinor: z.string().regex(MINOR_UNITS),
    expectedGeneration: z.number().int().min(0).max(999_999_999),
    noHistory: z.boolean().optional(),
    split: z.array(z.strictObject({ bucket: z.string().regex(BUCKET_KEY), amountMinor: z.string().regex(MINOR_UNITS) })).max(50).optional(),
  });
export type LedgerOpeningRecomputeRequest = z.infer<typeof LedgerOpeningRecomputeRequestSchema>;

export const LedgerOpeningRecomputeResultSchema = z.object({
  generation: z.number().int(),
  unchanged: z.boolean(),
  entryId: z.string().uuid().nullable(),
  historyMinor: z.string(),
  liveMinor: z.string(),
  driftMinor: z.string(),
  sourceHash: z.string(),
});
export type LedgerOpeningRecomputeResult = z.infer<typeof LedgerOpeningRecomputeResultSchema>;

export const LEDGER_DRIFT_KINDS = ['drift', 'no_history'] as const;

export const LedgerDriftReviewDTOSchema = z.object({
  lineId: z.string().uuid(),
  reviewedBy: z.string().uuid(),
  note: z.string(),
  createdAt: z.string(),
});
export type LedgerDriftReviewDTO = z.infer<typeof LedgerDriftReviewDTOSchema>;

/** A live opening's drift line (`kind: drift`, acknowledgeable) or a live opening posted without history (`kind: no_history`, `lineId` null). */
export const LedgerDriftItemDTOSchema = z.object({
  kind: z.enum(LEDGER_DRIFT_KINDS),
  entryId: z.string().uuid(),
  lineId: z.string().uuid().nullable(),
  seq: z.string(),
  account: z.string(),
  generation: z.number().int(),
  bucket: z.string().nullable(),
  /** drift: the drift line; no_history: the displayed figure D. */
  amountMinor: z.string(),
  currency: z.string().nullable(),
  asOf: z.string(),
  review: LedgerDriftReviewDTOSchema.nullable(),
});
export type LedgerDriftItemDTO = z.infer<typeof LedgerDriftItemDTOSchema>;

export const LedgerDriftPageSchema = z.object({ items: z.array(LedgerDriftItemDTOSchema), nextCursor: z.string().nullable() });
export type LedgerDriftPage = z.infer<typeof LedgerDriftPageSchema>;

export const LedgerDriftListQuerySchema = z.strictObject({
  kind: z.enum(LEDGER_DRIFT_KINDS).default('drift'),
  account: z.string().min(1).max(200).optional(),
  acknowledged: z.enum(['true', 'false']).optional(),
  /** as-of (T) window, inclusive */
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  before: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type LedgerDriftListQuery = z.infer<typeof LedgerDriftListQuerySchema>;

export const LedgerDriftReviewRequestSchema = z.strictObject({ note: z.string().min(1).max(2000) });
export type LedgerDriftReviewRequest = z.infer<typeof LedgerDriftReviewRequestSchema>;

/** POST cutover. `at` (default: the database clock) is the cut-over instant; it may not be later than the database clock. After it no opening is posted or reversed. */
export const LedgerCutoverRequestSchema = z.strictObject({ at: z.string().datetime().optional() });
export type LedgerCutoverRequest = z.infer<typeof LedgerCutoverRequestSchema>;
export const LedgerCutoverResultSchema = z.object({
  cutoverAt: z.string(),
  /** True when the workspace was already cut over (the call changed nothing). */
  alreadyCutOver: z.boolean(),
  /** Accounts with a live opening that the final dry run checked. */
  accountsChecked: z.number().int().min(0),
});
export type LedgerCutoverResult = z.infer<typeof LedgerCutoverResultSchema>;

/** POST balances/verify (PAY-GAP-4): the balance cache is recomputed from the lines and rewritten; `drifted` counts the (account, bucket) pairs that differed. */
export const LedgerBalanceVerifyResultSchema = z.object({
  /** (account, bucket) pairs whose cached figures differed from the lines, or were missing or extra. 0: the cache was right. */
  drifted: z.number().int().min(0),
  /** True when `drifted > 0`: the cache was corrected and `ledger.balances.rebuilt` was audited. */
  repaired: z.boolean(),
});
export type LedgerBalanceVerifyResult = z.infer<typeof LedgerBalanceVerifyResultSchema>;
