import type { ErrorCode } from '@wb/types';
import { isErrorCode, PlatformError } from '../common/errors';
import { tryGetRequestContext } from '../common/request-context';

export interface PgErrorLike {
  code?: string;
  message?: string;
  constraint?: string;
  detail?: string;
}

/** Generic code per `PT4xx`/`PT5xx` family when a SQL helper raises a message that is not a catalog code. */
const FAMILY_FALLBACK: Record<string, ErrorCode> = {
  PT400: 'bad_request',
  PT401: 'unauthenticated',
  PT403: 'forbidden',
  PT404: 'not_found',
  PT409: 'conflict',
  PT422: 'validation_failed',
  PT429: 'rate_limited',
  PT503: 'not_ready',
};

/** A Postgres error (node-postgres `DatabaseError`): a 5-character SQLSTATE plus a severity. */
export const isPgError = (e: unknown): e is PgErrorLike & Error =>
  e instanceof Error && typeof (e as PgErrorLike).code === 'string' && /^[0-9A-Z]{5}$/.test((e as PgErrorLike).code!) &&
  'severity' in e;

/**
 * 02 §4: SQLSTATE `PT4xx` → `PlatformError` with the message as `code`; `23505` → `duplicate_key` (details
 * `{constraint}`); `23503` → `reference_missing`; `57014` → `statement_timeout`; `25006` → `break_glass_read_only` (403) for a break-glass actor only; `42501` `platform_forbidden` → `missing_permission` (403). Anything else → `internal` (the raw
 * message is never exposed; the filter logs the original).
 */
export function mapPgError(e: PgErrorLike): PlatformError {
  const code = e.code ?? '';
  const message = e.message ?? '';
  // SP-CB-07 `private.owner_delete_workspace`: the state refusals are 409s with a `reason` (checked before the generic PT409 fallback)
  if (code === 'PT409' && (message === 'runs_active' || message === 'workspace_not_active')) return new PlatformError('conflict', 'This workspace cannot be deleted in its current state.', { reason: message });
  if (/^PT\d{3}$/.test(code)) {
    if (isErrorCode(message)) return new PlatformError(message, message);
    const fallback = FAMILY_FALLBACK[code];
    if (fallback) return new PlatformError(fallback, message || fallback);
  }
  // a `private.platform_*` rank refusal (02 §12.4): the caller's role is below the helper's minimum (Postgres re-check under the guard)
  if (code === '42501' && message === 'platform_forbidden') return new PlatformError('missing_permission', 'Missing platform permission');
  if (code === '42501' && message === 'forbidden') return new PlatformError('forbidden', 'Forbidden');
  // SP-CB-07 `private.owner_delete_workspace`: typed confirmation mismatch (422) and the state refusals (409 with a `reason`)
  if (code === '22023' && message === 'confirmation_mismatch') return new PlatformError('confirmation_mismatch', 'The confirmation does not match the workspace key.');
  // read_only_sql_transaction: a write under a break-glass (read only) transaction. Mapped only when the current request's
  // actor is break-glass; a 25006 anywhere else (replica or read-tx misuse) is a server bug and stays `internal`.
  if (code === '25006' && tryGetRequestContext()?.actor?.breakGlass) return new PlatformError('break_glass_read_only', 'Break-glass access is read-only');
  switch (code) {
    case 'WB001':
      return new PlatformError('schema_changed', 'This table changed; reload and try again');
    case '23505':
      return new PlatformError('duplicate_key', 'A record with this key already exists', e.constraint ? { constraint: e.constraint } : undefined);
    case '23503':
      return new PlatformError('reference_missing', 'A referenced record does not exist');
    case '2BP01': // dependent_objects_still_exist: only a report's object (`r_<key>…`, named in the detail) is ours; any other dependency stays internal
      if (/\br_[a-z0-9_]+/.test(e.detail ?? '')) return new PlatformError('in_use_by_report', 'A report still reads this object');
      return new PlatformError('internal', 'Internal error');
    case '23502': // not_null_violation: a required value is missing
      return new PlatformError('invalid_values', 'A required value is missing');
    case '40P01': // deadlock_detected
    case '55P03': // lock_not_available (a lock_timeout)
      return new PlatformError('conflict', 'Another write holds a lock this one needs; try again', { reason: 'lock_contention', retryable: true });
    case '54000':
      // private.code_seq_next: every code AAAA0001 .. ZZZZ9999 of a code_sequence column has been handed out
      if (message === 'code_sequence_exhausted') return new PlatformError('conflict', 'The code sequence is exhausted; no further codes can be issued', { reason: 'code_sequence_exhausted' });
      return new PlatformError('internal', 'Internal error');
    case '57014':
      return new PlatformError('statement_timeout', 'The query took too long');
    default:
      return new PlatformError('internal', 'Internal error');
  }
}
