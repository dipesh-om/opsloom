import { Injectable } from '@nestjs/common';
import { type PlatformAuditEntryDTO, PlatformAuditEntryDTOSchema, type PlatformAuditExportQuery } from '@wb/types';
import type { Response } from 'express';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import { DbService } from '../../db/db.service';
import { streamCsv } from '../rows/query/export';
import { type AuditExportColumn, auditContentType, auditExportChunks, auditFilename, AUDIT_EXPORT_LIMITS, AUDIT_EXPORT_MAX_ROWS, auditExportTooLarge, primed } from '../workspace/audit-export';
import { PlatformAuditService } from './platform-audit.service';
import type { PlatformContext } from './platform-context';

/** `private.platform_audit_list` returns at most this many rows a call. */
const PAGE = 200;
/** The largest uuid: a cursor at `<instant>|<this>` makes the first page start at the last row of that instant. */
const MAX_UUID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
/** Exports running at once on this API instance; a platform route has no workspace, so the workspace rate limiter does not see it. */
export const PLATFORM_EXPORTS_AT_ONCE = 2;
export const PLATFORM_AUDIT_EXPORT_ACTION = 'platform.audit.exported';
export const PLATFORM_AUDIT_EXPORT_REFUSED_ACTION = 'platform.audit.export_refused';

export const PLATFORM_AUDIT_COLUMNS: readonly AuditExportColumn<PlatformAuditEntryDTO>[] = [
  { header: 'id', cell: (r) => r.id },
  { header: 'createdAt', cell: (r) => r.createdAt },
  { header: 'actorId', cell: (r) => r.actorId },
  { header: 'actorEmail', cell: (r) => r.actorEmail },
  { header: 'action', cell: (r) => r.action },
  { header: 'targetType', cell: (r) => r.targetType },
  { header: 'targetId', cell: (r) => r.targetId },
  { header: 'workspaceId', cell: (r) => r.workspaceId },
  { header: 'workspaceSlug', cell: (r) => r.workspaceSlug },
  { header: 'reason', cell: (r) => r.reason },
  { header: 'requestId', cell: (r) => r.requestId },
  { header: 'data', cell: (r) => JSON.stringify(r.data) },
];

/**
 * `GET /v1/platform/audit/export` (SP1-05): the platform audit rows of a date range as CSV or JSONL, with the viewer's
 * filters. It pages `private.platform_audit_list` (200 rows a call, newest first) from the end of the range down to its start,
 * with the start of the range as the function's `p_after` lower bound (the `created_at` index bounds the scan to the range; a selective filter still reads every row of the range). Audited as `platform.audit.exported` (counts only).
 */
@Injectable()
export class PlatformAuditExportService {
  static active = 0;

  constructor(
    private readonly db: DbService,
    private readonly audit: PlatformAuditService,
  ) {}

  async export(ctx: PlatformContext, q: PlatformAuditExportQuery, res: Response): Promise<void> {
    if (PlatformAuditExportService.active >= PLATFORM_EXPORTS_AT_ONCE) {
      res.setHeader('Retry-After', '30');
      throw new PlatformError('rate_limited', 'Too many exports at once: try again shortly.', { retryAfterSeconds: 30 });
    }
    PlatformAuditExportService.active++;
    try {
      const start = `${new Date(q.to).toISOString().replace(/Z$/, '999Z')}|${MAX_UUID}`; // the whole last millisecond of the range
      await this.#assertWithinSyncCap(ctx, q, start);
      const chunks = auditExportChunks<PlatformAuditEntryDTO>({
        format: q.format,
        columns: PLATFORM_AUDIT_COLUMNS,
        maxRows: AUDIT_EXPORT_MAX_ROWS,
        page: async (cursor) => {
          const r = await this.db.withPlatform(ctx, (tx) =>
            sql<{ cursor: string; dto: unknown }>`
              select cursor, dto from private.platform_audit_list(${q.action ?? null}, ${q.actor ?? null}, ${q.workspace ?? null}, ${cursor ?? start}, ${PAGE}::int, ${q.from}::timestamptz)`.execute(tx),
          );
          const all = r.rows.map((x) => PlatformAuditEntryDTOSchema.parse(x.dto));
          // a short page was the last one: the function stops at the start of the range itself
          return { rows: all, next: r.rows.length === PAGE ? (r.rows[r.rows.length - 1]?.cursor ?? null) : null };
        },
        audit: (rows, complete) =>
          this.db.withPlatform(ctx, async (tx) => {
            await this.audit.write(tx, ctx, {
              action: PLATFORM_AUDIT_EXPORT_ACTION,
              targetType: 'audit_log',
              // counts and the range, never a filter value
              data: { from: q.from, to: q.to, format: q.format, filters: [q.action, q.actor, q.workspace].filter((v) => v !== undefined).length, rows, ...(complete ? {} : { complete: false }) },
            });
          }),
      });
      await streamCsv(res, auditFilename('platform', q.from, q.to, q.format), await primed(chunks), auditContentType(q.format));
    } finally {
      PlatformAuditExportService.active--;
    }
  }

  /**
   * (SP1-05a) The same pages the export reads, counted up to the sync cap + 1 before the first byte goes out; over it the attempt is
   * audited (counts and the range only) and refused with the narrowing message. At most cap + 1 rows are read for the count.
   */
  async #assertWithinSyncCap(ctx: PlatformContext, q: PlatformAuditExportQuery, start: string): Promise<void> {
    const max = AUDIT_EXPORT_LIMITS.syncMaxRows;
    let counted = 0;
    let cursor: string | null = null;
    while (counted <= max) {
      const r: { rows: { cursor: string }[] } = await this.db.withPlatform(ctx, (tx) =>
        sql<{ cursor: string }>`
          select cursor from private.platform_audit_list(${q.action ?? null}, ${q.actor ?? null}, ${q.workspace ?? null}, ${cursor ?? start}, ${PAGE}::int, ${q.from}::timestamptz)`.execute(tx),
      );
      counted += r.rows.length;
      if (r.rows.length < PAGE) break;
      cursor = r.rows[r.rows.length - 1]?.cursor ?? null;
      if (cursor === null) break;
    }
    if (counted <= max) return;
    await this.db.withPlatform(ctx, async (tx) => {
      await this.audit.write(tx, ctx, {
        action: PLATFORM_AUDIT_EXPORT_REFUSED_ACTION,
        targetType: 'audit_log',
        data: { reason: 'too_many_rows', max, from: q.from, to: q.to, format: q.format, filters: [q.action, q.actor, q.workspace].filter((v) => v !== undefined).length },
      });
    });
    throw auditExportTooLarge(max);
  }
}
