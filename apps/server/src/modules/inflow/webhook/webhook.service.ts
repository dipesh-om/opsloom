import { addTraceKeys, linkStep } from '../../../db/trace-links';
import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { WebhookSignatureConfigSchema, type InflowWebhookResult, type WebhookSignatureConfig } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { secretNeedles } from '../../../common/http/scrub';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { RetryLaterError } from '../../jobs/retry-later.error';
import { JobsService } from '../../jobs/jobs.service';
import { TableCatalog } from '../../tables/table-catalog';
import { InflowSecretStore } from '../connections/secret-store';
import { failPendingReferences } from '../mapping/match-by';
import { mapRecord, type MappedRecord } from '../mapping/mapping';
import { InflowRuleLogic } from '../runtime/rule-logic';
import { InflowLimits, type InflowLimitValues, DEFAULT_WEBHOOK_STATEMENT_TIMEOUT_MS } from '../runtime/http';
import { InflowAlerts } from '../runtime/alerts';
import { RowEvents } from '../../rows/row-events';
import { InflowQuotas } from '../runtime/quotas';
import { InflowRateBucket } from '../runtime/rate-bucket';
import { RUN_COLUMNS, type RunRow } from '../runtime/runs.service';
import { InflowRunSteps } from '../runtime/run-steps';
import { InflowUpserter } from '../runtime/upserter';
import { assertUpsertKeyReady } from '../syncs/upsert-key';
import { verifyConfigured, verifyDefault } from './webhook-signature';
import { SYNC_COLUMNS, type SyncRow, InflowSyncsService, webhookPreviousSecretName, webhookSecretName } from '../syncs/syncs.service';
import { InflowWebhookGate } from './gate';
import { parseRecords, receiptKey, verifySecretHeader } from './webhook-auth';

/** Per sync: accepted calls per minute (the plan's bucket `inflow_webhook:<syncId>`). */
const WEBHOOK_PER_MINUTE = 600;
/** Per sync: failed-credential checks per minute (bounds guessing and the bcrypt CPU an unauthenticated caller can cause). */
const WEBHOOK_AUTH_PER_MINUTE = 600;

export interface WebhookRequest {
  syncId: string;
  rawBody: Buffer;
  signature?: string;
  /** Any request header by lower-case name (a configured signature scheme reads its own). */
  header?: (name: string) => string | undefined;
  secret?: string;
  idempotencyKey?: string;
  requestId: string;
}
export interface WebhookOutcome {
  result: InflowWebhookResult;
  replay: boolean;
  /** An `Idempotency-Key` came with a signed call and was not used. */
  keyIgnored: boolean;
}

const LOCK_RETRY_MS = 200;
const ZERO: InflowWebhookResult = { inserted: 0, updated: 0, unchanged: 0, failed: 0 };
const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');
const badSignature = (): PlatformError => new PlatformError('invalid_signature', 'The signature or secret is not valid.');
const limited = (waitSeconds: number): PlatformError => new PlatformError('rate_limited', 'Too many requests', { retryAfterSeconds: waitSeconds });

interface Credentials {
  workspaceId: string;
  hash: string | null;
  /** Current secret first, then the previous one while its grace window lasts. */
  secrets: string[];
  scheme: WebhookSignatureConfig | null;
  /** The sync has a signature scheme stored (even one that no longer parses): only its signature header authenticates, never `x-wb-secret`. */
  schemeSet: boolean;
  /** The signature (or none) as the sync's scheme carries it. */
  signature: string | undefined;
}

/**
 * Track E Task 13: the public webhook receiver. The sync id in the URL decides the workspace (`private.inflow_webhook_target`,
 * never the body). Order: tenant lookup (null, including a disabled or non-webhook sync → 404, before any secret work)
 * → credentials read in a short worker transaction → HMAC / bcrypt check OUTSIDE any transaction → capacity → one worker
 * transaction: bucket, receipt, run, upsert, finish. The request is single-phase (Rev 7 H1): the body is already in
 * memory, no external call happens inside the transaction. Nothing of the secret or the body is logged.
 */
@Injectable()
export class InflowWebhookService {
  constructor(
    private readonly db: DbService,
    private readonly vault: InflowSecretStore,
    private readonly syncs: InflowSyncsService,
    private readonly catalog: TableCatalog,
    private readonly bucket: InflowRateBucket,
    private readonly quotas: InflowQuotas,
    private readonly steps: InflowRunSteps,
    private readonly ruleLogic: InflowRuleLogic,
    private readonly upserter: InflowUpserter,
    private readonly rowEvents: RowEvents,
    private readonly alerts: InflowAlerts,
    private readonly jobs: JobsService,
    private readonly gate: InflowWebhookGate,
    @Inject(InflowLimits) private readonly limits: InflowLimitValues,
  ) {}

  async receive(req: WebhookRequest): Promise<WebhookOutcome> {
    const syncId = req.syncId.toLowerCase();
    const ws = await this.db.withQueue(req.requestId, async (tx) => {
      const r = await sql<{ ws: string | null }>`select private.inflow_webhook_target(${syncId}::uuid) as ws`.execute(tx);
      return r.rows[0]?.ws ?? null;
    });
    if (ws === null) throw notFound(); // before any secret work: an unknown id costs one indexed lookup

    const creds = await this.db.withWorker(ws, req.requestId, async (tx): Promise<Credentials | null> => {
      const row = await tx.selectFrom('inflow_syncs').select(['webhook_secret_hash', 'webhook_signature', 'webhook_prev_expires_at', 'trigger', 'enabled']).where('workspace_id', '=', ws).where('id', '=', syncId).executeTakeFirst();
      if (!row || row.trigger !== 'webhook' || !row.enabled) return null;
      const parsed = row.webhook_signature === null ? null : WebhookSignatureConfigSchema.safeParse(row.webhook_signature);
      const scheme = parsed?.success ? parsed.data : null;
      // a stored config that no longer parses must not fall back to the weaker default scheme
      if (parsed && !parsed.success) return { workspaceId: ws, hash: row.webhook_secret_hash, secrets: [], scheme: null, schemeSet: true, signature: undefined };
      const signature = scheme ? req.header?.(scheme.header) : req.signature;
      // the Vault plaintext is only needed for an HMAC check
      const secrets: string[] = [];
      if (signature !== undefined) {
        const current = await this.vault.get(tx, ws, webhookSecretName(syncId));
        if (current !== null) secrets.push(current);
        if (current !== null && row.webhook_prev_expires_at !== null && row.webhook_prev_expires_at.getTime() > Date.now()) {
          const prev = await this.vault.get(tx, ws, webhookPreviousSecretName(syncId));
          if (prev !== null) secrets.push(prev);
        }
      }
      // the previous secret outlived its grace window: remove it now (nothing else ever reads it again)
      // The conditional UPDATE decides (database clock, row lock): a rotation that set a fresh window since the read above does not match, so its secret is kept.
      if (row.webhook_prev_expires_at !== null && row.webhook_prev_expires_at.getTime() <= Date.now()) {
        const cleared = await tx
          .updateTable('inflow_syncs')
          .set({ webhook_prev_expires_at: null })
          .where('workspace_id', '=', ws)
          .where('id', '=', syncId)
          .where('webhook_prev_expires_at', '<=', sql<Date>`now()`)
          .returning('id')
          .executeTakeFirst();
        if (cleared) await this.vault.delete(tx, ws, webhookPreviousSecretName(syncId));
      }
      return { workspaceId: ws, hash: row.webhook_secret_hash, secrets, scheme, schemeSet: scheme !== null, signature };
    });
    if (creds === null) throw notFound();

    const viaSignature = await this.#authenticate(req, creds);
    // (Track X, Q6) after authentication, so an unsigned caller learns nothing about the workspace: a suspended workspace holds the
    // call as a retryable 503 (no row is written; the sender retries after the resume), a deleting one is gone (404)
    const wsStatus = await this.db.withWorker(ws, req.requestId, async (tx) => (await sql<{ status: string }>`select status from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0]?.status);
    if (wsStatus === 'suspended') throw new PlatformError('queue_backpressure', 'This workspace is not accepting calls right now; retry later', { retryAfterSeconds: 60 });
    if (wsStatus !== 'active') throw notFound();
    try {
      await this.jobs.assertCapacity(ws, { producer: 'inflow' });
    } catch (e) {
      if (!(e instanceof RetryLaterError)) throw e;
      throw new PlatformError('queue_backpressure', 'The job queue is full; retry later', { retryAfterSeconds: e.delaySeconds });
    }
    const records = parseRecords(req.rawBody);
    // `Idempotency-Key` is validated on every path (400 when malformed). The HMAC covers the body only, so a signed call is
    // deduplicated by its body hash (receipts are never pruned) and the header is ignored, which the response says with
    // `Idempotency-Key-Ignored: true`: a captured request resent with a fresh key must not apply again. The key is used
    // only for `x-wb-secret` calls. Senders should sign the decompressed body.
    const bodyHash = createHash('sha256').update(req.rawBody).digest('hex');
    const headerKey = req.idempotencyKey === undefined ? undefined : receiptKey(req.idempotencyKey, bodyHash);
    const key = viaSignature ? `h:${bodyHash}` : (headerKey ?? `h:${bodyHash}`);
    const needles = viaSignature ? creds.secrets.flatMap((x) => secretNeedles(x)) : secretNeedles(req.secret ?? null);
    // never waits: a full gate is a retryable 503, and the slot is released whatever happens
    const release = this.gate.tryAcquire(ws);
    if (release === null) throw new PlatformError('queue_backpressure', 'Too many webhook calls are being processed; retry shortly.', { retryAfterSeconds: 1 });
    try {
      // the accepted-call bucket is spent in its own short transaction, BEFORE the sync-row lock
      const taken = await this.db.withWorker(ws, req.requestId, (tx) => this.bucket.take(tx, ws, `inflow_webhook:${syncId}`, WEBHOOK_PER_MINUTE));
      if (!taken.ok) throw limited(taken.waitSeconds);
      try {
        const out = await this.db.withWorker(ws, req.requestId, (tx) => this.#process(tx, ws, syncId, creds, records, key, req.requestId, needles));
        return { ...out, keyIgnored: viaSignature && headerKey !== undefined };
      } catch (e) {
        // a refusal for contention spends no token of the accepted-call bucket
        if (e instanceof PlatformError && e.code === 'rate_limited') await this.#refund(ws, syncId);
        throw e;
      }
    } finally {
      release();
    }
  }

  async #refund(ws: string, syncId: string): Promise<void> {
    await this.db.withWorker(ws, 'webhook-refund', async (tx) => {
      await sql`update public.rate_buckets set tokens = least(${WEBHOOK_PER_MINUTE}::numeric, tokens + 1)
                where workspace_id = ${ws}::uuid and bucket_key = ${`inflow_webhook:${syncId}`}`.execute(tx);
    });
  }

  /** `401 invalid_signature` unless `x-wb-signature` (else `x-wb-secret`) checks out. A failed check spends a token of the auth bucket. */
  async #authenticate(req: WebhookRequest, c: Credentials): Promise<boolean> {
    if (c.signature !== undefined) {
      const ok = c.scheme ? verifyConfigured(req.rawBody, req.header ?? (() => undefined), c.scheme, c.secrets, Date.now()) : verifyDefault(req.rawBody, c.signature, c.secrets);
      if (ok) return true;
      await this.#chargeAuth(c.workspaceId, req);
      throw badSignature();
    }
    // a sync with a scheme takes only that scheme: the bcrypt header has no timestamp window and no body binding
    if (req.secret !== undefined && !c.schemeSet) {
      await this.#chargeAuth(c.workspaceId, req); // before the bcrypt work, which costs CPU whatever the answer
      if (await verifySecretHeader(req.secret, c.hash)) return false;
      throw badSignature();
    }
    await this.#chargeAuth(c.workspaceId, req);
    throw badSignature();
  }

  async #chargeAuth(ws: string, req: WebhookRequest): Promise<void> {
    const r = await this.db.withWorker(ws, req.requestId, (tx) => this.bucket.take(tx, ws, `inflow_webhook_auth:${req.syncId.toLowerCase()}`, WEBHOOK_AUTH_PER_MINUTE));
    if (!r.ok) throw limited(r.waitSeconds);
  }

  async #process(tx: Transaction<DB>, ws: string, syncId: string, creds: Credentials, records: Record<string, unknown>[], key: string, requestId: string, needles: string[]): Promise<Omit<WebhookOutcome, 'keyIgnored'>> {
    // Bounded statement time for the whole call.
    await sql`select set_config('statement_timeout', ${String(Math.trunc(this.limits.webhookStatementTimeoutMs ?? DEFAULT_WEBHOOK_STATEMENT_TIMEOUT_MS))}, true)`.execute(tx);
    // Serialises calls of one sync with `FOR NO KEY UPDATE NOWAIT` (an FK key-share lock, e.g. a run insert, does not
    // conflict). A busy sync is retried for ~200 ms with jitter, then refused with a retryable 429 + Retry-After: 1 (no
    // connection queues on the lock; the caller's bucket token is refunded and no receipt exists). The secret must still
    // be the one that was checked (a rotation in between is a 401).
    let syncRow: SyncRow | undefined;
    const deadline = Date.now() + LOCK_RETRY_MS;
    for (;;) {
      await sql`savepoint wh_lock`.execute(tx);
      try {
        syncRow = (await tx.selectFrom('inflow_syncs').select([...SYNC_COLUMNS]).where('workspace_id', '=', ws).where('id', '=', syncId).forNoKeyUpdate().noWait().executeTakeFirst()) as SyncRow | undefined;
        await sql`release savepoint wh_lock`.execute(tx);
        break;
      } catch (e) {
        if ((e as { code?: string }).code !== '55P03') throw e;
        await sql`rollback to savepoint wh_lock`.execute(tx);
        if (Date.now() >= deadline) throw limited(1);
        await new Promise((r) => setTimeout(r, 15 + Math.random() * 35));
      }
    }
    if (!syncRow || syncRow.trigger !== 'webhook' || !syncRow.enabled) throw notFound();
    const current = await tx.selectFrom('inflow_syncs').select('webhook_secret_hash').where('workspace_id', '=', ws).where('id', '=', syncId).executeTakeFirst();
    if ((current?.webhook_secret_hash ?? null) !== creds.hash) throw badSignature();

    const receipt = await sql<{ id: string }>`
      insert into public.inflow_webhook_receipts (workspace_id, sync_id, idempotency_key)
      values (${ws}::uuid, ${syncId}::uuid, ${key})
      on conflict (workspace_id, sync_id, idempotency_key) do nothing
      returning id`.execute(tx);
    if (receipt.rows.length === 0) return { result: { ...ZERO }, replay: true };

    const table = await this.catalog.load(tx, syncRow.table_id, { workspaceId: ws });
    if (syncRow.upsert_key_column_id !== null) {
      const keyCol = table.table.columns.find((c) => c.id === syncRow.upsert_key_column_id);
      if (!keyCol) throw new PlatformError('invalid_config', 'The upsert key column does not exist on this table.');
      await assertUpsertKeyReady(tx, table, keyCol.key);
    }
    await this.quotas.assertRunAllowed(tx, ws);

    let run: RunRow;
    try {
      run = (await tx
        .insertInto('inflow_runs')
        .values({ workspace_id: ws, sync_id: syncId, trigger: 'webhook', status: 'queued', cursor_before: syncRow.cursor_value })
        .returning([...RUN_COLUMNS])
        .executeTakeFirstOrThrow()) as RunRow;
      await linkStep(tx, ws, { kind: 'inflow_run', id: run.id }, 'webhook');
      await addTraceKeys(tx, ws, [{ kind: 'sync', refId: run.id }]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new PlatformError('sync_running', 'A run of this sync is already in progress.');
      throw e;
    }
    if (!(await this.steps.begin(tx, ws, run, syncRow, 0))) {
      // begin refused and marked the run failed ("<code>: <message>"): surface that refusal instead of carrying on over it
      const why = (await sql<{ error: string | null }>`select error from public.inflow_runs where workspace_id = ${ws}::uuid and id = ${run.id}::uuid`.execute(tx)).rows[0]?.error ?? '';
      const at = why.indexOf(': ');
      const code = why.slice(0, at) === 'upsert_key_not_ready' ? 'upsert_key_not_ready' : why.slice(0, at) === 'quota_exceeded' ? 'quota_exceeded' : 'invalid_config';
      throw new PlatformError(code, at > 0 ? why.slice(at + 2) : 'The run could not start.');
    }

    const sync = this.syncs.toDTO(syncRow);
    const tctx: TenantContext = { workspaceId: ws, actor: this.steps.actor(syncId), requestId };
    const mapped: MappedRecord[] = [];
    const logic = await this.ruleLogic.forRecords(tctx, sync, records, tx, table.table.columns);
    for (const r of records) {
      const m = await mapRecord(r, sync, table.table.columns, this.steps.transformRunner(tctx), logic);
      // a webhook has no lookup step: a sync saved with matchBy before that was refused fails the record rather than writing an empty link
      mapped.push(failPendingReferences(m));
    }
    logic?.hashKey?.fill(0); // the row-hash key is only needed while the page maps
    const counts = await this.upserter.upsertBatch(tx, table, sync, run.id, mapped, records, { needles });
    await this.steps.writeErrors(tx, ws, run.id, counts, needles);
    const total = counts.inserted + counts.updated + counts.unchanged + counts.failed;
    await sql`
      insert into public.inflow_run_pages (workspace_id, run_id, page_no, cursor, status, rows, committed_at)
      values (${ws}::uuid, ${run.id}::uuid, 0, null, 'committed', ${total}::int, now())`.execute(tx);
    const status = counts.failed > 0 ? 'partial' : 'succeeded';
    await sql`
      update public.inflow_runs
         set pages = 1, rows_inserted = ${counts.inserted}::int, rows_updated = ${counts.updated}::int, rows_unchanged = ${counts.unchanged}::int,
             rows_failed = ${counts.failed}::int, status = ${status}, finished_at = now(), last_progress_at = now()
       where workspace_id = ${ws}::uuid and id = ${run.id}::uuid`.execute(tx);
    await this.rowEvents.publishPage(tx, table, counts.rowIds, { origin: 'inflow', actorId: null, syncRunId: run.id });
    await sql`update public.inflow_webhook_receipts set status = ${status}, rows = ${total}::int where workspace_id = ${ws}::uuid and id = ${receipt.rows[0]!.id}::uuid`.execute(tx);
    await this.alerts.runEnded(tx, ws, run.id, status, {});
    return { result: { inserted: counts.inserted, updated: counts.updated, unchanged: counts.unchanged, failed: counts.failed, ...((counts.exceptions ?? 0) > 0 ? { exceptions: counts.exceptions } : {}) }, replay: false };
  }
}
