import { isUuid } from '@wb/types';

// The message of the `calc_recompute` job (Track R Task 50), shared by its producers (a rule publish in rules/, a column
// type change in tables/) and its consumer (rules/calc-recompute.consumer.ts). Pure: no Nest, no database.

export const CALC_RECOMPUTE_KIND = 'calc_recompute';

export interface CalcRecomputePayload {
  tableId: string;
  columnKey: string;
  /** Only rows whose `asOf` is on or after this date; null = every live row (a type or precision change). */
  fromDate: string | null;
  /** The published rule and version that started the run (null for a type change); only named in the log and audit. */
  ruleKey: string | null;
  versionNo: number | null;
  /** `md5(calc::text)` of the column when the run was asked for; a column with another calc makes the message stale. Null = not checked. */
  calcHash: string | null;
  /** The keyset cursor (`id > afterId`); null = from the start. */
  afterId: string | null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HASH_RE = /^[0-9a-f]{32}$/;
const KEY_LIMIT = 200;

const isDate = (s: string): boolean => DATE_RE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

/** The payload, validated: ids are uuids, the date a real date, the hash an md5. Nothing in it is SQL. Null when it is not. */
export function parseCalcRecomputePayload(raw: unknown): CalcRecomputePayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.tableId !== 'string' || !isUuid(p.tableId)) return null;
  if (typeof p.columnKey !== 'string' || p.columnKey.length === 0 || p.columnKey.length > KEY_LIMIT) return null;
  if (p.fromDate != null && (typeof p.fromDate !== 'string' || !isDate(p.fromDate))) return null;
  if (p.ruleKey != null && (typeof p.ruleKey !== 'string' || p.ruleKey.length > KEY_LIMIT)) return null;
  if (p.versionNo != null && (typeof p.versionNo !== 'number' || !Number.isInteger(p.versionNo) || p.versionNo < 1)) return null;
  if (p.calcHash != null && (typeof p.calcHash !== 'string' || !HASH_RE.test(p.calcHash))) return null;
  if (p.afterId != null && (typeof p.afterId !== 'string' || !isUuid(p.afterId))) return null;
  return {
    tableId: p.tableId.toLowerCase(),
    columnKey: p.columnKey,
    fromDate: (p.fromDate as string | null | undefined) ?? null,
    ruleKey: (p.ruleKey as string | null | undefined) ?? null,
    versionNo: (p.versionNo as number | null | undefined) ?? null,
    calcHash: (p.calcHash as string | null | undefined) ?? null,
    afterId: p.afterId ? (p.afterId as string).toLowerCase() : null,
  };
}

const AFTER_SUFFIX = /:after:[0-9a-f-]{36}$/;

/** The idempotency key of a run's first message: every later page of the run hangs off it. */
export const recomputeBaseKey = (idempotencyKey: string): string => idempotencyKey.replace(AFTER_SUFFIX, '');

/** The idempotency key of the page after `afterId` of the run `baseKey` (null = the first page, the base key itself). */
export const recomputePageKey = (baseKey: string, afterId: string | null): string => (afterId === null ? baseKey : `${baseKey}:after:${afterId}`);

const LOCKED_NOTE_IDS = 20;

/** What the audit entry of rows a recompute left alone (state lock) says: counts and ids, never a cell. */
export function lockedRowsNote(
  from: { tableId: string; columnKey: string; ruleKey: string | null; versionNo: number | null },
  rowIds: readonly string[],
): { tableId: string; columnKey: string; ruleKey: string | null; versionNo: number | null; reason: 'state_locked'; count: number; rowIds: string[] } {
  return { tableId: from.tableId, columnKey: from.columnKey, ruleKey: from.ruleKey, versionNo: from.versionNo, reason: 'state_locked', count: rowIds.length, rowIds: rowIds.slice(0, LOCKED_NOTE_IDS) };
}
