import { Injectable, Logger } from '@nestjs/common';
import type { PaymentProvider } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { Actor, TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import type { PerformContext } from '../../jobs/three-phase';
import { IntegrationsService } from '../integrations.service';
import { HORIZON_DAYS, LEASE_SECONDS, MAX_ATTEMPTS, MIN_AGE_SECONDS, THROTTLE_BACKOFF_SECONDS, backoffSeconds, pollSeconds } from './reconcile.constants';
import { decideRefund, parseRefundList, refundNeed, type RefundLookup } from './refund-reconcile.logic';
import { RefundSettler } from './refund-settle';

// CE-L5c: the refund half of the `payments.reconcile` job (same tick, same connector payload). It resolves what a refund call left
// in doubt and what a refund webhook missed:
//   - `creating` / `unknown` refunds: the provider's refund list of the payment is searched for OUR refund row id (sent as the
//     receipt and a note). Found: settled like a normal answer (status, provider id, ledger). Not found long after the call: the
//     call never landed, and the row releases its amount. It NEVER sends a refund (read operations only: `requireReadOnly`).
//   - `pending` refunds: polled until the provider says processed or failed (a failed one reverses its ledger entry).
//   - refunds settled at the provider but not in the ledger (`ledger_state` failed / none): posted again (the entry key is idempotent).
//   - past the horizon or out of attempts: ONE event and notice (`RefundSettler.escalate`), after which the tick leaves the row.

const SYSTEM_ACTOR: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };
const ROW_SAVEPOINT = 'wb_reconcile_refund';

export interface RefundBatchRow {
  id: string;
  status: string;
  ledgerState: string;
  providerRefundId: string | null;
  paymentId: string;
  attempts: number;
  ageSeconds: number;
  idleSeconds: number;
  /** set when the row is not looked at but escalated */
  escalate: 'horizon' | 'attempts_exhausted' | null;
}

export interface RefundResult {
  id: string;
  lookup: RefundLookup | null;
}

export interface RefundSummary {
  looked: number;
  settled: number;
  released: number;
  escalated: number;
  retried: number;
  failed: number;
}

export const emptyRefundSummary = (): RefundSummary => ({ looked: 0, settled: 0, released: 0, escalated: 0, retried: 0, failed: 0 });

@Injectable()
export class RefundReconciler {
  readonly #log = new Logger('RefundReconcile');

  constructor(
    private readonly integrations: IntegrationsService,
    private readonly settler: RefundSettler,
  ) {}

  /** Claims a batch under a lease (inside the job's prepare transaction). */
  async claim(tx: Transaction<DB>, ws: string, connectorId: string, limit: number): Promise<RefundBatchRow[]> {
    const rows = await sql<{
      id: string;
      status: string;
      ledger_state: string;
      provider_refund_id: string | null;
      provider_payment_id: string;
      reconcile_attempts: number;
      age: string;
      idle: string;
      past_horizon: boolean;
    }>`
      select f.id, f.status, f.ledger_state, f.provider_refund_id, f.provider_payment_id, f.reconcile_attempts,
             extract(epoch from (now() - f.created_at))::text as age, extract(epoch from (now() - f.updated_at))::text as idle,
             (f.created_at <= now() - make_interval(days => ${HORIZON_DAYS})) as past_horizon
        from public.payment_refunds f
       where f.workspace_id = ${ws}::uuid and f.connector_id = ${connectorId}::uuid
         and (f.status in ('creating', 'unknown', 'pending')
              or (f.status in ('pending', 'processed') and f.ledger_state in ('none', 'failed'))
              or (f.status = 'failed' and f.provider_refund_id is not null and f.ledger_state = 'posted'))
         and f.updated_at <= now() - make_interval(secs => ${MIN_AGE_SECONDS})
         and (f.reconcile_after is null or f.reconcile_after <= now())
         and not exists (
           select 1 from public.payment_events e
            where e.workspace_id = f.workspace_id and e.connector_id = f.connector_id and e.event_key = 'refund:escalate:' || f.id::text)
       order by f.reconcile_after nulls first, f.created_at, f.id
       limit ${limit}
       for update of f skip locked`.execute(tx);
    if (rows.rows.length === 0) return [];
    await tx
      .updateTable('payment_refunds')
      .set({ reconcile_after: sql`now() + make_interval(secs => ${LEASE_SECONDS})` })
      .where('workspace_id', '=', ws)
      .where('connector_id', '=', connectorId)
      .where('id', 'in', rows.rows.map((r) => r.id))
      .execute();
    return rows.rows.map((r) => ({
      id: r.id,
      status: r.status,
      ledgerState: r.ledger_state,
      providerRefundId: r.provider_refund_id,
      paymentId: r.provider_payment_id,
      attempts: Number(r.reconcile_attempts),
      ageSeconds: Number(r.age),
      idleSeconds: Number(r.idle),
      escalate: r.past_horizon ? 'horizon' : Number(r.reconcile_attempts) >= MAX_ATTEMPTS ? 'attempts_exhausted' : null,
    }));
  }

  /** The provider lookups, one per payment that has a row to look at (no transaction open). */
  async lookups(ws: string, connectorKey: string, rows: readonly RefundBatchRow[], pctx: PerformContext): Promise<RefundResult[]> {
    const byPayment = new Map<string, RefundLookup>();
    let blocked = false;
    const out: RefundResult[] = [];
    for (const row of rows) {
      // a row past the horizon is still looked at once more before it is given up on (a pending refund the provider has since failed or
      // processed is settled, with its ledger move, not escalated); one out of attempts is not (its lookups already told nothing, repeatedly)
      if (row.escalate === 'attempts_exhausted' || refundNeed(row) !== 'lookup') {
        out.push({ id: row.id, lookup: null });
        continue;
      }
      let lookup = byPayment.get(row.paymentId);
      if (!lookup) {
        if (blocked || pctx.signal.aborted) {
          out.push({ id: row.id, lookup: { kind: 'skipped' } });
          continue;
        }
        try {
          const ctx: TenantContext = { workspaceId: ws, requestId: pctx.requestId, actor: SYSTEM_ACTOR };
          const result = await this.integrations.execute(ctx, { operation: `${connectorKey}.fetch_payment_refunds`, inputs: { paymentId: row.paymentId }, context: 'pre_call', requireReadOnly: true, signal: pctx.signal });
          lookup = parseRefundList(result);
        } catch (err) {
          if (err instanceof PlatformError && (err.code === 'circuit_open' || err.code === 'rate_limited')) {
            blocked = true;
            out.push({ id: row.id, lookup: { kind: 'skipped' } });
            continue;
          }
          this.#log.warn(`refund lookup of payment failed: ${err instanceof PlatformError ? err.code : 'unexpected_error'}`);
          lookup = { kind: 'failed' };
        }
        if (lookup.kind === 'throttled') blocked = true;
        byPayment.set(row.paymentId, lookup);
      }
      out.push({ id: row.id, lookup });
    }
    return out;
  }

  /** Applies the results under each row's lock, one savepoint per row. */
  async apply(tx: Transaction<DB>, ws: string, connectorId: string, provider: PaymentProvider, rows: readonly RefundBatchRow[], results: readonly RefundResult[], summary: RefundSummary): Promise<void> {
    const byId = new Map(results.map((r) => [r.id, r]));
    for (const row of rows) {
      const res = byId.get(row.id);
      if (!res) continue;
      await sql`savepoint ${sql.id(ROW_SAVEPOINT)}`.execute(tx);
      try {
        await this.#applyRow(tx, ws, connectorId, provider, row, res, summary);
        await sql`release savepoint ${sql.id(ROW_SAVEPOINT)}`.execute(tx);
      } catch (err) {
        await sql`rollback to savepoint ${sql.id(ROW_SAVEPOINT)}`.execute(tx);
        summary.failed += 1;
        this.#log.warn(`reconcile of refund ${row.id} failed: ${err instanceof PlatformError ? err.code : 'unexpected_error'}`);
      }
    }
  }

  async #applyRow(tx: Transaction<DB>, ws: string, connectorId: string, provider: PaymentProvider, row: RefundBatchRow, res: RefundResult, summary: RefundSummary): Promise<void> {
    if (row.escalate !== null) {
      // the last look before the row is given up on: what the provider says is applied first; the escalation only follows for a row
      // that still needs a person (`escalate` itself leaves a row that no longer needs one)
      if (row.escalate === 'horizon') {
        const last = decideRefund({ id: row.id, status: row.status, ledgerState: row.ledgerState, providerRefundId: row.providerRefundId, idleSeconds: row.idleSeconds }, res.lookup);
        if (last.do === 'settle') {
          summary.looked += 1;
          const out = await this.settler.settle(tx, ws, connectorId, provider, row.id, last.action);
          if (out === 'released') summary.released += 1;
          else if (out !== 'noop' && out !== 'mismatch' && out !== 'ledger_failed') summary.settled += 1;
        }
      }
      if (await this.settler.escalate(tx, ws, connectorId, row.id, row.escalate)) summary.escalated += 1;
      return;
    }
    const d = decideRefund({ id: row.id, status: row.status, ledgerState: row.ledgerState, providerRefundId: row.providerRefundId, idleSeconds: row.idleSeconds }, res.lookup);
    if (d.do === 'skip') return;
    summary.looked += 1;
    const at = (seconds: number) => sql<Date>`now() + make_interval(secs => ${seconds})`;
    const set = (v: { reconcile_attempts?: number; reconcile_after: ReturnType<typeof at> }) => tx.updateTable('payment_refunds').set(v).where('workspace_id', '=', ws).where('id', '=', row.id).execute();
    if (d.do === 'defer') {
      await set({ reconcile_after: at(THROTTLE_BACKOFF_SECONDS) });
      return;
    }
    const bump = async (): Promise<void> => {
      const attempts = row.attempts + 1;
      await set({ reconcile_attempts: attempts, reconcile_after: at(backoffSeconds(attempts)) });
      summary.retried += 1;
      if (attempts >= MAX_ATTEMPTS && (await this.settler.escalate(tx, ws, connectorId, row.id, 'attempts_exhausted'))) summary.escalated += 1;
    };
    if (d.do === 'retry') return bump();
    const out = await this.settler.settle(tx, ws, connectorId, provider, row.id, d.action);
    if (out === 'mismatch') return bump(); // a row the provider contradicts is not settled: an attempt, backed off, escalated at the cap
    if (out === 'released') summary.released += 1;
    else if (out === 'ledger_failed') return bump(); // the ledger refused again: an attempt, backed off, escalated at the cap
    else if (out !== 'noop') summary.settled += 1;
    // still to watch (pending) or just settled: the next look by the age of the row
    await set({ reconcile_attempts: 0, reconcile_after: at(pollSeconds(row.ageSeconds)) });
  }
}
