import { Injectable, Logger } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import type { CallOutcome } from './call-phases';
import { classifyResponse } from './classify';

// Track O Task 16b (Rev 7 H7): the per-operation circuit breaker. State lives in `circuit_breakers`
// (workspace_id, operation_key = '<connector>.<operation>'), so it is shared by every server process and is keyed by
// workspace: tenants never see or influence each other. It stores a state, a failure count and a timestamp, never a
// secret, a request or a response body.

export const BREAKER_THRESHOLD = 5;
export const BREAKER_OPEN_SECONDS = 60;
const OPEN_MS = BREAKER_OPEN_SECONDS * 1000;

type BreakerState = 'closed' | 'open' | 'half_open';
export interface BreakerRow {
  state: BreakerState;
  consecutiveFailures: number;
  openedAt: Date | null;
}

export type BreakerDecision = { allowed: true; probe: boolean } | { allowed: false; retryAfterSeconds: number };

export interface MutateOptions {
  /** Insert the row first (closed, 0 failures) when it does not exist. */
  create?: boolean;
  /** `skip`: a row locked by another transaction is not waited for (`mutate` answers `locked`, `fn` is not called). */
  lock?: 'wait' | 'skip';
  /** With the caller's transaction: a lock wait longer than this fails the statement (rolled back to its savepoint). */
  lockTimeoutMs?: number;
}

/**
 * Persistence of the breaker rows. `mutate` runs `fn(row, now)` on the row while it is locked against concurrent mutators;
 * `now` is the DATABASE clock (every process agrees on it); `fn` returns the new row to write or null for "no change".
 * `tx`, when given, is the caller's transaction: no connection of its own is opened, and the change commits or rolls back with it.
 */
export interface BreakerStore {
  read(ws: string, key: string, tx?: Transaction<DB>): Promise<BreakerRow | null>;
  mutate(ws: string, key: string, opts: MutateOptions, fn: (row: BreakerRow | null, now: Date) => BreakerRow | null, tx?: Transaction<DB>): Promise<'applied' | 'locked'>;
}

/**
 * Whether an outcome counts for the breaker (follows the response class, Rev 7b F2): `false` = a failure (`retryable` or
 * `unknown`: transport error, timeout, HTTP 5xx, 429), `true` = the upstream is alive (a response of class `permanent`:
 * any other HTTP answer, 4xx and a false `success_condition` included), `null` = not recorded: an SSRF block or an
 * input/render error, and an attempt aborted by the caller's signal, before or during the exchange (it is our deadline, not an
 * upstream failure; `finishCall` hands a probe's half-open slot back).
 */
export function countableOutcome(outcome: CallOutcome): boolean | null {
  if (outcome.kind === 'error') return outcome.blocked || outcome.aborted === true ? null : false;
  return classifyResponse(outcome.result, true) === 'permanent' ? true : false;
}

const RECORD_LOCK_TIMEOUT_MS = 500;

export class CircuitBreaker {
  constructor(private readonly store: BreakerStore) {}

  /**
   * No row or `closed`: allowed (a plain read). `open` past its window (or a `half_open` whose probe never reported for a
   * whole window): exactly one caller, the one whose locked update wins, becomes the probe. Otherwise refused with the
   * remaining seconds (at least 1). A row another transaction holds locked (someone is electing or recording right now) is
   * never waited for: refused, 1 second. With `tx` (what `prepareCall` passes) everything runs on the caller's transaction,
   * so a gated call uses ONE pool connection; without it the check is its own short statement. An election made in `tx`
   * is undone if `tx` rolls back (a prepare that fails after the gate does not strand a half-open breaker).
   */
  async check(ws: string, operationKey: string, tx?: Transaction<DB>): Promise<BreakerDecision> {
    const seen = await this.store.read(ws, operationKey, tx);
    if (!seen || seen.state === 'closed') return { allowed: true, probe: false };
    let decision: BreakerDecision = { allowed: true, probe: false };
    const r = await this.store.mutate(
      ws,
      operationKey,
      { lock: 'skip' },
      (row, now) => {
        if (!row || row.state === 'closed') {
          decision = { allowed: true, probe: false };
          return null;
        }
        const elapsed = row.openedAt ? now.getTime() - row.openedAt.getTime() : Number.POSITIVE_INFINITY;
        if (elapsed >= OPEN_MS) {
          decision = { allowed: true, probe: true };
          return { state: 'half_open', consecutiveFailures: row.consecutiveFailures, openedAt: now };
        }
        decision = { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((OPEN_MS - elapsed) / 1000)) };
        return null;
      },
      tx,
    );
    return r === 'locked' ? { allowed: false, retryAfterSeconds: 1 } : decision;
  }

  /**
   * Called for countable outcomes only (see `countableOutcome`). `ok` resets to closed and writes nothing when there is
   * nothing to reset (no hot row on the happy path); a failure counts, opens at the threshold, and reopens a half-open
   * breaker with a fresh `opened_at`. `tx` (additive to the frozen signature): `finishCall`'s transaction, where a lock
   * wait is capped at 500 ms so a hot row never stalls a finish (the timeout is an error the caller swallows).
   */
  async record(ws: string, operationKey: string, ok: boolean, tx?: Transaction<DB>): Promise<void> {
    const opts = { lock: 'wait', lockTimeoutMs: RECORD_LOCK_TIMEOUT_MS } as const;
    if (ok) {
      const seen = await this.store.read(ws, operationKey, tx);
      if (!seen || (seen.state === 'closed' && seen.consecutiveFailures === 0)) return;
      await this.store.mutate(ws, operationKey, opts, (row) => (row ? { state: 'closed', consecutiveFailures: 0, openedAt: null } : null), tx);
      return;
    }
    await this.store.mutate(
      ws,
      operationKey,
      { ...opts, create: true },
      (row, now) => {
        const cur = row ?? { state: 'closed' as const, consecutiveFailures: 0, openedAt: null };
        const failures = cur.consecutiveFailures + 1;
        if (cur.state === 'half_open') return { state: 'open', consecutiveFailures: failures, openedAt: now };
        if (cur.state === 'closed') return failures >= BREAKER_THRESHOLD ? { state: 'open', consecutiveFailures: failures, openedAt: now } : { state: 'closed', consecutiveFailures: failures, openedAt: null };
        return { state: 'open', consecutiveFailures: failures, openedAt: cur.openedAt };
      },
      tx,
    );
  }

  /**
   * A probe whose outcome tells nothing about the upstream (an SSRF block, a render error): hand the half-open slot back by
   * reopening with an already expired window, so the next caller elects itself instead of waiting 60 s.
   */
  async release(ws: string, operationKey: string, tx?: Transaction<DB>): Promise<void> {
    await this.store.mutate(
      ws,
      operationKey,
      { lock: 'wait', lockTimeoutMs: RECORD_LOCK_TIMEOUT_MS },
      (row, now) => (row && row.state === 'half_open' ? { state: 'open', consecutiveFailures: row.consecutiveFailures, openedAt: new Date(now.getTime() - OPEN_MS) } : null),
      tx,
    );
  }
}

interface RawRow {
  state: BreakerState;
  consecutive_failures: number;
  opened_at: Date | null;
}
const toRow = (r: RawRow | undefined): BreakerRow | null => (r ? { state: r.state, consecutiveFailures: r.consecutive_failures, openedAt: r.opened_at } : null);

/** The real store: `withWorker(ws)` statements of its own, or the caller's transaction (inside a savepoint). */
@Injectable()
export class PgBreakerStore implements BreakerStore {
  readonly #log = new Logger('CircuitBreaker');

  constructor(private readonly db: DbService) {}

  read(ws: string, key: string, tx?: Transaction<DB>): Promise<BreakerRow | null> {
    return this.#in(ws, tx, undefined, async (t) => toRow((await sql<RawRow>`select state, consecutive_failures, opened_at from public.circuit_breakers where workspace_id = ${ws}::uuid and operation_key = ${key}`.execute(t)).rows[0]));
  }

  mutate(ws: string, key: string, opts: MutateOptions, fn: (row: BreakerRow | null, now: Date) => BreakerRow | null, tx?: Transaction<DB>): Promise<'applied' | 'locked'> {
    return this.#in(ws, tx, opts.lockTimeoutMs, async (t) => {
      const now = (await sql<{ now: Date }>`select clock_timestamp() as now`.execute(t)).rows[0].now;
      if (opts.create) await sql`insert into public.circuit_breakers (workspace_id, operation_key) values (${ws}::uuid, ${key}) on conflict do nothing`.execute(t);
      const lock = opts.lock === 'skip' ? sql`for update skip locked` : sql`for update`;
      const found = (await sql<RawRow>`select state, consecutive_failures, opened_at from public.circuit_breakers where workspace_id = ${ws}::uuid and operation_key = ${key} ${lock}`.execute(t)).rows[0];
      if (!found && opts.lock === 'skip' && (await sql`select 1 from public.circuit_breakers where workspace_id = ${ws}::uuid and operation_key = ${key}`.execute(t)).rows.length > 0) return 'locked' as const;
      const next = fn(toRow(found), now);
      if (next) {
        await sql`update public.circuit_breakers set state = ${next.state}, consecutive_failures = ${next.consecutiveFailures}, opened_at = ${next.openedAt}
          where workspace_id = ${ws}::uuid and operation_key = ${key}`.execute(t);
      }
      return 'applied' as const;
    });
  }

  /** In the caller's transaction a failing statement must not abort it: each access is a savepoint (and a lock wait is capped). */
  async #in<T>(ws: string, tx: Transaction<DB> | undefined, lockTimeoutMs: number | undefined, fn: (t: Transaction<DB>) => Promise<T>): Promise<T> {
    if (!tx) return this.db.withWorker(ws, 'circuit-breaker', fn);
    await sql`savepoint wb_breaker`.execute(tx);
    try {
      let prev: string | null = null;
      if (lockTimeoutMs !== undefined) {
        prev = (await sql<{ v: string }>`select current_setting('lock_timeout') as v`.execute(tx)).rows[0].v;
        await sql`select set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`.execute(tx);
      }
      const r = await fn(tx);
      if (prev !== null) await sql`select set_config('lock_timeout', ${prev}, true)`.execute(tx);
      await sql`release savepoint wb_breaker`.execute(tx);
      return r;
    } catch (err) {
      await sql`rollback to savepoint wb_breaker`.execute(tx).catch(() => undefined);
      this.#log.error(`circuit breaker statement failed (${(err as { code?: unknown } | null)?.code ?? 'error'})`);
      throw err;
    }
  }
}

/** DI: the real breaker on `circuit_breakers`. */
export const circuitBreakerFactory = (db: DbService): CircuitBreaker => new CircuitBreaker(new PgBreakerStore(db));
