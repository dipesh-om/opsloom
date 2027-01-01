import { Injectable } from '@nestjs/common';
import { type AuditEntryDTO, type AuditEntryInput, type AuditQuery, decodeCursor, encodeCursor, type Page, type SortSpec } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';

const AUDIT_SORT: SortSpec = { column: 'created_at', dir: 'desc' };
const DEFAULT_LIMIT = 50;
/** `created_at` as fixed-width UTC ISO with microseconds: lexicographic order = time order, and exact for the cursor. */
const CREATED_AT_TEXT = sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const ISO_US_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeAuditCursor(before: string): { at: string; id: string } {
  let c: { value: unknown; id: string };
  try {
    c = decodeCursor(before, AUDIT_SORT);
  } catch {
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  }
  if (typeof c.value !== 'string' || !ISO_US_RE.test(c.value) || !UUID_RE.test(c.id)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
  return { at: c.value, id: c.id };
}

/** Keys never written to `audit_log.data` (spec §5.2: secret values and Vault ids are never logged). */
export const AUDIT_SCRUB_RE = /(secret|token|password|secret_id|vault)/i;

function scrubValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(scrubValue);
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, inner] of Object.entries(v)) if (!AUDIT_SCRUB_RE.test(k)) out[k] = scrubValue(inner);
    return out;
  }
  return v;
}

/** Drops every key matching `AUDIT_SCRUB_RE` at any depth (objects inside arrays included). Returns a copy. */
export function scrubAuditData(data: Record<string, unknown> | undefined): Record<string, unknown> {
  return data ? (scrubValue(data) as Record<string, unknown>) : {};
}

/**
 * The audit insert itself (02 §3 WorkspaceModule "Internal (K)", C5), factored out of `AuditService.write` so it is
 * callable without DI: A's `writeDdlAudit` (`modules/tables/ddl-audit.ts`, interface decision A-9) backs onto this
 * function instead of duplicating the insert, without `TablesModule` needing to import `WorkspaceModule` for an
 * `AuditService` instance (that edge, plus `WorkspaceModule`'s existing import of `TablesModule` for
 * `TablesService.createWorkspaceSchema` and `AccessModule`'s import of `WorkspaceModule`, would otherwise form a
 * three-module DI cycle — see 03-interface-resolutions.md "Track K notes"). Inserts into `audit_log` inside the
 * caller's transaction, so a rollback drops the entry with the change it describes.
 */
export async function writeAuditEntry(tx: Transaction<DB>, ctx: TenantContext, entry: AuditEntryInput): Promise<void> {
  await tx
    .insertInto('audit_log')
    .values({
      workspace_id: ctx.workspaceId,
      actor_id: ctx.actor.userId,
      action: entry.action,
      target_type: entry.targetType,
      target_id: entry.targetId,
      // an entry written under an API key names the key (an id only), whoever the entry's actor is, and the person it says it acts for (CE-I6)
      data: JSON.stringify(scrubAuditData(ctx.actor.apiKeyId ? { ...entry.data, apiKeyId: ctx.actor.apiKeyId, ...(ctx.actor.onBehalfOf ? { onBehalfOf: ctx.actor.onBehalfOf } : {}) } : entry.data)),
      request_id: ctx.requestId,
    })
    .execute();
}

/** The only audit writer (02 §3 WorkspaceModule "Internal (K)", C5). */
@Injectable()
export class AuditService {
  constructor(private readonly db: DbService) {}

  write(tx: Transaction<DB>, ctx: TenantContext, entry: AuditEntryInput): Promise<void> {
    return writeAuditEntry(tx, ctx, entry);
  }

  /**
   * `GET /v1/workspaces/:ws/audit` (the caller's `view_audit` is checked by the route). Newest first, keyset on
   * `(created_at, id)`; `action` ending in `.` is a prefix match, else exact; `actor` = actor id, `target` = target id.
   */
  async list(ctx: TenantContext, q: AuditQuery): Promise<Page<AuditEntryDTO>> {
    const limit = q.limit ?? DEFAULT_LIMIT;
    const cursor = q.before ? decodeAuditCursor(q.before) : null;
    const where = [sql`workspace_id = ${ctx.workspaceId}::uuid`];
    if (q.action !== undefined) where.push(q.action.endsWith('.') ? sql`starts_with(action, ${q.action})` : sql`action = ${q.action}`);
    if (q.actor !== undefined) where.push(sql`actor_id::text = ${q.actor.toLowerCase()}`);
    if (q.target !== undefined) where.push(sql`target_id = ${q.target}`);
    if (cursor) where.push(sql`(created_at, id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`);
    const rows = await this.db.withTenant(ctx, async (tx) => {
      const r = await sql<AuditEntryDTO>`
        select id, actor_id as "actorId", action, coalesce(target_type, '') as "targetType", target_id as "targetId",
               data, request_id as "requestId", ${CREATED_AT_TEXT} as "createdAt"
        from public.audit_log
        where ${sql.join(where, sql` and `)}
        order by created_at desc, id desc
        limit ${limit + 1}`.execute(tx);
      return r.rows;
    });
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    const nextCursor = rows.length > limit && last ? encodeCursor({ value: last.createdAt, id: last.id, sort: AUDIT_SORT }) : null;
    return { items, nextCursor };
  }
}
