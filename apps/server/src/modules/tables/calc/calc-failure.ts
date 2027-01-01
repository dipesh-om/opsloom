// What a failed calc job says about itself (Track R Task 50 review, L2): a code, never the error text. A Postgres error can embed
// a cell value (a unique or check violation, an invalid input syntax), so the text of a failure is not written to the audit log
// or the job ledger. The consumers log the class too, never the text.

/** The class of a failure: a platform error code, a Postgres SQLSTATE (5 characters), `timeout`, or `error`. */
export function failureCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && /^[a-z][a-z0-9_]{0,40}$/.test(code)) return code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return `pg_${code}`;
    if ((err as { name?: unknown }).name === 'AbortError') return 'aborted';
  }
  return 'error';
}

/** A failure with a safe message: the job it comes from and the class of the cause. Thrown in place of the original. */
export class CalcJobFailure extends Error {
  constructor(
    readonly job: 'calc_recompute' | 'calc_backfill',
    readonly cause_code: string,
  ) {
    super(`${job}_failed (${cause_code})`);
    this.name = 'CalcJobFailure';
  }
}

/** The reason an audit entry stores for a dead job: the code the job's own failure carried, else `unknown`. */
export function deadReason(job: 'calc_recompute' | 'calc_backfill', error: string): string {
  const m = new RegExp(`^${job}_failed \\(([a-z0-9_]+)\\)`).exec(error);
  return m ? `${job}_failed (${m[1]})` : `${job}_failed (unknown)`;
}
