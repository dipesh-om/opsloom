import type { CausedBy, QueueMessage, TraceContext } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from './schema.generated';

// Keyed by the Transaction object DbService hands to its callback; entries die with the transaction, so a trace cannot
// leak across one (no async-local memory is read at a send).
const BOUND = new WeakMap<object, TraceContext>();

/** (DbService only) binds the trace a transaction belongs to. */
export function bindTrace(tx: Transaction<DB>, trace: TraceContext): void {
  BOUND.set(tx, trace);
}

/** The trace bound to `tx`, or null (a scheduled or system transaction, or a test's raw Kysely transaction). */
export function traceOf(tx: Transaction<DB>): TraceContext | null {
  return BOUND.get(tx) ?? null;
}

/** The trace a queue message carries in its envelope, as a context for the worker transaction that handles it. */
export function traceFromMessage(msg: Pick<QueueMessage, 'traceId' | 'causedBy'>): TraceContext | undefined {
  return msg.traceId ? { traceId: msg.traceId, causedBy: msg.causedBy ?? null } : undefined;
}

/**
 * Stamps the trace bound to `tx` into `msg`'s envelope (the one choke point every app-side send goes through). A message
 * that already carries a trace keeps it: a resend or a replay must not take the sender's.
 */
export function stampTrace<M extends Pick<QueueMessage, 'traceId' | 'causedBy'>>(tx: Transaction<DB>, msg: M): M {
  if (msg.traceId) return msg;
  const t = traceOf(tx);
  if (!t) return msg;
  return { ...msg, traceId: t.traceId, causedBy: t.causedBy as CausedBy | null };
}

/** Moves the bound trace's `causedBy` to the step that is about to write the next one (no-op without a trace). */
export function setCausedBy(tx: Transaction<DB>, cause: CausedBy | null): void {
  const t = BOUND.get(tx);
  if (t) BOUND.set(tx, { ...t, causedBy: cause });
}

/**
 * Binds a trace to a transaction that is already open (a platform worker transaction that learns its trace from the row or
 * message it handles) and sets `wb.trace_id` in it, so the ledger column default and the stamped sends agree.
 */
export async function adoptTrace(tx: Transaction<DB>, trace: TraceContext): Promise<void> {
  BOUND.set(tx, trace);
  await sql`select set_config('wb.trace_id', ${trace.traceId}, true)`.execute(tx);
}
