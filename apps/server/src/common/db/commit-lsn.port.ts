// A-owned seam over N's `DbService.lastCommitLsn()` (Rev 7 H2/F11). N's method is synchronous and returns the highest
// commit LSN recorded in the CURRENT REQUEST's context (`string | null`). A needs it in queue handlers, right after a
// `withDdl` transaction committed. N's runner opens no request context for a job, so in most jobs `withDdl` records
// nothing and `lastCommitLsn()` is null. The inflow page and CSV workers are the exception: they run `perform` and
// `finish` in `runInJobScope`, where `DbService` does record the LSN (nothing reads it there). The fallback stays
// (`PrimaryCommitLsn`, commit-lsn.fallback.ts): a valid upper bound. Replace it if N ever runs handlers inside a
// request context; then `{provide: COMMIT_LSN, useExisting: DbService}` is the whole change.

export const COMMIT_LSN = Symbol('COMMIT_LSN');

export interface CommitLsnPort {
  /** An LSN at or after the last writing transaction that committed on this connection path, or null. */
  lastCommitLsn(): string | null | Promise<string | null>;
}
