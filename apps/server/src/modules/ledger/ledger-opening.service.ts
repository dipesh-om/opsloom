import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { canonicalJson } from '../idempotency/request-hash';
import { writeAuditEntry } from '../workspace/audit.service';
import { parseMinorUnits, textIsStorable } from './ledger-post-input';
import { LedgerPoster, lockOpeningAccount, type LedgerEntryView } from './ledger-poster';

export interface RecomputeOpeningInput {
  /** `ledger_accounts.key` of the ordinary account (a driver) whose opening is computed. */
  account: string;
  /** T: the instant at which the old system produced `displayedMinor`. */
  asOf: Date | string;
  /** D: the outstanding the driver was shown, signed integer minor units as a string. */
  displayedMinor: string;
  /** The account's latest opening generation the caller saw (0 for none): compare-and-set against a delayed retry. */
  expectedGeneration: number;
  /** No imported history: the opening carries `split` (totalling D - P) as plain lines, with no drift line. */
  noHistory?: boolean;
  split?: { bucket: string; amountMinor: string }[];
}

export interface RecomputeOpeningResult {
  /** The live generation after the call (0 when the account has no opening). */
  generation: number;
  /** True when nothing was written: the live opening already has this source hash. */
  unchanged: boolean;
  entry: LedgerEntryView | null;
  /** H, P and the drift line (D - H - P, 0 on the no-history path) as integer strings. */
  historyMinor: string;
  liveMinor: string;
  driftMinor: string;
  sourceHash: string;
}

const SAVEPOINT = 'ledger_recompute';
const SKEW_MS = 5 * 60 * 1000;
const EQUITY = '@opening_equity';

const bad = (reason: string, message: string, extra: Record<string, unknown> = {}): PlatformError => new PlatformError('validation_failed', message, { reason, ...extra });
const conflict = (reason: string, message: string, extra: Record<string, unknown> = {}): PlatformError => new PlatformError('conflict', message, { reason, ...extra });

interface ValidatedInput {
  account: string;
  asOf: Date;
  displayed: bigint;
  expectedGeneration: number;
  noHistory: boolean;
  split: { bucket: string; amount: bigint }[];
}
interface OpeningRow {
  id: string;
  key: string;
  hash: string;
  gen: number;
  reversed: boolean;
}
interface BucketSum {
  bucket: string;
  id: string;
  currency: string;
  amount: bigint;
}

/**
 * Opening balances (design section 9). `recompute` derives the account's opening from the displayed figure D and the ledger:
 * opening lines = H (historical lines in the outstanding buckets) plus one `opening_drift` line D - H - P in the settlement
 * bucket, where P is the live postings dated at or before T that D already contains. One transaction, under the account's
 * opening lock (taken FIRST, before any other ledger lock; the database re-takes it at commit): the new generation is
 * posted and the live one reversed, or neither. The caller's transaction stays usable after a refusal.
 *
 * `sourceHash` covers D, T, the split, H, P, the settings and the highest live seq on the account, so a live posting that lands
 * after a first recompute (at any time) yields a new generation, and a cut-over can prove its last recompute saw every posting.
 */
@Injectable()
export class LedgerOpeningService {
  constructor(private readonly poster: LedgerPoster) {}

  async recompute(tx: Transaction<DB>, ctx: TenantContext, input: RecomputeOpeningInput): Promise<RecomputeOpeningResult> {
    const v = this.validate(input);
    const ws = ctx.workspaceId;
    const d = await this.derive(tx, ws, v);
    const { account, latest, live, lines, H, P, drift, sourceHash, maxSeq, settle } = d;
    const result = (generation: number, unchanged: boolean, entry: LedgerEntryView | null): RecomputeOpeningResult => ({
      generation,
      unchanged,
      entry,
      historyMinor: H.toString(),
      liveMinor: P.toString(),
      driftMinor: drift.toString(),
      sourceHash,
    });

    // the same inputs as the live opening: a replay or a no-op, whatever the caller thought the generation was
    if (live && live.hash === sourceHash) return result(live.gen, true, await this.view(tx, ws, live.id));
    if (v.expectedGeneration !== latest) throw conflict('opening_stale', 'The opening changed since it was read', { latestGeneration: latest });
    if (lines.length === 0 && !live) return result(0, true, null);

    const nextKey = `open:${account.key}:${latest + 1}`;
    const equityBucketLines = new Map<string, { bucket: BucketSum; amount: bigint }>();
    for (const l of lines) {
      const e = equityBucketLines.get(l.bucket.id) ?? { bucket: l.bucket, amount: 0n };
      e.amount -= l.amount;
      equityBucketLines.set(l.bucket.id, e);
    }
    await sql.raw(`savepoint ${SAVEPOINT}`).execute(tx);
    try {
      let entry: LedgerEntryView | null = null;
      if (lines.length > 0) {
        const equity = await this.poster.ensureAccount(tx, ctx, { key: EQUITY, label: 'Opening equity' });
        const posted = await this.poster.postOpening(tx, ctx, {
          idempotencyKey: nextKey,
          requestHash: sourceHash,
          effectiveAt: v.asOf,
          reason: `opening generation ${latest + 1}`,
          source: { kind: 'opening', asOf: v.asOf.toISOString(), displayedMinor: v.displayed.toString(), historyMinor: H.toString(), liveMinor: P.toString(), driftMinor: drift.toString(), noHistory: v.noHistory, split: v.split.map((x) => ({ bucket: x.bucket, amountMinor: x.amount.toString() })), maxLiveSeq: maxSeq },
          lines: [
            ...lines.map((l) => ({ accountId: account.id, bucketId: l.bucket.id, amount: l.amount, currency: l.bucket.currency, tag: l.tag })),
            ...[...equityBucketLines.values()].filter((e) => e.amount !== 0n).map((e) => ({ accountId: equity.id, bucketId: e.bucket.id, amount: e.amount, currency: e.bucket.currency })),
          ],
          deferLive: live !== null,
        });
        entry = posted.entry;
      }
      if (live) {
        try {
          await this.poster.reverse(tx, ctx, {
            entryId: live.id,
            idempotencyKey: `openrev:${account.key}:${live.gen}`,
            reason: `opening recomputed${lines.length > 0 ? ` as generation ${latest + 1}` : ' (nothing left to carry)'}`,
            internal: { opening: true },
          });
        } catch (e) {
          // the new opening was judged while the old one was still live; this is the final-balance check, same answer as generation 1
          if (e instanceof PlatformError && (e.details as { reason?: string } | undefined)?.reason === 'ledger_insufficient') {
            throw conflict('opening_negative_balance', 'The opening would leave the account negative in a bucket that does not allow it');
          }
          throw e;
        }
        await this.poster.forceOpeningLive(tx);
      }
      await writeAuditEntry(tx, ctx, {
        action: 'ledger.opening.recompute',
        targetType: 'ledger_account',
        targetId: account.id,
        data: { account: account.key, generation: lines.length > 0 ? latest + 1 : null, previousGeneration: live?.gen ?? null, asOf: v.asOf.toISOString(), displayedMinor: v.displayed.toString(), historyMinor: H.toString(), liveMinor: P.toString(), driftMinor: drift.toString(), noHistory: v.noHistory, sourceHash },
      });
      await sql.raw(`release savepoint ${SAVEPOINT}`).execute(tx);
      return result(lines.length > 0 ? latest + 1 : 0, false, entry);
    } catch (e) {
      await sql.raw(`rollback to savepoint ${SAVEPOINT}`).execute(tx);
      await sql.raw('set constraints ledger_check_entry, ledger_opening_live deferred').execute(tx);
      await sql.raw(`release savepoint ${SAVEPOINT}`).execute(tx);
      throw e;
    }
  }

  /**
   * Everything a recompute (or the cut-over's dry run) derives from D, T and the ledger, under the account's opening lock: the live
   * opening, the lines the next generation would carry and the source hash. Writes nothing.
   */
  private async derive(tx: Transaction<DB>, ws: string, v: ValidatedInput) {
    const account = await tx.selectFrom('ledger_accounts').select(['id', 'key', 'system']).where('workspace_id', '=', ws).where('key', '=', v.account).executeTakeFirst();
    if (!account || account.system) throw bad('ledger_account_unknown', 'Unknown ledger account', { key: v.account });
    await lockOpeningAccount(tx, ws, account.id);

    const settings = await tx.selectFrom('ledger_settings').select(['settlement_bucket_key', 'outstanding_bucket_keys']).where('workspace_id', '=', ws).executeTakeFirst();
    const outstanding = settings?.outstanding_bucket_keys ?? [];
    const settlementKey = settings?.settlement_bucket_key ?? null;
    if (settlementKey === null || outstanding.length === 0) throw conflict('opening_settings_missing', 'Set the outstanding buckets and the settlement bucket before computing openings');

    const openings = await this.openings(tx, ws, account.id);
    const latest = openings.reduce((m, o) => Math.max(m, o.gen), 0);
    const live = openings.find((o) => !o.reversed) ?? null;

    const history = await this.sums(tx, ws, account.id, outstanding, sql`e.historical`);
    const livePosts = await this.sums(tx, ws, account.id, outstanding, sql`not e.historical and e.kind <> 'opening' and e.effective_at <= ${v.asOf.toISOString()}::timestamptz and ${notOpeningReversal}`);
    const maxSeq = await this.maxLiveSeq(tx, ws, account.id);
    const settle = history.concat(livePosts).find((s) => s.bucket === settlementKey) ?? (await this.bucket(tx, ws, settlementKey));
    if ([...history, ...livePosts].some((s) => s.currency !== settle.currency)) throw conflict('opening_currency_mixed', 'The outstanding buckets of this account hold more than one currency');
    const total = (xs: BucketSum[]): bigint => xs.reduce((a, s) => a + s.amount, 0n);
    const H = total(history);
    const P = total(livePosts);

    const lines: { bucket: BucketSum; amount: bigint; tag?: string }[] = [];
    let drift = 0n;
    if (v.noHistory) {
      if (history.length > 0) throw conflict('opening_history_exists', 'This account has imported history; compute its opening from the history instead');
      const want = v.displayed - P;
      const got = v.split.reduce((a, s) => a + s.amount, 0n);
      if (got !== want) throw bad('opening_split_mismatch', 'The split must total D minus the live postings it already contains', { expectedMinor: want.toString(), gotMinor: got.toString() });
      for (const s of v.split) {
        if (!outstanding.includes(s.bucket)) throw bad('opening_split_bucket', 'The split uses a bucket that is not an outstanding bucket', { key: s.bucket });
        lines.push({ bucket: await this.bucketOf(tx, ws, s.bucket, settle.currency), amount: s.amount });
      }
    } else {
      if (v.split.length > 0) throw bad('opening_split_unexpected', 'A split is only used with noHistory');
      if (history.length === 0 && v.displayed !== 0n) throw conflict('opening_requires_history', 'Import the history first, or compute the opening with noHistory and a split');
      for (const h of history) if (h.amount !== 0n) lines.push({ bucket: h, amount: h.amount });
      drift = v.displayed - H - P;
      if (drift !== 0n) lines.push({ bucket: settle, amount: drift, tag: 'opening_drift' });
    }

    const sourceHash = createHash('sha256')
      .update(
        canonicalJson({
          d: v.displayed.toString(),
          t: v.asOf.toISOString(),
          noHistory: v.noHistory,
          split: v.split.map((s) => [s.bucket, s.amount.toString()]).sort(),
          h: history.map((s) => [s.bucket, s.amount.toString()]).sort(),
          p: livePosts.map((s) => [s.bucket, s.amount.toString()]).sort(),
          settlement: settlementKey,
          outstanding: [...outstanding].sort(),
          maxLiveSeq: maxSeq,
        }),
      )
      .digest('hex');
    return { account, openings, latest, live, lines, H, P, drift, settle, settlementKey, outstanding, sourceHash, maxSeq };
  }

  /**
   * The cut-over's dry run: is the live opening of `accountKey` still what a recompute from its own stored inputs would produce?
   * `fresh` is false when a live posting landed on the account since (the hash covers the highest live seq), the settings changed,
   * or the opening predates the stored inputs. Takes the account's opening lock first and writes nothing.
   */
  async dryRun(tx: Transaction<DB>, ws: string, accountKey: string): Promise<{ account: string; generation: number; fresh: boolean; reason: string | null }> {
    const acc = await tx.selectFrom('ledger_accounts').select(['id', 'key']).where('workspace_id', '=', ws).where('key', '=', accountKey).executeTakeFirstOrThrow();
    await lockOpeningAccount(tx, ws, acc.id);
    const openings = await this.openings(tx, ws, acc.id);
    const live = openings.find((o) => !o.reversed);
    if (!live) return { account: accountKey, generation: 0, fresh: true, reason: null };
    const src = (await tx.selectFrom('ledger_entries').select('source').where('workspace_id', '=', ws).where('id', '=', live.id).executeTakeFirstOrThrow()).source as Record<string, unknown> | null;
    const stale = (reason: string) => ({ account: accountKey, generation: live.gen, fresh: false, reason });
    if (!src || typeof src.asOf !== 'string' || typeof src.displayedMinor !== 'string' || (src.noHistory === true && !Array.isArray(src.split))) return stale('opening_inputs_missing');
    try {
      const v = this.validate({ account: accountKey, asOf: src.asOf, displayedMinor: src.displayedMinor, expectedGeneration: live.gen, noHistory: src.noHistory === true, split: (src.split as { bucket: string; amountMinor: string }[] | undefined) ?? [] });
      const d = await this.derive(tx, ws, v);
      return d.sourceHash === live.hash ? { account: accountKey, generation: live.gen, fresh: true, reason: null } : stale('opening_source_changed');
    } catch (e) {
      if (e instanceof PlatformError) return stale((e.details as { reason?: string } | undefined)?.reason ?? e.code);
      throw e;
    }
  }

  /** The accounts (ordinary, by key) that carry a live opening right now. */
  async liveOpeningAccounts(tx: Transaction<DB>, ws: string): Promise<{ id: string; key: string }[]> {
    const r = await sql<{ id: string; key: string }>`
      select distinct a.id, a.key from ledger_entries e
        join ledger_lines l on l.workspace_id = e.workspace_id and l.entry_id = e.id
        join ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id
       where e.workspace_id = ${ws} and e.kind = 'opening' and not a.system
         and not exists (select 1 from ledger_entries r where r.workspace_id = e.workspace_id and r.reverses = e.id)
       order by a.id`.execute(tx);
    return r.rows;
  }

  private validate(input: RecomputeOpeningInput): ValidatedInput {
    if (typeof input.account !== 'string' || input.account.length < 1 || input.account.length > 200 || !textIsStorable(input.account) || input.account.startsWith('@')) throw bad('ledger_key_invalid', 'account must be an ordinary account key');
    const asOf = input.asOf instanceof Date ? input.asOf : new Date(input.asOf);
    if (Number.isNaN(asOf.getTime()) || asOf.getTime() < Date.UTC(2000, 0, 1) || asOf.getTime() > Date.now() + SKEW_MS) throw bad('effective_at_invalid', 'asOf must be a time between 2000-01-01 and five minutes from now');
    const displayed = parseMinorUnits(input.displayedMinor);
    if (!Number.isInteger(input.expectedGeneration) || input.expectedGeneration < 0 || input.expectedGeneration > 999_999_999) throw bad('opening_generation_invalid', 'expectedGeneration is a whole number, 0 or more');
    const noHistory = input.noHistory === true;
    const rawSplit = input.split ?? [];
    if (!Array.isArray(rawSplit) || rawSplit.length > 50) throw bad('opening_split_invalid', 'split is a list of at most 50 buckets');
    const seen = new Set<string>();
    const split = rawSplit.map((s) => {
      if (typeof s?.bucket !== 'string' || seen.has(s.bucket)) throw bad('opening_split_invalid', 'split needs one entry per bucket key');
      seen.add(s.bucket);
      const amount = parseMinorUnits(s.amountMinor);
      if (amount === 0n) throw bad('opening_split_invalid', 'a split amount may not be zero');
      return { bucket: s.bucket, amount };
    });
    return { account: input.account, asOf, displayed, expectedGeneration: input.expectedGeneration, noHistory, split };
  }

  private async openings(tx: Transaction<DB>, ws: string, accountId: string): Promise<OpeningRow[]> {
    const rows = await sql<{ id: string; key: string; hash: string; reversed: boolean }>`
      select e.id, e.idempotency_key as key, e.request_hash as hash,
             exists (select 1 from ledger_entries r where r.workspace_id = e.workspace_id and r.reverses = e.id) as reversed
        from ledger_entries e
       where e.workspace_id = ${ws} and e.kind = 'opening'
         and exists (select 1 from ledger_lines l where l.workspace_id = e.workspace_id and l.entry_id = e.id and l.account_id = ${accountId})
       order by e.seq`.execute(tx);
    return rows.rows.map((r) => ({ id: r.id, key: r.key, hash: r.hash, reversed: r.reversed, gen: Number(r.key.slice(r.key.lastIndexOf(':') + 1)) }));
  }

  private async sums(tx: Transaction<DB>, ws: string, accountId: string, outstanding: string[], filter: ReturnType<typeof sql>): Promise<BucketSum[]> {
    const rows = await sql<{ bucket: string; id: string; currency: string; amount: string }>`
      select b.key as bucket, b.id, b.currency, sum(l.amount_minor)::text as amount
        from ledger_lines l
        join ledger_entries e on e.workspace_id = l.workspace_id and e.id = l.entry_id
        join ledger_buckets b on b.workspace_id = l.workspace_id and b.id = l.bucket_id
       where l.workspace_id = ${ws} and l.account_id = ${accountId} and b.key = any(${outstanding}::text[]) and ${filter}
       group by b.key, b.id, b.currency order by b.key`.execute(tx);
    return rows.rows.map((r) => ({ bucket: r.bucket, id: r.id, currency: r.currency, amount: BigInt(r.amount) }));
  }

  /** Highest seq of a live entry on the account (not historical, not an opening, not the reversal of an opening), at any time. */
  private async maxLiveSeq(tx: Transaction<DB>, ws: string, accountId: string): Promise<string | null> {
    const r = await sql<{ s: string | null }>`
      select max(e.seq)::text as s from ledger_entries e
       where e.workspace_id = ${ws} and not e.historical and e.kind <> 'opening' and ${notOpeningReversal}
         and exists (select 1 from ledger_lines l where l.workspace_id = e.workspace_id and l.entry_id = e.id and l.account_id = ${accountId})`.execute(tx);
    return r.rows[0]?.s ?? null;
  }

  private async bucket(tx: Transaction<DB>, ws: string, key: string): Promise<BucketSum> {
    const b = await tx.selectFrom('ledger_buckets').select(['id', 'key', 'currency']).where('workspace_id', '=', ws).where('key', '=', key).executeTakeFirst();
    if (!b) throw conflict('ledger_bucket_unknown', 'Unknown ledger bucket', { key });
    return { bucket: b.key, id: b.id, currency: b.currency, amount: 0n };
  }

  private async bucketOf(tx: Transaction<DB>, ws: string, key: string, currency: string): Promise<BucketSum> {
    const b = await this.bucket(tx, ws, key);
    if (b.currency !== currency) throw conflict('opening_currency_mixed', 'The outstanding buckets hold more than one currency');
    return b;
  }

  private async view(tx: Transaction<DB>, ws: string, entryId: string): Promise<LedgerEntryView> {
    const e = await tx.selectFrom('ledger_entries').selectAll().where('workspace_id', '=', ws).where('id', '=', entryId).executeTakeFirstOrThrow();
    const rows = await sql<{ account: string; bucket: string; amount_minor: string; currency: string }>`
      select a.key as account, b.key as bucket, l.amount_minor::text, l.currency
        from ledger_lines l join ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id
        join ledger_buckets b on b.workspace_id = l.workspace_id and b.id = l.bucket_id
       where l.workspace_id = ${ws} and l.entry_id = ${entryId} order by l.id`.execute(tx);
    return {
      id: e.id,
      seq: String(e.seq),
      kind: e.kind,
      idempotencyKey: e.idempotency_key,
      reverses: e.reverses,
      historical: e.historical,
      lines: rows.rows.map((r) => ({ account: r.account, bucket: r.bucket, amountMinor: r.amount_minor, currency: r.currency })),
    };
  }
}

/** The reversal of an opening is the opening's own bookkeeping: neither P nor the live seq counts it. */
const notOpeningReversal = sql`not (e.kind = 'reversal' and exists (select 1 from ledger_entries t where t.workspace_id = e.workspace_id and t.id = e.reverses and t.kind = 'opening'))`;
