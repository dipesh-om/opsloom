// Which cleanup failures are known and expected, so cleanup says so once instead of warning on every sweep.

/** The platform error code of a thrown client error (`PlatformError.code`), or ''. */
export function errorCode(err: unknown): string {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code ?? '') : '';
}

/**
 * Purging a table whose workflow ever started a run fails with `reference_missing`: `workflow_runs.status_column_fkey` points at the table's
 * status column and has no cascade, and no endpoint deletes or cancels a run. The table stays archived (out of search and the module list)
 * and its module cannot be deleted (`module_not_empty`) until the server's `purgeTable` removes the table's runs (follow-up task).
 */
export const PURGE_BLOCKED_BY_RUNS = 'reference_missing';
export const MODULE_NOT_EMPTY = 'module_not_empty';

/** What to do with a failed `step` of cleanup: the message to log (once per kind), or null to stay silent. */
export function cleanupWarning(step: 'purge' | 'delete-module', err: unknown, said: Set<string>): string | null {
  const code = errorCode(err);
  if (step === 'purge' && code === PURGE_BLOCKED_BY_RUNS) {
    if (said.has(code)) return null;
    said.add(code);
    return `a fixture table cannot be purged (${err instanceof Error ? err.message : code}); likely it has workflow runs (workflow_runs.status_column_fkey, no cascade; the error carries no constraint name). It stays archived and its module stays. Said once per process, so check the server log if other tables fail the same way.`;
  }
  if (step === 'delete-module' && code === MODULE_NOT_EMPTY) return null; // the consequence of the above
  return `${step} failed: ${err instanceof Error ? err.message : String(err)}`;
}
