import { Logger } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { PlatformError } from '../common/errors';
import type { DB } from './schema.generated';

/**
 * Work to do once, after the transaction that registered it has COMMITTED (realtime pushes, cache invalidation, other
 * best-effort side effects). May be async; it runs outside the transaction and outside the pool client.
 */
export type AfterCommitCallback = () => void | Promise<void>;

/** A callback that has not settled after this long is abandoned (logged); the next callback runs. */
export const AFTER_COMMIT_TIMEOUT_MS = 30_000;

interface CallbackList {
  requestId: string;
  callbacks: AfterCommitCallback[];
  closed: boolean;
}

// Keyed by the Transaction object DbService hands to its callback, like the pre-commit hooks; entries die with it.
const LISTS = new WeakMap<object, CallbackList>();
const logger = new Logger('AfterCommit');

/**
 * Registers `fn` to run ONCE after `tx` COMMITS, in registration order (after the commit LSN was recorded and the
 * connection released, so `fn` may open its own transactions and read `DbService.lastCommitLsn()`). Nothing runs when
 * the transaction rolls back (the wrapper's callback throws, a pre-commit hook throws, COMMIT fails, a retry loop
 * re-runs the wrapper's callback: only the attempt that committed keeps its callbacks) or, inside an EventBus listener /
 * `onDead`, when the savepoint of that listener rolls back. A throwing callback is logged and never fails the committed
 * work. Not durable: a crash after COMMIT loses the callback (use the jobs outbox for guaranteed work).
 *
 * Returns false when `tx` is not a DbService transaction (e.g. a test's raw Kysely transaction): the callback is then
 * NOT registered and the caller decides. Registering after the transaction finished (committed OR rolled back) throws `internal`.
 */
export function afterCommit(tx: Transaction<DB>, fn: AfterCommitCallback): boolean {
  const list = LISTS.get(tx);
  if (!list) return false;
  if (list.closed) throw new PlatformError('internal', 'afterCommit after the transaction finished');
  list.callbacks.push(fn);
  return true;
}

/** (DbService only) opens the callback list of a new transaction. */
export function openAfterCommit(tx: Transaction<DB>, requestId: string): void {
  LISTS.set(tx, { requestId, callbacks: [], closed: false });
}

/** (DbService only) no more registrations: the transaction's body is over. Returns what was registered. */
export function closeAfterCommit(tx: Transaction<DB>): AfterCommitCallback[] {
  const list = LISTS.get(tx);
  if (!list) return [];
  list.closed = true;
  return list.callbacks.splice(0);
}

/** (Savepoints) how many callbacks `tx` holds now; pass it to `afterCommitRollbackTo` when the savepoint rolls back. */
export function afterCommitMark(tx: Transaction<DB>): number {
  return LISTS.get(tx)?.callbacks.length ?? 0;
}

/** (Savepoints) drops the callbacks registered since `mark`: their savepoint was rolled back. */
export function afterCommitRollbackTo(tx: Transaction<DB>, mark: number): void {
  const list = LISTS.get(tx);
  if (list && list.callbacks.length > mark) list.callbacks.length = mark;
}

/**
 * (DbService only) runs the callbacks of a committed transaction, awaited one after the other, each behind its own
 * error boundary and `AFTER_COMMIT_TIMEOUT_MS`. Never throws.
 */
export async function runAfterCommit(callbacks: AfterCommitCallback[], requestId: string): Promise<void> {
  for (const [i, fn] of callbacks.entries()) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${AFTER_COMMIT_TIMEOUT_MS} ms`)), AFTER_COMMIT_TIMEOUT_MS);
        timer.unref();
      });
      await Promise.race([Promise.resolve().then(fn), timeout]);
    } catch (err) {
      const text = err instanceof Error ? err.message || err.name : String(err);
      logger.warn(`afterCommit callback #${i + 1} failed (request ${requestId}): ${text.slice(0, 200)}`);
    } finally {
      clearTimeout(timer);
    }
  }
}
