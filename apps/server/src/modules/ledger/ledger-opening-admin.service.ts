import { Injectable } from '@nestjs/common';
import {
  decodeCursor,
  encodeCursor,
  isUuid,
  type LedgerDriftItemDTO,
  type LedgerDriftListQuery,
  type LedgerDriftPage,
  type LedgerDriftReviewDTO,
  type LedgerDriftReviewRequest,
  type LedgerOpeningRecomputeRequest,
  type LedgerOpeningRecomputeResult,
  type SortSpec,
} from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { assertPermission } from '../tables/permission';
import { writeAuditEntry } from '../workspace/audit.service';
import { LedgerOpeningService } from './ledger-opening.service';
import { lockOpeningAccount } from './ledger-poster';

const SEQ_SORT: SortSpec = { column: 'seq', dir: 'desc' };
const SEQ_RE = /^[1-9][0-9]{0,18}$/;
const DEFAULT_LIMIT = 50;
const ISO_US = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

const conflict = (reason: string, message: string): PlatformError => new PlatformError('conflict', message, { reason });

function userId(ctx: TenantContext): string {
  if (ctx.actor.kind !== 'user' || !ctx.actor.userId) throw new PlatformError('forbidden', 'Openings are managed by signed-in users');
  return ctx.actor.userId;
}

function seqCursor(before: string): string {
  try {
    const c = decodeCursor(before, SEQ_SORT);
    if (typeof c.value === 'string' && SEQ_RE.test(c.value) && isUuid(c.id)) return c.value;
  } catch {
    /* falls through */
  }
  throw new PlatformError('invalid_cursor', 'Invalid cursor');
}

interface DriftRow {
  kind: 'drift' | 'no_history';
  entryId: string;
  lineId: string | null;
  seq: string;
  account: string;
  key: string;
  bucket: string | null;
  amountMinor: string;
  currency: string | null;
  asOf: string;
  reviewedBy: string | null;
  note: string | null;
  reviewedAt: string | null;
}

/**
 * The HTTP face of openings: recompute (`ledger_manage_settings`), the drift list (`ledger_read`) and the drift review
 * (`ledger_manage_settings`, audited). The numbers and the locking are `LedgerOpeningService`'s.
 */
@Injectable()
export class LedgerOpeningAdminService {
  constructor(
    private readonly db: DbService,
    private readonly openings: LedgerOpeningService,
  ) {}

  async recompute(ctx: TenantContext, body: LedgerOpeningRecomputeRequest): Promise<LedgerOpeningRecomputeResult> {
    userId(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_manage_settings');
      const r = await this.openings.recompute(tx, ctx, { account: body.account, asOf: body.asOf, displayedMinor: body.displayedMinor, expectedGeneration: body.expectedGeneration, noHistory: body.noHistory, split: body.split });
      return { generation: r.generation, unchanged: r.unchanged, entryId: r.entry?.id ?? null, historyMinor: r.historyMinor, liveMinor: r.liveMinor, driftMinor: r.driftMinor, sourceHash: r.sourceHash };
    });
  }

  /** Live (unreversed) openings only, newest first by seq: drift lines, or openings posted without history. */
  async list(ctx: TenantContext, q: LedgerDriftListQuery): Promise<LedgerDriftPage> {
    const limit = q.limit ?? DEFAULT_LIMIT;
    const before = q.before ? seqCursor(q.before) : null;
    const ws = ctx.workspaceId;
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ws, 'ledger_read');
      const dated = sql`${q.from ? sql`and e.effective_at >= ${q.from}::timestamptz` : sql``} ${q.to ? sql`and e.effective_at <= ${q.to}::timestamptz` : sql``} ${before ? sql`and e.seq < ${before}::bigint` : sql``}`;
      const live = sql`e.kind = 'opening' and not exists (select 1 from public.ledger_entries r where r.workspace_id = e.workspace_id and r.reverses = e.id)`;
      const rows =
        q.kind === 'drift'
          ? (
              await sql<DriftRow>`
                select 'drift' as kind, e.id as "entryId", l.id as "lineId", e.seq::text as seq, a.key as account, e.idempotency_key as key, b.key as bucket,
                       l.amount_minor::text as "amountMinor", l.currency, to_char(e.effective_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "asOf",
                       v.reviewed_by as "reviewedBy", v.note, to_char(v.created_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "reviewedAt"
                  from public.ledger_lines l
                  join public.ledger_entries e on e.workspace_id = l.workspace_id and e.id = l.entry_id
                  join public.ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id
                  join public.ledger_buckets b on b.workspace_id = l.workspace_id and b.id = l.bucket_id
                  left join public.ledger_drift_reviews v on v.workspace_id = l.workspace_id and v.line_id = l.id
                 where l.workspace_id = ${ws}::uuid and l.tag = 'opening_drift' and ${live} ${dated}
                   ${q.account ? sql`and a.key = ${q.account}` : sql``}
                   ${q.acknowledged === 'true' ? sql`and v.id is not null` : q.acknowledged === 'false' ? sql`and v.id is null` : sql``}
                 order by e.seq desc limit ${limit + 1}`.execute(tx)
            ).rows
          : (
              await sql<DriftRow>`
                select 'no_history' as kind, e.id as "entryId", null::uuid as "lineId", e.seq::text as seq, a.key as account, e.idempotency_key as key, null::text as bucket,
                       coalesce(e.source ->> 'displayedMinor', '0') as "amountMinor", null::text as currency, to_char(e.effective_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "asOf",
                       null::uuid as "reviewedBy", null::text as note, null::text as "reviewedAt"
                  from public.ledger_entries e
                  join public.ledger_accounts a on a.workspace_id = e.workspace_id and not a.system
                   and exists (select 1 from public.ledger_lines l where l.workspace_id = e.workspace_id and l.entry_id = e.id and l.account_id = a.id)
                 where e.workspace_id = ${ws}::uuid and ${live} and e.source ->> 'noHistory' = 'true' ${dated}
                   ${q.account ? sql`and a.key = ${q.account}` : sql``}
                 order by e.seq desc limit ${limit + 1}`.execute(tx)
            ).rows;
      const page = rows.slice(0, limit);
      const items: LedgerDriftItemDTO[] = page.map((r) => ({
        kind: r.kind,
        entryId: r.entryId,
        lineId: r.lineId,
        seq: r.seq,
        account: r.account,
        generation: Number(r.key.slice(r.key.lastIndexOf(':') + 1)),
        bucket: r.bucket,
        amountMinor: r.amountMinor,
        currency: r.currency,
        asOf: r.asOf,
        review: r.reviewedBy && r.lineId ? { lineId: r.lineId, reviewedBy: r.reviewedBy, note: r.note!, createdAt: r.reviewedAt! } : null,
      }));
      const last = page[page.length - 1];
      return { items, nextCursor: rows.length > limit && last ? encodeCursor({ value: last.seq, id: last.entryId, sort: SEQ_SORT }) : null };
    });
  }

  /** Acknowledges a live drift line, once. The same note again returns the first review (no second audit row); a different note is 409 already_reviewed. */
  async review(ctx: TenantContext, lineId: string, body: LedgerDriftReviewRequest): Promise<LedgerDriftReviewDTO> {
    const me = userId(ctx);
    if (!isUuid(lineId)) throw new PlatformError('not_found', 'Not found');
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_manage_settings');
      const ws = ctx.workspaceId;
      const found = (
        await sql<{ accountId: string }>`
          select l.account_id as "accountId"
            from public.ledger_lines l
            join public.ledger_entries e on e.workspace_id = l.workspace_id and e.id = l.entry_id and e.kind = 'opening'
           where l.workspace_id = ${ws}::uuid and l.id = ${lineId}::uuid and l.tag = 'opening_drift'`.execute(tx)
      ).rows[0];
      if (!found) throw new PlatformError('not_found', 'Not found');
      // the recompute's lock, before the liveness check and the insert: a concurrent recompute cannot reverse the opening in between
      await lockOpeningAccount(tx, ws, found.accountId);
      const line = (
        await sql<{ entryId: string; account: string; amountMinor: string; reversed: boolean }>`
          select e.id as "entryId", a.key as account, l.amount_minor::text as "amountMinor",
                 exists (select 1 from public.ledger_entries r where r.workspace_id = e.workspace_id and r.reverses = e.id) as reversed
            from public.ledger_lines l
            join public.ledger_entries e on e.workspace_id = l.workspace_id and e.id = l.entry_id
            join public.ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id
           where l.workspace_id = ${ws}::uuid and l.id = ${lineId}::uuid`.execute(tx)
      ).rows[0]!;
      const existing = await this.existing(tx, ws, lineId);
      if (existing) return this.sameReview(existing, body);
      if (line.reversed) throw conflict('ledger_drift_not_live', 'This drift line belongs to an opening that was reversed');
      const inserted = (
        await sql<LedgerDriftReviewDTO>`
          insert into public.ledger_drift_reviews (workspace_id, line_id, reviewed_by, note) values (${ws}::uuid, ${lineId}::uuid, ${me}::uuid, ${body.note})
          on conflict (workspace_id, line_id) do nothing
          returning line_id as "lineId", reviewed_by as "reviewedBy", note, to_char(created_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "createdAt"`.execute(tx)
      ).rows[0];
      if (!inserted) return this.sameReview((await this.existing(tx, ws, lineId))!, body); // cannot happen under the lock; kept as a guard
      await writeAuditEntry(tx, ctx, {
        action: 'ledger.drift.review',
        targetType: 'ledger_line',
        targetId: lineId,
        data: { entryId: line.entryId, account: line.account, amountMinor: line.amountMinor, note: body.note },
      });
      return inserted;
    });
  }

  /** One immutable review per line: the same note again is the same answer, a different note is refused. */
  private sameReview(first: LedgerDriftReviewDTO, body: LedgerDriftReviewRequest): LedgerDriftReviewDTO {
    if (first.note !== body.note) throw conflict('already_reviewed', 'This drift line was already reviewed');
    return first;
  }

  private async existing(tx: Parameters<Parameters<DbService['withTenant']>[1]>[0], ws: string, lineId: string): Promise<LedgerDriftReviewDTO | undefined> {
    return (
      await sql<LedgerDriftReviewDTO>`
        select line_id as "lineId", reviewed_by as "reviewedBy", note, to_char(created_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "createdAt"
          from public.ledger_drift_reviews where workspace_id = ${ws}::uuid and line_id = ${lineId}::uuid`.execute(tx)
    ).rows[0];
  }
}
