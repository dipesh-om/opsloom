import type { Transaction } from 'kysely';
import type { DB } from '../db/schema.generated';
import { txWorkspace } from '../db/metadata-cache';
import { PlatformError } from './errors';
import type { TenantContext } from './request-context';

/**
 * Thrown when a transaction-composable (`...InTx`) helper is handed a transaction that was not opened for `ctx.workspaceId`.
 * It is a programming error of the caller (a code `internal`, HTTP 500), never a user error. The message names no workspace id.
 */
export class TxWorkspaceMismatchError extends PlatformError {
  constructor() {
    super('internal', 'The transaction was not opened for the workspace of this context');
    this.name = 'TxWorkspaceMismatchError';
  }
}

/**
 * Call first in every `...InTx` helper: the transaction must have been opened (`withTenant`, `withDdl`, `withWorker`) for
 * `ctx.workspaceId`. Free: `DbService` records the workspace of each transaction it opens (`registerTx`), so this reads an
 * in-memory map and costs no round trip. A transaction `DbService` did not open for a workspace (`withUser`, a break-glass
 * session, a hand-made one) is refused too, on purpose: break-glass is read-only and `withUser` / `withPlatform` act in no workspace of their own,
 * so none of them may run a config helper. Workspace ids are compared lower-cased. Throws before any read or write.
 */
export function assertTxWorkspace(tx: Transaction<DB>, ctx: TenantContext): void {
  if (txWorkspace(tx)?.toLowerCase() !== ctx.workspaceId.toLowerCase()) throw new TxWorkspaceMismatchError();
}
