import { AsyncLocalStorage } from 'node:async_hooks';

const SUPPRESSED = new AsyncLocalStorage<true>();

/**
 * Runs `fn` with `FunctionsService.invoke` writing no `function_results` row, however deep the call comes from (a mapping
 * transform, an `on_create` start check, a `create_row` effect's own `on_create`, a fired transition's checks). The row is
 * written in its own transaction, so a savepoint that is rolled back (an Inflow dry run) cannot undo it: the writer is told
 * not to write it at all. Scoped to the async call chain of `fn`, so nothing outside it is affected.
 */
export function withoutFunctionAudit<T>(fn: () => Promise<T>): Promise<T> {
  return SUPPRESSED.run(true, fn);
}

export function functionAuditSuppressed(): boolean {
  return SUPPRESSED.getStore() === true;
}
