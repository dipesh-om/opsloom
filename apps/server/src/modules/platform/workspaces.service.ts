import { Injectable } from '@nestjs/common';
import {
  type Page,
  type PlatformAuditEntryDTO,
  PlatformAuditEntryDTOSchema,
  type PlatformAuditQuery,
  type PlatformWorkspaceDetailDTO,
  PlatformWorkspaceDetailDTOSchema,
  type WorkspaceUsageDTO,
  WorkspaceUsageDTOSchema,
  type PlatformWorkspaceSummaryDTO,
  PlatformWorkspaceSummaryDTOSchema,
  type PlatformWorkspacesQuery,
} from '@wb/types';
import { sql } from 'kysely';
import { DbService } from '../../db/db.service';
import type { PlatformContext } from './platform-context';

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string | Date).toISOString());

/** Platform workspace list and detail (metadata only) and the platform audit list: thin reads over the `private.platform_*` helpers. */
@Injectable()
export class PlatformWorkspacesService {
  constructor(private readonly db: DbService) {}

  async list(ctx: PlatformContext, q: PlatformWorkspacesQuery): Promise<Page<PlatformWorkspaceSummaryDTO>> {
    const limit = q.limit ?? 50;
    return this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<Record<string, unknown> & { cursor: string }>`
        select id::text as id, name, slug, status, status_reason, status_changed_at, purge_after, owner_id::text as owner_id, owner_email,
               member_count, created_at, quotas, usage, queue_depth, cursor
        from private.platform_workspaces(${q.q ?? null}, ${q.status ?? null}, ${q.before ?? null}, ${limit}::int)`.execute(tx);
      const items = r.rows.map((x) =>
        PlatformWorkspaceSummaryDTOSchema.parse({
          id: x.id, name: x.name, slug: x.slug, status: x.status, statusReason: x.status_reason,
          statusChangedAt: iso(x.status_changed_at), purgeAfter: iso(x.purge_after), ownerId: x.owner_id, ownerEmail: x.owner_email,
          memberCount: x.member_count, createdAt: iso(x.created_at), quotas: x.quotas, usage: x.usage, queueDepth: x.queue_depth,
        }),
      );
      return { items, nextCursor: r.rows.length >= limit ? r.rows[r.rows.length - 1].cursor : null };
    });
  }

  async detail(ctx: PlatformContext, id: string): Promise<PlatformWorkspaceDetailDTO> {
    return this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<{ d: unknown }>`select private.platform_workspace_detail(${id}::uuid) as d`.execute(tx);
      return PlatformWorkspaceDetailDTOSchema.parse(r.rows[0]?.d);
    });
  }

  /** 30 days of inflow rows and 720 hours of inflow runs against the quotas (`private.platform_workspace_usage`; `not_found` for an unknown id). */
  async usage(ctx: PlatformContext, id: string): Promise<WorkspaceUsageDTO> {
    return this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<{ d: unknown }>`select private.platform_workspace_usage(${id}::uuid) as d`.execute(tx);
      return WorkspaceUsageDTOSchema.parse(r.rows[0]?.d);
    });
  }

  async audit(ctx: PlatformContext, q: PlatformAuditQuery): Promise<Page<PlatformAuditEntryDTO>> {
    const limit = q.limit ?? 50;
    return this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<{ cursor: string; dto: unknown }>`
        select cursor, dto from private.platform_audit_list(${q.action ?? null}, ${q.actor ?? null}, ${q.workspace ?? null}, ${q.before ?? null}, ${limit}::int)`.execute(tx);
      const items = r.rows.map((x) => PlatformAuditEntryDTOSchema.parse(x.dto));
      return { items, nextCursor: r.rows.length >= limit ? r.rows[r.rows.length - 1].cursor : null };
    });
  }
}
