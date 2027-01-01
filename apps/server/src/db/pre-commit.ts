import type { Transaction } from 'kysely';
import { PlatformError } from '../common/errors';
import type { DB } from './schema.generated';

/**
 * Work that must run as the last statements of a transaction, just before `COMMIT`. It receives the value the wrapper's
 * callback returned (Task 13g: `IdempotencyService.bind` stores it as the replayable response).
 */
export type PreCommitHook = (result: unknown) => Promise<void>;

export interface PreCommitOptions {
  /**
   * Run after every hook registered without `last` (in registration order among `last` hooks). The `queue_ready` flag
   * insert (Rev 7b F1) is a `last` hook, so it is the final statement before `COMMIT`.
   */
  last?: boolean;
}

interface HookList {
  hooks: PreCommitHook[];
  last: PreCommitHook[];
  closed: boolean;
}

// Keyed by the Transaction object DbService hands to its callback; entries die with the transaction.
const LISTS = new WeakMap<object, HookList>();

/**
 * Registers `hook` to run inside `tx` after the wrapper's callback has returned and before `COMMIT` (shared by the
 * queue_ready flags, Task 13a, and idempotency, Task 13g). A rolled-back transaction runs none; a hook that throws
 * rolls the transaction back. Returns false when `tx` is not a DbService transaction (e.g. a test's raw Kysely
 * transaction): the caller then does its work immediately. Registering after the hooks have run throws `internal`.
 */
export function beforeCommit(tx: Transaction<DB>, hook: PreCommitHook, opts: PreCommitOptions = {}): boolean {
  const list = LISTS.get(tx);
  if (!list) return false;
  if (list.closed) throw new PlatformError('internal', 'beforeCommit after the pre-commit hooks ran');
  (opts.last ? list.last : list.hooks).push(hook);
  return true;
}

/** (DbService only) opens the hook list of a new transaction. */
export function openPreCommit(tx: Transaction<DB>): void {
  LISTS.set(tx, { hooks: [], last: [], closed: false });
}

/**
 * (DbService only) runs the hooks: every plain hook, then the `last` hooks, each in registration order. A hook may
 * register further hooks while running; they run in this pass (a plain one before the remaining `last` hooks). Then
 * the list is closed. `result` is the wrapper callback's return value, passed to every hook.
 */
export async function runPreCommit(tx: Transaction<DB>, result?: unknown): Promise<void> {
  const list = LISTS.get(tx);
  if (!list) return;
  for (let hook = list.hooks.shift() ?? list.last.shift(); hook; hook = list.hooks.shift() ?? list.last.shift()) {
    await hook(result);
  }
  list.closed = true;
}
