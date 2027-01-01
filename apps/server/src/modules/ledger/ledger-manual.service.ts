import { Injectable } from '@nestjs/common';
import {
  isUuid,
  type LedgerManualDecision,
  type LedgerManualListQuery,
  type LedgerManualPostRequest,
  type LedgerManualRequestDTO,
  type LedgerManualRequestPage,
  type LedgerReverseRequest,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { isPgError, mapPgError } from '../../db/pg-errors';
import type { DB } from '../../db/schema.generated';
import { assertPermission } from '../tables/permission';
import { writeAuditEntry } from '../workspace/audit.service';
import { normalizePost, normalizeReverse } from './ledger-post-input';
import { LedgerPoster } from './ledger-poster';

const DEFAULT_LIMIT = 50;
const ISO_US = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const COLS = sql`id, kind, payload, reason, requested_by as "requestedBy", state, decided_by as "decidedBy",
  to_char(decided_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "decidedAt", decision_note as "decisionNote", entry_id as "entryId",
  to_char(created_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "createdAt"`;

const reason = (code: string, message: string, status: 'conflict' | 'forbidden' = 'conflict'): PlatformError => new PlatformError(status, message, { reason: code });

function userId(ctx: TenantContext): string {
  if (ctx.actor.kind !== 'user' || !ctx.actor.userId) throw new PlatformError('forbidden', 'Manual ledger requests are made by signed-in users');
  return ctx.actor.userId;
}

/**
 * Manual postings and reversals with four eyes (design section 7). A request is filed under `ledger_request_manual`;
 * a different user holding `ledger_approve_manual` approves, which performs the real post with the key
 * `manual:{request id}` and `approvedBy` = the approver, in the same transaction as the decision. The API has no
 * single-person reversal and no way to claim the internal refund exemption or to create accounts.
 */
@Injectable()
export class LedgerManualService {
  constructor(
    private readonly db: DbService,
    private readonly poster: LedgerPoster,
  ) {}

  async requestPost(ctx: TenantContext, body: LedgerManualPostRequest): Promise<LedgerManualRequestDTO> {
    const me = userId(ctx);
    // the same validation the real post will run, so a request that could never post is refused now (the key is a placeholder)
    const n = normalizePost({ idempotencyKey: 'manual:validate', internal: { manual: true }, kind: body.kind, lines: body.lines, effectiveAt: body.effectiveAt, reason: body.reason, source: body.source });
    const payload = {
      kind: n.kind,
      lines: n.lines.map((l) => ({ account: l.account, bucket: l.bucket, amountMinor: l.amount.toString(), currency: l.currency })),
      effectiveAt: n.effectiveAt?.toISOString() ?? null,
      source: n.source,
    };
    return this.file(ctx, me, 'post', payload, n.reason!, n.requestHash);
  }

  async requestReverse(ctx: TenantContext, entryId: string, body: LedgerReverseRequest): Promise<LedgerManualRequestDTO> {
    const me = userId(ctx);
    if (!isUuid(entryId)) throw new PlatformError('not_found', 'Not found');
    const n = normalizeReverse({ entryId, idempotencyKey: 'manual:validate', reason: body.reason, internal: { manual: true } });
    return this.file(ctx, me, 'reverse', { entryId: n.entryId }, n.reason, n.requestHash, async (tx) => {
      const target = await sql<{ kind: string }>`select kind from public.ledger_entries where workspace_id = ${ctx.workspaceId}::uuid and id = ${n.entryId}::uuid`.execute(tx);
      if (!target.rows[0]) throw new PlatformError('not_found', 'Not found');
      if (target.rows[0].kind === 'reversal') throw reason('ledger_reversal_of_reversal', 'ledger_reversal_of_reversal');
      const done = await sql`select 1 from public.ledger_entries where workspace_id = ${ctx.workspaceId}::uuid and reverses = ${n.entryId}::uuid`.execute(tx);
      if (done.rows.length > 0) throw reason('ledger_already_reversed', 'ledger_already_reversed');
    });
  }

  async list(ctx: TenantContext, q: LedgerManualListQuery): Promise<LedgerManualRequestPage> {
    const limit = q.limit ?? DEFAULT_LIMIT;
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_read');
      // ids are uuid v7: newest first by id is newest first by time
      const rows = (
        await sql<LedgerManualRequestDTO>`
          select ${COLS} from public.ledger_manual_requests
           where workspace_id = ${ctx.workspaceId}::uuid
             ${q.state ? sql`and state = ${q.state}` : sql``}
             ${q.before ? sql`and id < ${q.before}::uuid` : sql``}
           order by id desc limit ${limit + 1}`.execute(tx)
      ).rows;
      const items = rows.slice(0, limit);
      return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.id : null };
    });
  }

  async get(ctx: TenantContext, id: string): Promise<LedgerManualRequestDTO> {
    if (!isUuid(id)) throw new PlatformError('not_found', 'Not found');
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_read');
      const r = (await sql<LedgerManualRequestDTO>`select ${COLS} from public.ledger_manual_requests where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid`.execute(tx)).rows[0];
      if (!r) throw new PlatformError('not_found', 'Not found');
      return r;
    });
  }

  async approve(ctx: TenantContext, id: string): Promise<LedgerManualRequestDTO> {
    const me = userId(ctx);
    if (!isUuid(id)) throw new PlatformError('not_found', 'Not found');
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_approve_manual');
      const req = await this.lock(tx, ctx.workspaceId, id);
      if (req.state === 'approved' && req.decidedBy === me) return req; // a retry of the same approval
      this.assertDecidable(req, me);
      const key = `manual:${id}`;
      let entryId: string;
      if (req.kind === 'post') {
        const p = req.payload as { kind: 'posting' | 'transfer'; lines: { account: string; bucket: string; amountMinor: string; currency: string }[]; effectiveAt: string | null; source: Record<string, unknown> };
        const res = await this.poster.post(tx, ctx, {
          idempotencyKey: key,
          internal: { manual: true },
          kind: p.kind,
          lines: p.lines,
          effectiveAt: p.effectiveAt ?? undefined,
          reason: req.reason,
          source: p.source,
          approvedBy: me,
        });
        entryId = res.entry.id;
      } else {
        const p = req.payload as { entryId: string };
        const res = await this.poster.reverse(tx, ctx, { entryId: p.entryId, idempotencyKey: key, reason: req.reason, approvedBy: me, internal: { manual: true } });
        entryId = res.entry.id;
      }
      const out = await this.decide(tx, ctx, id, sql`state = 'approved', decided_by = ${me}::uuid, decided_at = now(), entry_id = ${entryId}::uuid`);
      await writeAuditEntry(tx, ctx, { action: 'ledger.manual.approve', targetType: 'ledger_manual_request', targetId: id, data: { kind: req.kind, requestedBy: req.requestedBy, entryId } });
      return out;
    });
  }

  async reject(ctx: TenantContext, id: string, body: LedgerManualDecision): Promise<LedgerManualRequestDTO> {
    const me = userId(ctx);
    if (!isUuid(id)) throw new PlatformError('not_found', 'Not found');
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_approve_manual');
      const req = await this.lock(tx, ctx.workspaceId, id);
      if (req.state === 'rejected' && req.decidedBy === me) return req;
      this.assertDecidable(req, me);
      const out = await this.decide(tx, ctx, id, sql`state = 'rejected', decided_by = ${me}::uuid, decided_at = now(), decision_note = ${body.note ?? null}`);
      await writeAuditEntry(tx, ctx, { action: 'ledger.manual.reject', targetType: 'ledger_manual_request', targetId: id, data: { kind: req.kind, requestedBy: req.requestedBy, note: body.note ?? null } });
      return out;
    });
  }

  async cancel(ctx: TenantContext, id: string): Promise<LedgerManualRequestDTO> {
    const me = userId(ctx);
    if (!isUuid(id)) throw new PlatformError('not_found', 'Not found');
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_request_manual');
      const req = await this.lock(tx, ctx.workspaceId, id);
      if (req.requestedBy !== me) throw reason('ledger_manual_not_requester', 'Only the requester can withdraw a request', 'forbidden');
      if (req.state === 'cancelled') return req;
      if (req.state !== 'pending') throw reason('ledger_manual_decided', 'ledger_manual_decided');
      const out = await this.decide(tx, ctx, id, sql`state = 'cancelled'`);
      await writeAuditEntry(tx, ctx, { action: 'ledger.manual.cancel', targetType: 'ledger_manual_request', targetId: id, data: { kind: req.kind } });
      return out;
    });
  }

  private async file(ctx: TenantContext, me: string, kind: 'post' | 'reverse', payload: Record<string, unknown>, why: string, payloadHash: string, check?: (tx: Transaction<DB>) => Promise<void>): Promise<LedgerManualRequestDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'ledger_request_manual');
      if (check) await check(tx);
      let row: LedgerManualRequestDTO;
      try {
        row = (
          await sql<LedgerManualRequestDTO>`
            insert into public.ledger_manual_requests (workspace_id, kind, payload, payload_hash, reason, requested_by)
            values (${ctx.workspaceId}::uuid, ${kind}, ${JSON.stringify(payload)}::jsonb, ${payloadHash}, ${why}, ${me}::uuid)
            returning ${COLS}`.execute(tx)
        ).rows[0]!;
      } catch (e) {
        if (!isPgError(e)) throw e;
        const mapped = mapPgError(e);
        if (mapped.code === 'conflict' && !(mapped.details as { reason?: string } | undefined)?.reason) throw new PlatformError('conflict', mapped.message, { reason: mapped.message });
        throw mapped;
      }
      await writeAuditEntry(tx, ctx, { action: 'ledger.manual.request', targetType: 'ledger_manual_request', targetId: row.id, data: { kind, reason: why, payload } });
      return row;
    });
  }

  private async lock(tx: Transaction<DB>, ws: string, id: string): Promise<LedgerManualRequestDTO> {
    const r = (await sql<LedgerManualRequestDTO>`select ${COLS} from public.ledger_manual_requests where workspace_id = ${ws}::uuid and id = ${id}::uuid for update`.execute(tx)).rows[0];
    if (!r) throw new PlatformError('not_found', 'Not found');
    return r;
  }

  private assertDecidable(req: LedgerManualRequestDTO, me: string): void {
    if (req.state !== 'pending') throw reason('ledger_manual_decided', 'ledger_manual_decided');
    if (req.requestedBy === me) throw reason('ledger_manual_self_decision', 'You cannot decide your own request', 'forbidden');
  }

  private async decide(tx: Transaction<DB>, ctx: TenantContext, id: string, set: ReturnType<typeof sql>): Promise<LedgerManualRequestDTO> {
    try {
      return (await sql<LedgerManualRequestDTO>`update public.ledger_manual_requests set ${set} where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid returning ${COLS}`.execute(tx)).rows[0]!;
    } catch (e) {
      if (!isPgError(e)) throw e;
      const mapped = mapPgError(e);
      if (mapped.code === 'conflict' && !(mapped.details as { reason?: string } | undefined)?.reason) throw new PlatformError('conflict', mapped.message, { reason: mapped.message });
      throw mapped;
    }
  }
}
