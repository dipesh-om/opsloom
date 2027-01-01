import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

export interface PagedChunksOptions {
  tableId: string;
  chunks: string[][];
  /** The message's `withWorker`. */
  run: <T>(fn: (tx: Transaction<DB>) => Promise<T>) => Promise<T>;
  /** Read in the transaction, under the shared lock: is this message still the one that owns the work? */
  isCurrent: (tx: Transaction<DB>) => Promise<boolean>;
  /** One chunk's writes; answers the ids left alone because their state locks a calculated column. */
  writeChunk: (tx: Transaction<DB>, ids: string[]) => Promise<string[]>;
  /** In the transaction of the LAST chunk, after its writes. */
  onLastChunk: (tx: Transaction<DB>, frozen: readonly string[]) => Promise<void>;
  /** In a current transaction when time ran out: pass the rest on from `lastDoneId`. */
  handOff: (tx: Transaction<DB>, lastDoneId: string) => Promise<void>;
  auditStale: () => Promise<void>;
  /** Filled with the skipped ids of every committed chunk; the caller's audit closures read it. */
  locked: string[];
  now: () => number;
  startedAt: number;
  budgetMs: number;
  signal: AbortSignal;
  hooks?: { beforeChunk?(ids: string[]): Promise<void>; afterChunk?(ids: string[]): Promise<void> };
}

type Chunk = { state: 'ok'; locked: string[] } | { state: 'stale' };

/**
 * The chunk loop the calc recompute and calc backfill consumers share (E15): one page of ids, cut into chunks, each chunk in its own
 * transaction under the table's shared advisory lock and only while the message is still current.
 *
 * - Out of time (checked BEFORE a chunk, so a message always finishes what it started): `handOff` runs, in a current transaction,
 *   with the last finished id. The first chunk always runs, so every message makes progress.
 * - A chunk whose message went stale writes nothing, and `auditStale` records the rows already found frozen.
 * - `locked` only ever holds ids of chunks that COMMITTED: a chunk returns its own skipped ids, and `onLastChunk` gets them for the
 *   audit written in the same transaction.
 */
export async function pagedChunks(o: PagedChunksOptions): Promise<void> {
  const lockTable = (tx: Transaction<DB>) => sql`select pg_advisory_xact_lock_shared(hashtextextended(${o.tableId}::text, 0))`.execute(tx);
  for (const [k, ids] of o.chunks.entries()) {
    if (k > 0 && (o.now() - o.startedAt >= o.budgetMs || o.signal.aborted)) {
      const last = o.chunks[k - 1]!.at(-1)!;
      const handed = await o.run(async (tx) => {
        await lockTable(tx);
        if (!(await o.isCurrent(tx))) return false;
        await o.handOff(tx, last);
        return true;
      });
      if (!handed) await o.auditStale();
      return;
    }
    await o.hooks?.beforeChunk?.(ids);
    const lastChunk = k === o.chunks.length - 1;
    const res: Chunk = await o.run(async (tx) => {
      await lockTable(tx);
      if (!(await o.isCurrent(tx))) return { state: 'stale' as const };
      const frozen = await o.writeChunk(tx, ids);
      if (lastChunk) await o.onLastChunk(tx, frozen);
      return { state: 'ok' as const, locked: frozen };
    });
    if (res.state === 'stale') {
      await o.auditStale();
      return;
    }
    o.locked.push(...res.locked); // the chunk committed: only now are its skipped rows part of the run
    await o.hooks?.afterChunk?.(ids);
  }
}
