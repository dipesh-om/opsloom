import { randomUUID } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import { type Selectable, sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { isPgError, mapPgError } from '../../db/pg-errors';
import type { DB } from '../../db/schema.generated';
import { JobsService } from '../jobs/jobs.service';
import { writeAuditEntry } from '../workspace/audit.service';
import { type LedgerPostInput, type NormalizedLine, normalizePost, normalizeReverse, textIsStorable } from './ledger-post-input';

export interface LedgerLineView {
  account: string;
  bucket: string;
  amountMinor: string;
  currency: string;
}

export interface LedgerEntryView {
  id: string;
  seq: string;
  kind: string;
  idempotencyKey: string;
  reverses: string | null;
  historical: boolean;
  lines: LedgerLineView[];
}

export interface LedgerPostResult {
  /** True when the idempotency key already had an entry with the same request: nothing was written. */
  replayed: boolean;
  entry: LedgerEntryView;
}

export interface LedgerReverseInput {
  entryId: string;
  idempotencyKey: string;
  /** Required: a reversal is a correction and must say why. */
  reason: string;
  source?: Record<string, unknown>;
  approvedBy?: string;
  /** The run whose move reverses the entry (the workflow effect). */
  runId?: string;
  /** Set only by the manual-request service (it owns the `manual:` key prefix). */
  internal?: { manual?: boolean; opening?: boolean };
}

export interface EnsureAccountInput {
  /** `@...` makes a system account; any other key an ordinary one. */
  key: string;
  label: string;
  ownerTableId?: string;
  ownerRowId?: string;
}

type EntryRow = Selectable<DB['ledger_entries']>;

const SAVEPOINT = 'ledger_post';
const REPLAY_MESSAGE = 'ledger_idempotency_replay';

/** The per-account opening lock (design lock order 0). Same string and hash as the `ledger_opening_live` constraint trigger. */
export async function lockOpeningAccount(tx: Transaction<DB>, workspaceId: string, accountId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${'ledger_open:' + workspaceId + ':' + accountId}, 0))`.execute(tx);
}

const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}): PlatformError =>
  new PlatformError('validation_failed', message, { reason, ...extra });

/**
 * The one writer of ledger entries (design `docs/architecture/design/ce-l1-ledger.md` section 8). It takes the caller's tenant
 * transaction, so a posting commits or rolls back with the business change that caused it.
 *
 * Contract with the database core:
 * - the idempotency key is looked up first; the same key and request hash is a replay (no write, no seq), a different
 *   hash is `idempotency_mismatch`. The row trigger re-checks the key under the workspace counter lock, so two racing
 *   posts with one key produce one entry and one replay;
 * - the commit-time checks (balanced, exact reversal, no-negative) are forced with `SET CONSTRAINTS ledger_check_entry
 *   IMMEDIATE` inside a savepoint, so a refusal surfaces here, rolls back only this entry and leaves the caller's
 *   transaction usable (the payments path relies on it to contain a failed post);
 * - the poster must be the LAST lock acquirer of the caller's transaction (it takes the workspace counter row).
 * Amounts are integer minor-unit strings and BigInt; nothing is rounded.
 */
@Injectable()
export class LedgerPoster {
  /** `jobs` is absent only where a test builds the poster by hand: nothing is enqueued there. */
  constructor(@Optional() private readonly jobs?: JobsService) {}

  async post(tx: Transaction<DB>, ctx: TenantContext, input: LedgerPostInput): Promise<LedgerPostResult> {
    const n = normalizePost(input);
    const existing = await this.findByKey(tx, ctx.workspaceId, n.idempotencyKey);
    if (existing) return this.replay(tx, ctx, existing, n.requestHash);
    const ids = await this.resolve(tx, ctx.workspaceId, n.lines);
    return this.insert(tx, ctx, {
      kind: n.kind,
      idempotencyKey: n.idempotencyKey,
      requestHash: n.requestHash,
      effectiveAt: n.effectiveAt,
      reverses: null,
      reason: n.reason,
      source: n.source,
      approvedBy: n.approvedBy,
      runId: n.runId,
      lines: n.lines.map((l) => ({ ...l, accountId: ids.accounts.get(l.account)!, bucketId: ids.buckets.get(l.bucket)! })),
      audit: 'ledger.post',
    });
  }

  /**
   * (CE-L2) Posts one imported historical entry (key `hist:...`, `historical = true`): visible in lists and exports, never in a
   * balance or the cache, and exempt from no-negative. A replay with the same hash returns the entry; another hash is
   * `idempotency_mismatch`. The caller (the history import) has checked the cut-over and holds the gate.
   */
  async postHistorical(tx: Transaction<DB>, ctx: TenantContext, input: LedgerPostInput): Promise<LedgerPostResult> {
    const n = normalizePost(input, { historical: true });
    const existing = await this.findByKey(tx, ctx.workspaceId, n.idempotencyKey);
    if (existing) return this.replay(tx, ctx, existing, n.requestHash);
    const ids = await this.resolve(tx, ctx.workspaceId, n.lines);
    return this.insert(tx, ctx, {
      kind: 'posting',
      idempotencyKey: n.idempotencyKey,
      requestHash: n.requestHash,
      effectiveAt: n.effectiveAt,
      reverses: null,
      reason: n.reason,
      source: n.source,
      approvedBy: null,
      runId: null,
      historical: true,
      lines: n.lines.map((l) => ({ ...l, accountId: ids.accounts.get(l.account)!, bucketId: ids.buckets.get(l.bucket)! })),
      audit: 'ledger.historical',
    });
  }

  /**
   * Posts the exact negation of `entryId` as its reversal (the database checks the negation, a single reversal, and no
   * reversal of a reversal; a reversal of a historical entry stays historical). Requires a reason.
   */
  async reverse(tx: Transaction<DB>, ctx: TenantContext, input: LedgerReverseInput): Promise<LedgerPostResult> {
    const n = normalizeReverse(input);
    const requestHash = n.requestHash;
    const existing = await this.findByKey(tx, ctx.workspaceId, input.idempotencyKey);
    if (existing) return this.replay(tx, ctx, existing, requestHash);
    const target = await tx.selectFrom('ledger_entries').selectAll().where('workspace_id', '=', ctx.workspaceId).where('id', '=', n.entryId).executeTakeFirst();
    if (!target) throw new PlatformError('not_found', 'Not found');
    if (target.kind === 'reversal') throw new PlatformError('conflict', 'ledger_reversal_of_reversal', { reason: 'ledger_reversal_of_reversal' });
    // imported history is final at the cut-over like an opening: reversing it would move H behind a final opening (the database refuses too)
    if (target.historical && (await sql<{ passed: boolean }>`select coalesce(cutover_at <= pg_catalog.clock_timestamp(), false) as passed from public.ledger_settings where workspace_id = ${ctx.workspaceId}::uuid`.execute(tx)).rows[0]?.passed) {
      throw new PlatformError('conflict', 'history_after_cutover', { reason: 'history_after_cutover' });
    }
    // a reversal of an opening takes the account's opening lock before anything else the ledger locks (design lock order 0)
    if (target.kind === 'opening') await lockOpeningAccount(tx, ctx.workspaceId, await this.openingAccountId(tx, ctx.workspaceId, target.id));
    const lines = await tx
      .selectFrom('ledger_lines')
      .select(['account_id', 'bucket_id', 'amount_minor', 'currency'])
      .where('workspace_id', '=', ctx.workspaceId)
      .where('entry_id', '=', target.id)
      .execute();
    return this.insert(tx, ctx, {
      kind: 'reversal',
      idempotencyKey: input.idempotencyKey,
      requestHash,
      effectiveAt: null,
      reverses: target.id,
      reason: n.reason,
      source: { ...n.source, reverses: target.id },
      approvedBy: n.approvedBy,
      runId: n.runId,
      lines: lines.map((l) => ({ account: '', bucket: '', accountId: l.account_id, bucketId: l.bucket_id, amount: -BigInt(l.amount_minor), currency: l.currency })),
      audit: 'ledger.reverse',
      // (PAY-GAP-1) a reversal of an opening (every opening recompute) or of imported history is part of the cut-over: no event
      silent: target.kind === 'opening' || target.historical,
    });
  }

  /**
   * Posts an opening (kind `opening`, key `open:{account}:{generation}`). Only the opening service calls this, with the
   * account's opening lock already held; the database enforces the shape, the generation and one live opening per account.
   * The one-live-opening trigger is forced here too, so a refusal surfaces now and rolls back only this entry.
   */
  async postOpening(
    tx: Transaction<DB>,
    ctx: TenantContext,
    input: { idempotencyKey: string; requestHash: string; effectiveAt: Date; reason: string; source: Record<string, unknown>; lines: { accountId: string; bucketId: string; amount: bigint; currency: string; tag?: string }[]; deferLive?: boolean },
  ): Promise<LedgerPostResult> {
    return this.insert(tx, ctx, {
      kind: 'opening',
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      effectiveAt: input.effectiveAt,
      reverses: null,
      reason: input.reason,
      source: input.source,
      approvedBy: null,
      runId: null,
      lines: input.lines.map((l) => ({ account: '', bucket: '', ...l })),
      audit: 'ledger.opening',
      deferLive: input.deferLive === true,
    });
  }

  private async openingAccountId(tx: Transaction<DB>, workspaceId: string, entryId: string): Promise<string> {
    const r = await tx
      .selectFrom('ledger_lines as l')
      .innerJoin('ledger_accounts as a', (j) => j.onRef('a.workspace_id', '=', 'l.workspace_id').onRef('a.id', '=', 'l.account_id'))
      .select('l.account_id')
      .where('l.workspace_id', '=', workspaceId)
      .where('l.entry_id', '=', entryId)
      .where('a.system', '=', false)
      .executeTakeFirstOrThrow();
    return r.account_id;
  }

  /** Returns the account with `key`, creating it when absent. `@` keys are system accounts; an existing account is never changed. */
  async ensureAccount(tx: Transaction<DB>, ctx: TenantContext, input: EnsureAccountInput): Promise<{ id: string; key: string; system: boolean }> {
    if (typeof input.key !== 'string' || input.key.length < 1 || input.key.length > 200 || !textIsStorable(input.key)) throw refuse('ledger_key_invalid', 'Account keys are 1 to 200 characters');
    if (typeof input.label !== 'string' || input.label.length < 1 || input.label.length > 200 || !textIsStorable(input.label)) throw refuse('ledger_key_invalid', 'Account labels are 1 to 200 characters');
    await tx
      .insertInto('ledger_accounts')
      .values({
        workspace_id: ctx.workspaceId,
        key: input.key,
        label: input.label,
        owner_table_id: input.ownerTableId ?? null,
        owner_row_id: input.ownerRowId ?? null,
        system: input.key.startsWith('@'),
      })
      .onConflict((oc) => oc.columns(['workspace_id', 'key']).doNothing())
      .execute();
    const row = await tx.selectFrom('ledger_accounts').select(['id', 'key', 'system']).where('workspace_id', '=', ctx.workspaceId).where('key', '=', input.key).executeTakeFirstOrThrow();
    return row;
  }

  private mapDbError(e: Parameters<typeof mapPgError>[0]): PlatformError {
    if (e.code === '22003') return refuse('amount_not_integer_minor_units', 'A balance would exceed the supported range');
    if (e.code === '23505' && /one_reversal/.test(e.constraint ?? '')) return new PlatformError('conflict', 'ledger_already_reversed', { reason: 'ledger_already_reversed' });
    const mapped = mapPgError(e);
    // one place for the reason: database conflicts (PT409 messages) carry it in details too, like the poster's own
    if (mapped.code === 'conflict' && !(mapped.details as { reason?: string } | undefined)?.reason) return new PlatformError('conflict', mapped.message, { reason: mapped.message });
    return mapped;
  }

  /** Forces the one-live-opening check now (after the old opening was reversed in this transaction); a refusal is a conflict like any other ledger refusal. */
  async forceOpeningLive(tx: Transaction<DB>): Promise<void> {
    try {
      await sql.raw('set constraints ledger_opening_live immediate').execute(tx);
    } catch (e) {
      if (isPgError(e)) throw this.mapDbError(e);
      throw e;
    } finally {
      // never leave it immediate: an error aborts the statement, and later inserts must stay deferred
      await sql.raw('set constraints ledger_opening_live deferred').execute(tx).catch(() => undefined);
    }
  }

  private async findByKey(tx: Transaction<DB>, workspaceId: string, key: string): Promise<EntryRow | undefined> {
    return tx.selectFrom('ledger_entries').selectAll().where('workspace_id', '=', workspaceId).where('idempotency_key', '=', key).executeTakeFirst();
  }

  private async replay(tx: Transaction<DB>, ctx: TenantContext, existing: EntryRow, requestHash: string): Promise<LedgerPostResult> {
    if (existing.request_hash !== requestHash) {
      throw new PlatformError('idempotency_mismatch', 'This idempotency key was used for a different ledger entry', { reason: 'idempotency_mismatch' });
    }
    return { replayed: true, entry: await this.view(tx, ctx.workspaceId, existing) };
  }

  private async resolve(tx: Transaction<DB>, workspaceId: string, lines: NormalizedLine[]): Promise<{ accounts: Map<string, string>; buckets: Map<string, string> }> {
    const accountKeys = [...new Set(lines.map((l) => l.account))];
    const bucketKeys = [...new Set(lines.map((l) => l.bucket))];
    const [accounts, buckets] = await Promise.all([
      tx.selectFrom('ledger_accounts').select(['id', 'key']).where('workspace_id', '=', workspaceId).where('key', 'in', accountKeys).execute(),
      tx.selectFrom('ledger_buckets').select(['id', 'key']).where('workspace_id', '=', workspaceId).where('key', 'in', bucketKeys).execute(),
    ]);
    const a = new Map(accounts.map((r) => [r.key, r.id]));
    const b = new Map(buckets.map((r) => [r.key, r.id]));
    const missingAccount = accountKeys.find((k) => !a.has(k));
    if (missingAccount !== undefined) throw refuse('ledger_account_unknown', 'Unknown ledger account', { key: missingAccount });
    const missingBucket = bucketKeys.find((k) => !b.has(k));
    if (missingBucket !== undefined) throw refuse('ledger_bucket_unknown', 'Unknown ledger bucket', { key: missingBucket });
    return { accounts: a, buckets: b };
  }

  private async insert(
    tx: Transaction<DB>,
    ctx: TenantContext,
    p: {
      kind: string;
      idempotencyKey: string;
      requestHash: string;
      effectiveAt: Date | null;
      reverses: string | null;
      reason: string | null;
      source: Record<string, unknown>;
      approvedBy: string | null;
      runId: string | null;
      lines: (NormalizedLine & { accountId: string; bucketId: string; tag?: string })[];
      audit: string;
      deferLive?: boolean;
      historical?: boolean;
      silent?: boolean;
    },
  ): Promise<LedgerPostResult> {
    // deterministic line order: the same (account, bucket) order for every writer
    const lines = [...p.lines].sort((x, y) => (x.accountId + x.bucketId < y.accountId + y.bucketId ? -1 : x.accountId + x.bucketId > y.accountId + y.bucketId ? 1 : 0));
    await sql.raw(`savepoint ${SAVEPOINT}`).execute(tx);
    let entry: EntryRow;
    let view: LedgerEntryView;
    try {
      entry = await tx
        .insertInto('ledger_entries')
        .values({
          workspace_id: ctx.workspaceId,
          seq: '0', // assigned by the row trigger from the locked counter
          kind: p.kind,
          idempotency_key: p.idempotencyKey,
          request_hash: p.requestHash,
          effective_at: p.effectiveAt ?? sql<Date>`now()`,
          reverses: p.reverses,
          transfer_group: p.kind === 'transfer' ? randomUUID() : null,
          reason: p.reason,
          source: JSON.stringify(p.source),
          posted_by: ctx.actor.userId,
          approved_by: p.approvedBy,
          run_id: p.runId,
          ...(p.historical ? { historical: true } : {}),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await tx
        .insertInto('ledger_lines')
        .values(lines.map((l) => ({ workspace_id: ctx.workspaceId, entry_id: entry.id, account_id: l.accountId, bucket_id: l.bucketId, amount_minor: l.amount.toString(), currency: l.currency, tag: l.tag ?? null })))
        .execute();
      const checks = p.kind === 'opening' && !p.deferLive ? 'ledger_check_entry, ledger_opening_live' : 'ledger_check_entry';
      await sql.raw(`set constraints ${checks} immediate`).execute(tx);
      await sql.raw(`set constraints ${checks} deferred`).execute(tx);
      view = await this.view(tx, ctx.workspaceId, entry);
      await writeAuditEntry(tx, ctx, {
        action: p.audit,
        targetType: 'ledger_entry',
        targetId: entry.id,
        data: {
          idempotencyKey: entry.idempotency_key,
          kind: entry.kind,
          seq: entry.seq,
          reverses: entry.reverses,
          reason: entry.reason,
          lines: view.lines,
        },
      });
      await sql.raw(`release savepoint ${SAVEPOINT}`).execute(tx);
    } catch (e) {
      await sql.raw(`rollback to savepoint ${SAVEPOINT}`).execute(tx);
      await sql.raw('set constraints ledger_check_entry, ledger_opening_live deferred').execute(tx);
      await sql.raw(`release savepoint ${SAVEPOINT}`).execute(tx);
      if (isPgError(e)) {
        // a racing post with the same key committed first: that is a replay, not an error
        if (e.code === '23505' && e.message === REPLAY_MESSAGE) {
          const winner = await this.findByKey(tx, ctx.workspaceId, p.idempotencyKey);
          if (winner) return this.replay(tx, ctx, winner, p.requestHash);
        }
        throw this.mapDbError(e);
      }
      throw e;
    }
    await this.publishPosted(tx, ctx, entry, view, p);
    return { replayed: false, entry: view };
  }

  /**
   * (PAY-GAP-1) One `ledger.posted` message on `wb_events`, enqueued in the posting transaction (a rollback drops it) and only for a
   * fresh post: a replay returns before `insert`. Historical and opening entries emit nothing (a backfill or cut-over must not fire
   * automations). The payload names the entry and its accounts, never an amount or the free-text reason.
   */
  private async publishPosted(tx: Transaction<DB>, ctx: TenantContext, entry: EntryRow, view: LedgerEntryView, p: { kind: string; runId: string | null; historical?: boolean; silent?: boolean }): Promise<void> {
    if (!this.jobs || p.historical || p.silent || p.kind === 'opening') return;
    await this.jobs.enqueue(tx, {
      workspaceId: ctx.workspaceId,
      kind: 'ledger.posted',
      jobId: randomUUID(),
      idempotencyKey: `ledger.posted:${entry.id}`,
      depth: 0,
      rootRunId: p.runId,
      payload: { entryId: entry.id, seq: view.seq, kind: view.kind, reverses: view.reverses, accounts: [...new Set(view.lines.map((l) => l.account))].sort(), runId: p.runId },
    });
  }

  private async view(tx: Transaction<DB>, workspaceId: string, e: EntryRow): Promise<LedgerEntryView> {
    const rows = await tx
      .selectFrom('ledger_lines as l')
      .innerJoin('ledger_accounts as a', (j) => j.onRef('a.workspace_id', '=', 'l.workspace_id').onRef('a.id', '=', 'l.account_id'))
      .innerJoin('ledger_buckets as b', (j) => j.onRef('b.workspace_id', '=', 'l.workspace_id').onRef('b.id', '=', 'l.bucket_id'))
      .select(['a.key as account', 'b.key as bucket', 'l.amount_minor', 'l.currency'])
      .where('l.workspace_id', '=', workspaceId)
      .where('l.entry_id', '=', e.id)
      .orderBy('l.id')
      .execute();
    return {
      id: e.id,
      seq: String(e.seq),
      kind: e.kind,
      idempotencyKey: e.idempotency_key,
      reverses: e.reverses,
      historical: e.historical,
      lines: rows.map((r) => ({ account: r.account, bucket: r.bucket, amountMinor: String(r.amount_minor), currency: r.currency })),
    };
  }
}
