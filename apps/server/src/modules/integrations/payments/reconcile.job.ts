import { createHash } from 'node:crypto';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { isUuid, type PaymentProvider, type PaymentStatus } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { Actor, TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { type EngineJobContext, type EnginePrepared, type JobRow, registerTrackEngineHandler, type ThreePhaseHandler } from '../../engine/engine.service';
import { isReconcile, type PerformContext } from '../../jobs/three-phase';
import { IntegrationsService } from '../integrations.service';
import { insertPaymentEvent, PaymentStatusApplier, REQUEST_COLUMNS, type PaymentRequestRow } from './payment-apply';
import { BATCH_SIZE, HORIZON_DAYS, LEASE_SECONDS, MAX_ATTEMPTS, MAX_JOB_AGE_SECONDS, MIN_AGE_SECONDS, THROTTLE_BACKOFF_SECONDS, backoffSeconds, pollSeconds } from './reconcile.constants';
import { ledgerConfigOf } from './payment-ledger';
import { decide, lookupOperation, parseLookup, type Lookup, type ReconcileRow } from './reconcile.logic';
import { ensureSeededOperations } from './operation-backfill';
import { emptyBackfillSummary, LedgerBackfill, wakeBackfill, type BackfillResult, type BackfillRow, type BackfillSummary } from './ledger-backfill';
import { emptyRefundSummary, RefundReconciler, type RefundBatchRow, type RefundResult } from './refund-reconcile';
import { IntegrationsRepo } from '../integrations.repo';
import { PaymentWriteBack, type WriteBackChain } from './writeback';

// Track H Task 8: the reconcile job (`payments.reconcile`, payload `{connectorId}`, enqueued by the platform tick
// `private.enqueue_payment_reconcile()`). It resolves what a webhook missed and what a create left unknown:
//   - `creating` requests and `error` requests with a duplicate_unresolved event: looked up (Razorpay by reference, Cashfree by
//     order). A found link is ADOPTED; a definitive "none" turns a `creating` request into `error`. It NEVER creates a reference,
//     an order or a link, and never calls a write operation (`requireReadOnly`).
//   - `created` / `partially_paid` requests: polled; the provider's state goes through the SAME apply path as a webhook
//     (PaymentStatusApplier: the monotonic machine, the cumulative paid amount, the event row first, the contained write-back).
//     The event key `reconcile:<requestId>:<status>:<paid>` has its own namespace; the state is applied once whichever of a
//     webhook and a reconcile result arrives first, because the second finds nothing to change (and stores no event).
// A 502/504 or a timeout on a non-idempotent operation is `unknown` and is never auto-retried; THIS job is its resolver, and its own
// lookups are idempotent reads (safe to repeat) with backoff (2 min doubling, 6 h cap), a per-request attempt cap and the horizon.
// Lookups go through `IntegrationsService.execute` (Track O's executor, the guarded transport, the circuit breaker, the connector's
// Vault credential). Nothing here logs a body, a secret or contact data. One bad row never aborts the batch (a savepoint per row).

const SYSTEM_ACTOR: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };
const ROW_SAVEPOINT = 'wb_reconcile_row';
/** the statuses the tick and the job look at (an `error` request only with a duplicate_unresolved event) */
const OPEN_STATUSES = ['creating', 'created', 'partially_paid'] as const;

interface BatchRow {
  id: string;
  status: PaymentStatus;
  reference: string;
  providerId: string | null;
  expiresAt: Date | null;
  duplicateUnresolved: boolean;
  runId: string | null;
  rowId: string | null;
}

type ReconcileRequest = { kind: 'skip'; reason: string } | { kind: 'batch'; workspaceId: string; connectorId: string; connectorKey: string; provider: PaymentProvider; rows: BatchRow[]; refunds: RefundBatchRow[]; backfill: BackfillRow[] };

type RowResult = { id: string; lookup: Lookup; chain: WriteBackChain; blocked?: boolean };
type Performed = { kind: 'skip'; reason: string } | { kind: 'results'; connectorId: string; provider: PaymentProvider; results: RowResult[]; refunds: RefundBatchRow[]; refundResults: RefundResult[]; backfill: BackfillRow[]; backfillResults: BackfillResult[] };

type ReconcilePrepared = EnginePrepared & { request: ReconcileRequest };

export interface ReconcileSummary extends Record<string, unknown> {
  skipped?: string;
  looked: number;
  applied: number;
  adopted: number;
  gaveUp: number;
  retried: number;
  failed: number;
  /** CE-L5c: the refund half of the batch */
  refunds?: { looked: number; settled: number; released: number; escalated: number; retried: number; failed: number };
  /** CE-L5d: the catch-up of already-paid requests into the ledger */
  backfill?: BackfillSummary;
}

@Injectable()
export class PaymentReconcileJob implements ThreePhaseHandler, OnModuleInit {
  readonly #log = new Logger('PaymentReconcile');

  constructor(
    private readonly db: DbService,
    private readonly integrations: IntegrationsService,
    private readonly applier: PaymentStatusApplier,
    private readonly writeBack: PaymentWriteBack,
    private readonly refunds: RefundReconciler,
    private readonly backfill: LedgerBackfill,
    private readonly repo: IntegrationsRepo,
  ) {}

  onModuleInit(): void {
    registerTrackEngineHandler('payments.reconcile', this);
  }

  /** Overridable in tests. */
  now(): Date {
    return new Date();
  }

  /** Overridable in tests. */
  batchSize(): number {
    return BATCH_SIZE;
  }

  // ---- prepare: the connector and the batch (claimed with a lease) -----------------------------------------------------

  async prepare(tx: Transaction<DB>, job: JobRow, _ctx: EngineJobContext): Promise<ReconcilePrepared> {
    const ws = job.workspaceId;
    const connectorId = (job.payload as { connectorId?: unknown }).connectorId;
    // stable per job: a redelivery of an in-flight attempt is the same request (the job is idempotent: its lookups are reads)
    const requestHash = createHash('sha256').update(`payments.reconcile:${job.id}`).digest('hex');
    const prepared = (request: ReconcileRequest): ReconcilePrepared => ({ idempotencyKey: job.idempotencyKey, requestHash, idempotent: true, request });
    if (typeof connectorId !== 'string' || !isUuid(connectorId)) return prepared({ kind: 'skip', reason: 'bad_payload' });

    // a deleted connector (its payment_connectors row went with it) or one that is no longer a payment connector is skipped, not an error
    const pc = await tx
      .selectFrom('payment_connectors as p')
      .innerJoin('connectors as c', (j) => j.onRef('c.workspace_id', '=', 'p.workspace_id').onRef('c.id', '=', 'p.connector_id'))
      .select(['p.provider as provider', 'c.key as key'])
      .where('p.workspace_id', '=', ws)
      .where('p.connector_id', '=', connectorId)
      .executeTakeFirst();
    if (!pc || (pc.provider !== 'razorpay' && pc.provider !== 'cashfree')) return prepared({ kind: 'skip', reason: 'no_connector' });

    // Eligibility mirrors `private.enqueue_payment_reconcile()` (a spec pins the two together). A `creating` request whose
    // post-action `connector` job is still live is that job's to finish: reconcile leaves it unless the job is older than a day.
    // The candidate ids come from two arms (the open statuses through their partial index, `error` + duplicate_unresolved through
    // its own); the common rules are applied once. Claim order: requests never looked at first, newest first (a young request is
    // not starved by a backlog of old open links), then by the oldest due time, so the backlog rotates.
    const rows = await sql<{
      id: string;
      status: PaymentStatus;
      reference: string;
      provider_id: string | null;
      expires_at: Date | null;
      run_id: string | null;
      row_id: string | null;
      dup: boolean;
    }>`
      select r.id, r.status, r.reference, r.provider_id, r.expires_at, r.run_id, r.row_id,
             (r.status = 'error') as dup
        from public.payment_requests r
       where r.workspace_id = ${ws}::uuid and r.connector_id = ${connectorId}::uuid
         and r.id in (
               select o.id from public.payment_requests o
                where o.workspace_id = ${ws}::uuid and o.connector_id = ${connectorId}::uuid
                  and o.status in (${sql.join([...OPEN_STATUSES])})
               union all
               select d.id from public.payment_requests d
                where d.workspace_id = ${ws}::uuid and d.connector_id = ${connectorId}::uuid
                  and d.status = 'error'
                  and exists (
                    select 1 from public.payment_events e
                     where e.workspace_id = d.workspace_id and e.connector_id = d.connector_id
                       and e.event_key = 'create:duplicate_unresolved:' || d.id::text))
         and r.created_at <= now() - make_interval(secs => ${MIN_AGE_SECONDS})
         and r.created_at > now() - make_interval(days => ${HORIZON_DAYS})
         and r.reconcile_attempts < ${MAX_ATTEMPTS}
         and (r.reconcile_after is null or r.reconcile_after <= now())
         and not (r.status = 'creating' and r.run_id is not null and exists (
               select 1 from public.jobs j
                where j.workspace_id = r.workspace_id and j.kind = 'connector' and j.run_id = r.run_id
                  and j.status in ('pending', 'failed')
                  and j.created_at > now() - make_interval(secs => ${MAX_JOB_AGE_SECONDS})))
       order by r.reconcile_after nulls first, r.created_at desc, r.id
       limit ${this.batchSize()}
       for update of r skip locked`.execute(tx);
    // CE-L5c: a connector installed before an operation existed gets its missing seeded rows, then the refunds due are claimed too
    if (pc.provider === 'razorpay') await ensureSeededOperations(this.repo, tx, ws, connectorId, pc.provider);
    const refunds = pc.provider === 'razorpay' ? await this.refunds.claim(tx, ws, connectorId, this.batchSize()) : [];
    const backfill = pc.provider === 'razorpay' ? await this.backfill.claim(tx, ws, connectorId, this.batchSize()) : [];
    if (rows.rows.length === 0 && refunds.length === 0 && backfill.length === 0) return prepared({ kind: 'skip', reason: 'nothing_to_do' });
    const ids = rows.rows.map((r) => r.id);
    if (ids.length > 0) {
      await tx
        .updateTable('payment_requests')
        .set({ reconcile_after: sql`now() + make_interval(secs => ${LEASE_SECONDS})` })
        .where('workspace_id', '=', ws)
        .where('connector_id', '=', connectorId)
        .where('id', 'in', ids)
        .execute();
    }
    return prepared({
      kind: 'batch',
      workspaceId: ws,
      connectorId,
      connectorKey: pc.key,
      provider: pc.provider,
      refunds,
      backfill,
      rows: rows.rows.map((r) => ({
        id: r.id,
        status: r.status,
        reference: r.reference,
        providerId: r.provider_id,
        expiresAt: r.expires_at ? new Date(r.expires_at) : null,
        duplicateUnresolved: r.dup,
        runId: r.run_id,
        rowId: r.row_id,
      })),
    });
  }

  // ---- perform: the lookups, no transaction open -----------------------------------------------------------------------

  async perform(prepared: EnginePrepared, pctx: PerformContext): Promise<Performed> {
    const req = (prepared as ReconcilePrepared).request;
    if (req.kind === 'skip') return { kind: 'skip', reason: req.reason };
    const results = await this.#lookups(req, pctx);
    const refundResults = await this.refunds.lookups(req.workspaceId, req.connectorKey, req.refunds, pctx);
    const backfillResults = await this.backfill.lookups(req.workspaceId, req.connectorKey, req.backfill, pctx);
    return { kind: 'results', connectorId: req.connectorId, provider: req.provider, results, refunds: req.refunds, refundResults, backfill: req.backfill, backfillResults };
  }

  async #lookups(req: Extract<ReconcileRequest, { kind: 'batch' }>, pctx: PerformContext): Promise<RowResult[]> {
    const workspaceId = req.workspaceId;
    const blocked = new Set<string>();
    const out: RowResult[] = [];
    for (const row of req.rows) {
      const none: WriteBackChain = { depth: 0, rootRunId: null };
      if (pctx.signal.aborted) {
        out.push({ id: row.id, lookup: { kind: 'skipped' }, chain: none, blocked: true });
        continue;
      }
      const { op, byReference } = lookupOperation(req.provider, row);
      if (blocked.has(op)) {
        out.push({ id: row.id, lookup: { kind: 'skipped' }, chain: none, blocked: true });
        continue;
      }
      let lookup: Lookup;
      try {
        const ctx: TenantContext = { workspaceId: workspaceId, requestId: pctx.requestId, actor: SYSTEM_ACTOR };
        const result = await this.integrations.execute(ctx, {
          operation: `${req.connectorKey}.${op}`,
          inputs: byReference ? { reference: row.reference } : { requestId: row.id },
          context: 'pre_call',
          requireReadOnly: true,
          signal: pctx.signal,
        });
        lookup = parseLookup(result);
      } catch (err) {
        if (err instanceof PlatformError && (err.code === 'circuit_open' || err.code === 'rate_limited')) {
          // the operation is shut for everyone for a while: the rest of the batch for it waits (no attempt is counted)
          blocked.add(op);
          out.push({ id: row.id, lookup: { kind: 'skipped' }, chain: none, blocked: true });
          continue;
        }
        this.#log.warn(`reconcile lookup of request ${row.id} failed: ${err instanceof PlatformError ? err.code : 'unexpected_error'}`);
        lookup = { kind: 'failed' };
      }
      if (lookup.kind === 'throttled') {
        // the provider throttles this operation: the rest of the batch for it waits (this row backs off, no attempt is counted)
        blocked.add(op);
        out.push({ id: row.id, lookup, chain: none });
        continue;
      }
      let chain = none;
      if (lookup.kind === 'found' && row.runId !== null && row.rowId !== null) {
        try {
          chain = await this.writeBack.chainOf(workspaceId, row.runId, row.id);
        } catch {
          chain = none;
        }
      }
      out.push({ id: row.id, lookup, chain });
    }
    return out;
  }

  // ---- finish: apply each result under the row's lock, one savepoint per row -------------------------------------------

  async finish(tx: Transaction<DB>, job: JobRow, performed: unknown, _ctx: EngineJobContext): Promise<ReconcileSummary> {
    const summary: ReconcileSummary = { looked: 0, applied: 0, adopted: 0, gaveUp: 0, retried: 0, failed: 0 };
    if (isReconcile(performed)) return { ...summary, skipped: performed.reason };
    const p = performed as Performed;
    if (p.kind === 'skip') return { ...summary, skipped: p.reason };
    const ws = job.workspaceId;
    for (const r of p.results) {
      if (r.blocked) continue;
      summary.looked += 1;
      await sql`savepoint ${sql.id(ROW_SAVEPOINT)}`.execute(tx);
      try {
        const how = await this.#settle(tx, ws, p.connectorId, p.provider, r);
        await sql`release savepoint ${sql.id(ROW_SAVEPOINT)}`.execute(tx);
        if (how === 'applied') summary.applied += 1;
        else if (how === 'adopted') summary.adopted += 1;
        else if (how === 'gave_up') summary.gaveUp += 1;
        else if (how === 'retry') summary.retried += 1;
      } catch (err) {
        await sql`rollback to savepoint ${sql.id(ROW_SAVEPOINT)}`.execute(tx);
        summary.failed += 1;
        this.#log.warn(`reconcile of request ${r.id} failed: ${err instanceof PlatformError ? err.code : 'unexpected_error'}`);
      }
    }
    if (p.refunds.length > 0) {
      const rs = emptyRefundSummary();
      await this.refunds.apply(tx, ws, p.connectorId, p.provider, p.refunds, p.refundResults, rs);
      summary.refunds = rs;
    }
    if (p.backfill.length > 0) {
      const bs = emptyBackfillSummary();
      await this.backfill.apply(tx, ws, p.connectorId, p.provider, p.backfill, p.backfillResults, bs);
      summary.backfill = bs;
      // whatever is still undecided (a full batch left over, a backoff or lease to wait out, a skipped row) asks the job to run again at the
      // time it is due: no tick knows of these requests, so the chain must not end while one is waiting
      const next = await this.backfill.nextWakeSeconds(tx, ws, p.connectorId);
      if (next !== null) await wakeBackfill(tx, ws, p.connectorId, `more:${job.id}`, next);
    }
    return summary;
  }

  async #settle(tx: Transaction<DB>, ws: string, connectorId: string, provider: PaymentProvider, r: RowResult): Promise<'applied' | 'adopted' | 'gave_up' | 'retry' | 'skip' | 'same'> {
    // lock first, re-read: a webhook or a create `finish` may have moved the row since `prepare`
    const cur = await tx
      .selectFrom('payment_requests')
      .select([...REQUEST_COLUMNS, 'provider_id', 'payment_url', 'expires_at', 'created_at', 'reconcile_attempts'])
      .where('workspace_id', '=', ws)
      .where('connector_id', '=', connectorId)
      .where('id', '=', r.id)
      .forUpdate()
      .executeTakeFirst();
    if (!cur) return 'skip';
    const dupEvent =
      cur.status === 'error'
        ? await tx.selectFrom('payment_events').select('id').where('workspace_id', '=', ws).where('connector_id', '=', connectorId).where('event_key', '=', `create:duplicate_unresolved:${cur.id}`).executeTakeFirst()
        : undefined;
    const now = this.now();
    const row: ReconcileRow = { status: cur.status as PaymentStatus, providerId: cur.provider_id, expiresAt: cur.expires_at ? new Date(cur.expires_at as unknown as string | Date) : null, duplicateUnresolved: dupEvent !== undefined };
    const d = decide(provider, row, r.lookup, now);
    const target = { workspaceId: ws, tableId: cur.table_id, rowId: cur.row_id };
    const base = { workspace_id: ws, connector_id: connectorId, id: cur.id };
    const waitFor = (seconds: number) => sql<Date>`now() + make_interval(secs => ${seconds})`;
    // a lookup that told nothing: one more attempt, exponential backoff; at the cap the request is left for a person (one notice)
    const bump = async (): Promise<'retry'> => {
      const attempts = Number(cur.reconcile_attempts) + 1;
      await tx.updateTable('payment_requests').set({ reconcile_attempts: attempts, reconcile_after: waitFor(backoffSeconds(attempts)) }).where('workspace_id', '=', base.workspace_id).where('connector_id', '=', base.connector_id).where('id', '=', base.id).execute();
      if (attempts >= MAX_ATTEMPTS) {
        const first = await insertPaymentEvent(tx, ws, connectorId, `reconcile:giveup:${cur.id}`, cur.id, 'recorded', { source: 'reconcile', detail: 'attempts_exhausted' });
        if (first !== null) await this.writeBack.notify(tx, target, 'Payment status could not be confirmed', 'A payment request could not be confirmed with the provider after repeated attempts. Check it in the provider dashboard.');
      }
      return 'retry';
    };
    // a lookup that worked: no attempt, the next poll by the age of the request
    const age = Math.max(0, (now.getTime() - new Date(cur.created_at as unknown as string | Date).getTime()) / 1000);
    const repoll = (): Promise<unknown> =>
      tx
        .updateTable('payment_requests')
        .set({ reconcile_attempts: 0, reconcile_after: waitFor(pollSeconds(age)) })
        .where('workspace_id', '=', ws)
        .where('connector_id', '=', connectorId)
        .where('id', '=', cur.id)
        .execute();

    if (d.do === 'skip') return 'skip';
    if (d.do === 'retry') return bump();
    if (d.do === 'defer') {
      // throttled by the provider: not an attempt, a fixed few minutes (the executor result carries no Retry-After)
      await tx.updateTable('payment_requests').set({ reconcile_after: waitFor(THROTTLE_BACKOFF_SECONDS) }).where('workspace_id', '=', ws).where('connector_id', '=', connectorId).where('id', '=', cur.id).execute();
      return 'skip';
    }
    if (d.do === 'give_up') {
      // a definitive "nothing there": the create never reached the provider. Never re-created here; the caller may retry its create.
      const upd = await tx.updateTable('payment_requests').set({ status: 'error', updated_at: sql`now()` }).where('workspace_id', '=', ws).where('connector_id', '=', connectorId).where('id', '=', cur.id).where('status', '=', 'creating').executeTakeFirst();
      if (Number(upd.numUpdatedRows) === 0) return 'skip';
      await insertPaymentEvent(tx, ws, connectorId, `reconcile:none:${cur.id}`, cur.id, 'recorded', { source: 'reconcile', result: 'none' });
      await this.writeBack.notify(tx, target, 'Payment request was not created', 'A payment request never reached the provider and was marked as an error. Create it again to retry.');
      return 'gave_up';
    }

    // d.do === 'apply'
    let status = cur.status as PaymentStatus;
    let adopted = false;
    if (d.adopt && r.lookup.kind === 'found') {
      const l = r.lookup;
      const next: PaymentStatus = provider === 'cashfree' ? 'creating' : 'created';
      const url = cur.payment_url ?? (provider === 'razorpay' ? l.paymentUrl : null);
      await tx
        .updateTable('payment_requests')
        .set({ provider_id: cur.provider_id ?? l.providerId, payment_url: url, expires_at: l.expiresAt ?? cur.expires_at, status: next, updated_at: sql`now()` })
        .where('workspace_id', '=', ws)
        .where('connector_id', '=', connectorId)
        .where('id', '=', cur.id)
        .execute();
      await insertPaymentEvent(tx, ws, connectorId, `reconcile:adopt:${cur.id}`, cur.id, 'recorded', { source: 'reconcile', adopted: true });
      // the payment URL goes into the bound row's column once, when this is the call that filled it (as a create does)
      if (cur.payment_url === null && url !== null) await this.writeBack.onCreated(tx, ws, connectorId, cur.id, url);
      status = next;
      adopted = true;
      if (d.status === 'creating') {
        // Cashfree: the order exists but the QR step has not completed; the caller's create retry resumes it. The lookup WORKED, so no
        // attempt is counted (and no "could not be confirmed" notice); it is asked again on the cheap poll schedule.
        await repoll();
        return 'adopted';
      }
    }
    const view: PaymentRequestRow = { ...(cur as unknown as PaymentRequestRow), status };
    const key = `reconcile:${cur.id}:${d.status}:${d.paidMinor}`;
    // CE-L5a: the provider's captured payments (this lookup is the verification) go to the ledger when the connector has accounts
    const conn = await tx.selectFrom('payment_connectors').select('config').where('workspace_id', '=', ws).where('connector_id', '=', connectorId).executeTakeFirst();
    const cfg = ledgerConfigOf(conn?.config);
    const capture = cfg !== null && r.lookup.kind === 'found' ? { provider, cfg, payments: r.lookup.payments } : undefined;
    const out = await this.applier.apply(tx, { ws, connectorId, eventKey: key, cur: view, status: d.status, paidMinor: d.paidMinor, payload: { source: 'reconcile', status: d.status, paidMinor: d.paidMinor }, chain: r.chain, now, recordStale: false, ...(capture ? { capture } : {}) });
    await repoll();
    if (out === 'applied') return 'applied';
    return adopted ? 'adopted' : 'same';
  }
}
