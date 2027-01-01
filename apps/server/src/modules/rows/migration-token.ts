import type { TableMeta } from '@wb/types';
import { PlatformError } from '../../common/errors';

/**
 * CE-M1: the capability that lets `RowWriter` write with origin `migration` (no events, no `on_create` runs, no outbox).
 * Instances are made only by `mintMigrationToken`, which only `modules/migration/**` may import (an architecture test pins it),
 * after the migration window, the migration key and the batch have all been checked. A token is registered here when minted
 * and `RowWriter` accepts only a registered one for its own workspace, so a structurally similar object (a forged one, one
 * from a request) is refused.
 */
export class MigrationWriteToken {
  /** What one migration call (one transaction) has already established; see `MigrationWriteMemo`. */
  readonly memo: MigrationWriteMemo = newMigrationWriteMemo();

  private constructor(
    readonly workspaceId: string,
    readonly batchId: string,
    /** The reserved system user: `wb.actor` of the batch's row writes. */
    readonly systemUserId: string,
  ) {}
}

/**
 * T11b: facts a single migration call (one transaction, one token) establishes once instead of once per row. Every entry is only a
 * fact that cannot change for the rest of that transaction, or one that fails closed if it did:
 *  - `locked`: the table's shared DDL lock is held until the transaction ends, so taking it again is a no-op, and no DDL can commit
 *    meanwhile, so the `meta` loaded after taking it stays the fresh one for the whole call;
 *  - `targetMeta`: a link target's meta (the table-ref guard still refuses a stale one);
 *  - `linkOk`/`memberOk`/`adopted`: positive answers only (a link target that exists and is visible, an active member, a run this batch
 *    adopted); a negative answer is never kept;
 *  - `rows`/`history`: what one batched read found for the ids of the request, taken once the call holds the claims and before any
 *    row of it is written (the rows call refuses an id twice, so it is the state the per-row read would have seen; an adoption call may write one row twice, for two workflows, so the writer uses an entry once and then marks it `spent`: a later write of that row reads it live);
 *  - `txTime`: `transaction_timestamp()`, constant within the transaction.
 * The memo is deliberately a plain object: only `modules/migration`, the adoption service and `RowWriter` can reach a token (an architecture test pins who may mint one), and each of them fills or reads only its own entries. Nothing here widens what a migration write may do; it only skips repeating a read.
 */
export interface MigrationWriteMemo {
  readonly locked: Set<string>;
  readonly meta: Map<string, TableMeta>;
  readonly targetMeta: Map<string, TableMeta>;
  readonly access: Map<string, Promise<unknown>>;
  readonly linkOk: Set<string>;
  readonly memberOk: Set<string>;
  readonly adopted: Set<string>;
  /** table id -> row id -> the row (archived or not) as the batched read found it; an id that is missing was not found. */
  readonly rows: Map<string, Map<string, Record<string, unknown>>>;
  /** table id -> row id -> its row_history counts; an id that is missing has no history. */
  readonly history: Map<string, Map<string, { total: number; other: number }>>;
  /** `table id:row id` of a row a write has consumed from `rows`/`history`: after its own write those no longer describe it. */
  readonly spent: Set<string>;
  txTime: Date | string | null;
}

function newMigrationWriteMemo(): MigrationWriteMemo {
  return {
    locked: new Set(),
    meta: new Map(),
    targetMeta: new Map(),
    access: new Map(),
    linkOk: new Set(),
    memberOk: new Set(),
    adopted: new Set(),
    rows: new Map(),
    history: new Map(),
    spent: new Set(),
    txTime: null,
  };
}

const minted = new WeakSet<MigrationWriteToken>();

/** The only way to make a token (the constructor is private and there is no static factory). */
export function mintMigrationToken(workspaceId: string, batchId: string, systemUserId: string): MigrationWriteToken {
  const make = MigrationWriteToken as unknown as new (workspaceId: string, batchId: string, systemUserId: string) => MigrationWriteToken;
  const t = new make(workspaceId, batchId, systemUserId);
  minted.add(t);
  return t;
}

/** Throws `internal` unless `token` is a minted token for `workspaceId`. */
export function assertMigrationToken(token: unknown, workspaceId: string): asserts token is MigrationWriteToken {
  if (!(token instanceof MigrationWriteToken) || !minted.has(token) || token.workspaceId !== workspaceId) {
    throw new PlatformError('internal', 'The migration origin requires a migration batch token');
  }
}
