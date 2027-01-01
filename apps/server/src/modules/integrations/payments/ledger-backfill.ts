import { Injectable, Logger } from '@nestjs/common';
import type { PaymentProvider } from '@wb/types';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { Actor, TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import type { PerformContext } from '../../jobs/three-phase';
import { writeAuditEntry } from '../../workspace/audit.service';
import { IntegrationsService } from '../integrations.service';
import { insertPaymentEvent } from './payment-apply';
import { ledgerConfigOf, PaymentLedger } from './payment-ledger';
import { LEASE_SECONDS, MAX_ATTEMPTS, THROTTLE_BACKOFF_SECONDS, backoffSeconds } from './reconcile.constants';
import { parseLookup, type Lookup } from './reconcile.logic';
import { PaymentWriteBack } from './writeback';

// CE-L5d: the catch-up of already-paid requests into the ledger (the third part of the `payments.reconcile` job). A request paid before
// its connector had ledger accounts (or before payments were posted at all) is `stale` in `PaymentStatusApplier.apply`, which only posts
// what it changes, so it is a paid request with no `pay:` entry. Per such request, once the connector HAS ledger accounts:
//   - the provider is asked (read-only `fetch_payment_link`, the same verification a capture gets): it must still say `paid` for the
//     amount the request holds, and its captured payments must add up to that amount;
//   - then every payment is posted by `PaymentLedger.postCaptures` (idempotent per payment id: a payment already posted is left alone);
//   - a `ledger_backfill:<requestId>` event is the "done / decided" marker (one per request, so a request is never looked at twice), written
//     with an audit row in the same savepoint as the post, ahead of it (the ledger post is the last lock acquirer of the transaction).
// A provider that says something else (not paid, another amount) is recorded once and announced: a person looks. A ledger refusal or a
// lookup that told nothing is an attempt with backoff (the accounts may be fixed meanwhile); at the cap the request is recorded once and
// announced. It NEVER writes to the provider and never touches the request row except its retry bookkeeping.

const SYSTEM_ACTOR: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };
const ROW_SAVEPOINT = 'wb_backfill_row';
const POST_SAVEPOINT = 'wb_backfill_post';

export const backfillKey = (requestId: string): string => `ledger_backfill:${requestId}`;
/** One event per backfill attempt that settled nothing: the backfill's own count (the request's reconcile_attempts is the open-link polling's, a request that gave up polling and was paid late would inherit it). */
export const backfillTryKey = (requestId: string, n: number): string => `ledger_backfill_try:${requestId}:${n}`;
const TRY_COUNT = sql<number>`(select count(*)::int from public.payment_events t where t.workspace_id = r.workspace_id and t.connector_id = r.connector_id and t.request_id = r.id and starts_with(t.event_key, 'ledger_backfill_try:' || r.id::text || ':'))`;

/**
 * Wakes the reconcile job for a connector to run the catch-up (another `payments.reconcile` job: the tick does not know of paid requests
 * without a ledger entry). `unique` names this wake-up (a repeat of the same name enqueues nothing).
 */
export async function wakeBackfill(tx: Transaction<DB>, ws: string, connectorId: string, unique: string, delaySeconds = 0): Promise<void> {
  // the platform's own idempotent enqueue (the tick uses it too): a repeat of the same key enqueues nothing
  await sql`select private.wb_enqueue_once(${ws}::uuid, 'wb_jobs', 'payments.reconcile', ${`payments.reconcile:backfill:${connectorId}:${unique}`}, jsonb_build_object('connectorId', ${connectorId}::text), now() + make_interval(secs => ${delaySeconds}))`.execute(tx);
}

export interface BackfillRow {
  id: string;
  amountPaidMinor: number;
  attempts: number;
}

export interface BackfillResult {
  id: string;
  lookup: Lookup;
}

export interface BackfillSummary {
  looked: number;
  posted: number;
  recorded: number;
  retried: number;
  failed: number;
}

export const emptyBackfillSummary = (): BackfillSummary => ({ looked: 0, posted: 0, recorded: 0, retried: 0, failed: 0 });

@Injectable()
export class LedgerBackfill {
  readonly #log = new Logger('LedgerBackfill');

  constructor(
    private readonly integrations: IntegrationsService,
    private readonly ledger: PaymentLedger,
    private readonly writeBack: PaymentWriteBack,
  ) {}

  /** Claims paid requests with no marker under a lease (inside the job's prepare transaction). Nothing when the connector has no ledger accounts. */
  async claim(tx: Transaction<DB>, ws: string, connectorId: string, limit: number): Promise<BackfillRow[]> {
    const conn = await tx.selectFrom('payment_connectors').select('config').where('workspace_id', '=', ws).where('connector_id', '=', connectorId).executeTakeFirst();
    if (ledgerConfigOf(conn?.config) === null) return [];
    const rows = await sql<{ id: string; amount_paid_minor: string; tries: number }>`
      select r.id, r.amount_paid_minor::text, ${TRY_COUNT} as tries
        from public.payment_requests r
       where r.workspace_id = ${ws}::uuid and r.connector_id = ${connectorId}::uuid
         and r.status = 'paid' and r.provider_id is not null
         and ${TRY_COUNT} < ${MAX_ATTEMPTS}
         and (r.reconcile_after is null or r.reconcile_after <= now())
         and not exists (
           select 1 from public.payment_events e
            where e.workspace_id = r.workspace_id and e.connector_id = r.connector_id and e.event_key = 'ledger_backfill:' || r.id::text)
       order by r.reconcile_after nulls first, r.created_at, r.id
       limit ${limit}
       for update of r skip locked`.execute(tx);
    if (rows.rows.length === 0) return [];
    await tx
      .updateTable('payment_requests')
      .set({ reconcile_after: sql`now() + make_interval(secs => ${LEASE_SECONDS})` })
      .where('workspace_id', '=', ws)
      .where('connector_id', '=', connectorId)
      .where('id', 'in', rows.rows.map((r) => r.id))
      .execute();
    return rows.rows.map((r) => ({ id: r.id, amountPaidMinor: Number(r.amount_paid_minor), attempts: Number(r.tries) }));
  }

  /** The provider lookups (no transaction open): the same read-only operation a poll of an open link uses. */
  async lookups(ws: string, connectorKey: string, rows: readonly BackfillRow[], pctx: PerformContext): Promise<BackfillResult[]> {
    const out: BackfillResult[] = [];
    let blocked = false;
    for (const row of rows) {
      if (blocked || pctx.signal.aborted) {
        out.push({ id: row.id, lookup: { kind: 'skipped' } });
        continue;
      }
      let lookup: Lookup;
      try {
        const ctx: TenantContext = { workspaceId: ws, requestId: pctx.requestId, actor: SYSTEM_ACTOR };
        const result = await this.integrations.execute(ctx, { operation: `${connectorKey}.fetch_payment_link`, inputs: { requestId: row.id }, context: 'pre_call', requireReadOnly: true, signal: pctx.signal });
        lookup = parseLookup(result);
      } catch (err) {
        if (err instanceof PlatformError && (err.code === 'circuit_open' || err.code === 'rate_limited')) {
          blocked = true;
          out.push({ id: row.id, lookup: { kind: 'skipped' } });
          continue;
        }
        this.#log.warn(`backfill lookup of request ${row.id} failed: ${err instanceof PlatformError ? err.code : 'unexpected_error'}`);
        lookup = { kind: 'failed' };
      }
      if (lookup.kind === 'throttled') blocked = true;
      out.push({ id: row.id, lookup });
    }
    return out;
  }

  /** Applies each result under the request's lock, one savepoint per request. */
  async apply(tx: Transaction<DB>, ws: string, connectorId: string, provider: PaymentProvider, rows: readonly BackfillRow[], results: readonly BackfillResult[], summary: BackfillSummary): Promise<void> {
    const byId = new Map(results.map((r) => [r.id, r.lookup] as const));
    for (const row of rows) {
      const lookup = byId.get(row.id) ?? { kind: 'skipped' as const };
      if (lookup.kind !== 'skipped') summary.looked += 1;
      await sql`savepoint ${sql.id(ROW_SAVEPOINT)}`.execute(tx);
      try {
        const how = await this.#one(tx, ws, connectorId, provider, row, lookup);
        await sql`release savepoint ${sql.id(ROW_SAVEPOINT)}`.execute(tx);
        if (how === 'posted') summary.posted += 1;
        else if (how === 'recorded') summary.recorded += 1;
        else if (how === 'retry') summary.retried += 1;
      } catch (err) {
        await sql`rollback to savepoint ${sql.id(ROW_SAVEPOINT)}`.execute(tx);
        summary.failed += 1;
        this.#log.warn(`ledger backfill of request ${row.id} failed: ${err instanceof PlatformError ? err.code : 'unexpected_error'}`);
      }
    }
  }

  async #one(tx: Transaction<DB>, ws: string, connectorId: string, provider: PaymentProvider, row: BackfillRow, lookup: Lookup): Promise<'posted' | 'recorded' | 'retry' | 'skip'> {
    const cur = await tx
      .selectFrom('payment_requests')
      .select(['id', 'status', 'amount_paid_minor', 'table_id', 'row_id'])
      .where('workspace_id', '=', ws)
      .where('connector_id', '=', connectorId)
      .where('id', '=', row.id)
      .forUpdate()
      .executeTakeFirst();
    if (!cur || cur.status !== 'paid') return 'skip';
    const marked = await tx.selectFrom('payment_events').select('id').where('workspace_id', '=', ws).where('connector_id', '=', connectorId).where('event_key', '=', backfillKey(row.id)).executeTakeFirst();
    if (marked) return 'skip';
    const target = { workspaceId: ws, tableId: cur.table_id, rowId: cur.row_id };
    const wait = (seconds: number): RawBuilder<Date> => sql<Date>`now() + make_interval(secs => ${seconds})`;
    const update = (set: { reconcile_after: RawBuilder<Date | null> }) =>
      tx.updateTable('payment_requests').set(set).where('workspace_id', '=', ws).where('connector_id', '=', connectorId).where('id', '=', row.id).execute();
    // an attempt that settled nothing: backoff; at the cap the request is recorded once and announced
    const attempt = async (detail: string): Promise<'retry'> => {
      const tried = await sql<{ n: number }>`select count(*)::int as n from public.payment_events t where t.workspace_id = ${ws}::uuid and t.connector_id = ${connectorId}::uuid and t.request_id = ${row.id}::uuid and starts_with(t.event_key, ${'ledger_backfill_try:' + row.id + ':'})`.execute(tx);
      const attempts = Number(tried.rows[0]!.n) + 1;
      await insertPaymentEvent(tx, ws, connectorId, backfillTryKey(row.id, attempts), row.id, 'recorded', { source: 'ledger_backfill', attempt: attempts, detail });
      await update({ reconcile_after: wait(backoffSeconds(attempts)) });
      if (attempts >= MAX_ATTEMPTS) await this.#record(tx, ws, connectorId, row.id, target, 'ledger_failed', detail, 'The payment could not be posted to the ledger after repeated attempts. Check the ledger accounts and bucket of the payment connector and the payment in the provider dashboard.');
      return 'retry';
    };

    if (lookup.kind === 'skipped') return 'skip';
    if (lookup.kind === 'throttled') {
      await update({ reconcile_after: wait(THROTTLE_BACKOFF_SECONDS) });
      return 'skip';
    }
    if (lookup.kind === 'failed' || lookup.kind === 'none') return attempt(lookup.kind === 'none' ? 'provider_has_no_link' : 'lookup_failed');
    // the provider is the authority: still paid, for the amount the request holds
    const held = Number(cur.amount_paid_minor);
    if (lookup.status !== 'paid' || lookup.paidMinor !== held) {
      await this.#record(tx, ws, connectorId, row.id, target, 'recorded', lookup.status !== 'paid' ? 'provider_not_paid' : 'amount_mismatch', 'A paid payment request does not match what the provider reports, so it was not posted to the ledger. Check it in the provider dashboard.');
      return 'recorded';
    }
    const conn = await tx.selectFrom('payment_connectors').select('config').where('workspace_id', '=', ws).where('connector_id', '=', connectorId).executeTakeFirst();
    const cfg = ledgerConfigOf(conn?.config);
    if (cfg === null) {
      // the accounts were cleared since the claim: nothing to post to, nothing decided; a later config set starts again
      await update({ reconcile_after: wait(THROTTLE_BACKOFF_SECONDS) });
      return 'skip';
    }
    await sql`savepoint ${sql.id(POST_SAVEPOINT)}`.execute(tx);
    try {
      // the marker and the audit row come BEFORE the post (the ledger post is the last lock acquirer of a transaction)
      const id = await insertPaymentEvent(tx, ws, connectorId, backfillKey(row.id), row.id, 'recorded', { source: 'ledger_backfill', paidMinor: held, payments: lookup.payments.length });
      if (id === null) {
        await sql`release savepoint ${sql.id(POST_SAVEPOINT)}`.execute(tx);
        return 'skip';
      }
      const ctx: TenantContext = { workspaceId: ws, requestId: `ledger_backfill:${row.id}`, actor: SYSTEM_ACTOR };
      await writeAuditEntry(tx, ctx, { action: 'payment.ledger_backfill', targetType: 'payment_request', targetId: row.id, data: { connectorId, paidMinor: held, paymentIds: lookup.payments.map((p) => p.id) } });
      await this.ledger.postCaptures(tx, { ws, connectorId, provider, requestId: row.id, cfg, payments: lookup.payments, paidMinor: held });
      await sql`release savepoint ${sql.id(POST_SAVEPOINT)}`.execute(tx);
    } catch (err) {
      await sql`rollback to savepoint ${sql.id(POST_SAVEPOINT)}`.execute(tx);
      const code = err instanceof PlatformError ? ((err.details as { reason?: string } | undefined)?.reason ?? err.code) : 'unexpected_error';
      this.#log.error(`ledger backfill post of payment request ${row.id} refused: ${code}`);
      return attempt(String(code).slice(0, 80));
    }
    await update({ reconcile_after: sql<null>`null` });
    return 'posted';
  }

  /**
   * Seconds until the connector's next undecided paid request is due (0 = now), or null when none is left (every one is marked, at its
   * attempt cap, or the connector has no ledger accounts). The job wakes itself at that time: a request that waits out a backoff (or a lease
   * after a skip) is looked at again, so it ends marked (posted, recorded, or `ledger_failed` with its one notice), never forgotten.
   */
  async nextWakeSeconds(tx: Transaction<DB>, ws: string, connectorId: string): Promise<number | null> {
    const conn = await tx.selectFrom('payment_connectors').select('config').where('workspace_id', '=', ws).where('connector_id', '=', connectorId).executeTakeFirst();
    if (ledgerConfigOf(conn?.config) === null) return null;
    const r = await sql<{ secs: string | null }>`
      select case when count(*) = 0 then null else greatest(0, ceil(extract(epoch from (min(coalesce(r.reconcile_after, now())) - now()))))::text end as secs
        from public.payment_requests r
       where r.workspace_id = ${ws}::uuid and r.connector_id = ${connectorId}::uuid
         and r.status = 'paid' and r.provider_id is not null
         and ${TRY_COUNT} < ${MAX_ATTEMPTS}
         and not exists (
           select 1 from public.payment_events e
            where e.workspace_id = r.workspace_id and e.connector_id = r.connector_id and e.event_key = 'ledger_backfill:' || r.id::text)`.execute(tx);
    const secs = r.rows[0]?.secs;
    return secs === null || secs === undefined ? null : Number(secs);
  }

  /** The decision marker (once) and, when it was the first, one notice. */
  async #record(tx: Transaction<DB>, ws: string, connectorId: string, requestId: string, target: { workspaceId: string; tableId: string | null; rowId: string | null }, outcome: 'recorded' | 'ledger_failed', detail: string, notice: string): Promise<void> {
    const first = await insertPaymentEvent(tx, ws, connectorId, backfillKey(requestId), requestId, outcome, { source: 'ledger_backfill', detail });
    if (first !== null) await this.writeBack.notify(tx, target, 'Payment could not be posted to the ledger', notice);
  }
}
