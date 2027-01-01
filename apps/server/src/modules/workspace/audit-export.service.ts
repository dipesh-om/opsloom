import { Injectable } from '@nestjs/common';
import { type AuditEntryDTO, type AuditExportQuery, decodeCursor, encodeCursor, type SortSpec } from '@wb/types';
import type { Response } from 'express';
import { sql } from 'kysely';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { streamCsv } from '../rows/query/export';
import { AUDIT_EXPORT_BATCH, AUDIT_EXPORT_LIMITS, AUDIT_EXPORT_MAX_ROWS, type AuditExportColumn, auditExportTooLarge, auditExportWhere, auditContentType, auditExportChunks, auditFilename, primed } from './audit-export';
import { writeAuditEntry } from './audit.service';
import { PermissionService } from './permission.service';

const SORT: SortSpec = { column: 'created_at', dir: 'desc' };
const CREATED_AT_TEXT = sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
export const AUDIT_EXPORT_ACTION = 'audit.exported';
export const AUDIT_EXPORT_REFUSED_ACTION = 'audit.export_refused';

export const WORKSPACE_AUDIT_COLUMNS: readonly AuditExportColumn<AuditEntryDTO>[] = [
  { header: 'id', cell: (r) => r.id },
  { header: 'createdAt', cell: (r) => r.createdAt },
  { header: 'actorId', cell: (r) => r.actorId },
  { header: 'action', cell: (r) => r.action },
  { header: 'targetType', cell: (r) => r.targetType },
  { header: 'targetId', cell: (r) => r.targetId },
  { header: 'requestId', cell: (r) => r.requestId },
  { header: 'data', cell: (r) => JSON.stringify(r.data) },
];

/**
 * `GET /v1/workspaces/:ws/audit/export` (SP1-05): the audit rows of a date range as CSV or JSONL, the viewer's filters, newest
 * first, in batches of 500 (each batch its own short transaction, so nothing is held in memory or open for the whole
 * transfer). The caller needs `view_audit` and `export_data`; the export is itself audited (`audit.exported`, counts only).
 */
@Injectable()
export class AuditExportService {
  constructor(
    private readonly db: DbService,
    private readonly permissions: PermissionService,
  ) {}

  #where(ctx: TenantContext, q: AuditExportQuery, after: { at: string; id: string } | null) {
    return auditExportWhere(ctx.workspaceId, q, after);
  }

  async export(ctx: TenantContext, q: AuditExportQuery, res: Response): Promise<void> {
    // both permissions before the first row: an export of what the caller may read, by a caller who may export
    await this.permissions.require(ctx, 'view_audit');
    await this.permissions.require(ctx, 'export_data');
    const max = AUDIT_EXPORT_LIMITS.syncMaxRows;
    const counted = await this.db.withTenant(ctx, async (tx) => {
      const r = await sql<{ n: string }>`select count(*)::text as n from (select 1 from public.audit_log where ${this.#where(ctx, q, null)} limit ${max + 1}) c`.execute(tx);
      return Number(r.rows[0]?.n ?? 0);
    });
    if (counted > max) {
      // before any byte is sent; the attempt is on the trail (counts and the range, never a filter value)
      await this.db.withTenant(ctx, (tx) =>
        writeAuditEntry(tx as never, ctx, {
          action: AUDIT_EXPORT_REFUSED_ACTION,
          targetType: 'audit_log',
          targetId: null,
          data: { reason: 'too_many_rows', max, from: q.from, to: q.to, format: q.format, filters: [q.action, q.actor, q.target].filter((v) => v !== undefined).length },
        }),
      );
      throw auditExportTooLarge(max);
    }

    const chunks = auditExportChunks<AuditEntryDTO>({
      format: q.format,
      columns: WORKSPACE_AUDIT_COLUMNS,
      maxRows: AUDIT_EXPORT_MAX_ROWS,
      page: async (cursor) => {
        const after = cursor ? decodeCursor(cursor, SORT) : null;
        const rows = await this.db.withTenant(ctx, async (tx) => {
          const r = await sql<AuditEntryDTO>`
            select id, actor_id as "actorId", action, coalesce(target_type, '') as "targetType", target_id as "targetId",
                   data, request_id as "requestId", ${CREATED_AT_TEXT} as "createdAt"
            from public.audit_log
            where ${this.#where(ctx, q, after ? { at: String(after.value), id: after.id } : null)}
            order by created_at desc, id desc
            limit ${AUDIT_EXPORT_BATCH + 1}`.execute(tx);
          return r.rows;
        });
        const items = rows.slice(0, AUDIT_EXPORT_BATCH);
        const last = items[items.length - 1];
        return { rows: items, next: rows.length > AUDIT_EXPORT_BATCH && last ? encodeCursor({ value: last.createdAt, id: last.id, sort: SORT }) : null };
      },
      audit: (rows, complete) =>
        this.db.withTenant(ctx, (tx) =>
          writeAuditEntry(tx as never, ctx, {
            action: AUDIT_EXPORT_ACTION,
            targetType: 'audit_log',
            targetId: null,
            // counts and the range, never a filter value
            data: {
              from: q.from,
              to: q.to,
              format: q.format,
              filters: [q.action, q.actor, q.target].filter((v) => v !== undefined).length,
              rows,
              ...(complete ? {} : { complete: false }),
            },
          }),
        ),
    });
    await streamCsv(res, auditFilename('workspace', q.from, q.to, q.format), await primed(chunks), auditContentType(q.format));
  }
}
