import type { CheckFinding, Verdict } from '@wb/types';

/** At most this many record keys per finding (the same cap as the data-safety checks). */
export const KEYS = 20;

/** A finding of a plan check: codes, ids, keys and counts only, never a value of a field, a row, a secret or a URL. */
export const finding = (check: string, verdict: Verdict, objectId: string, code: string, message: string, count?: number, recordKeys?: readonly string[]): CheckFinding => ({
  check,
  verdict,
  objectId,
  code,
  message,
  ...(count !== undefined ? { count } : {}),
  ...(recordKeys !== undefined && recordKeys.length > 0 ? { recordKeys: recordKeys.slice(0, KEYS) } : {}),
});
