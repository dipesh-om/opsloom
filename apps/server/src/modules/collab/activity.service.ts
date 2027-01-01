import { Injectable } from '@nestjs/common';
import { type ActivityItem, type ActivityKind, ActivityKindEnum, type ActivityQuery, type EffectiveAccess, isUuid, type Page, isRecord } from '@wb/types';
import { sql } from 'kysely';
import { levelOf } from '../../common/access/column-levels';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { PermissionService } from '../workspace/permission.service';
import { type FeedRow, selectFeed } from './activity-sql';
import { RowContext } from './row-context';

const ACTIVITY_MAX_LIMIT = 100;
/** Edits by one person, with one origin, at most this far apart, merge into one item (page-local). */
export const COLLAPSE_WINDOW_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 1500;
/** Refill rounds (bounded: later rounds fetch bigger batches) when stripping empties the batch (a page of hidden-only edits must not come back short and cursor-bearing). */
const MAX_ROUNDS = 3;

type Change = { column: string; old?: unknown; new?: unknown };

/** What `stripActivity` needs to know about the table; REQUIRED, so a caller cannot skip the unknown-status-column drop. */
export interface StripContext {
  /** Keys of the table's live columns; a column missing from `access.columns` is hidden (fail closed). */
  columnKeys: Iterable<string>;
  /** Live column id -> key, to resolve a transition's status column and drop it when hidden or unknown. */
  columnKeyById: ReadonlyMap<string, string>;
  /**
   * Live column key -> creation time (ms). History names a column by key and a key is reused after a delete, so a change
   * older than the live column of that key belongs to an earlier column (maybe hidden then) and is not shown. A key missing from
   * the map is not a live column: its changes go too. Omitted by callers that only strip by level.
   */
  columnCreatedAt?: ReadonlyMap<string, number>;
}

const hiddenKeySet = (access: EffectiveAccess, ctx: StripContext): Set<string> => {
  const s = new Set<string>();
  for (const k of ctx.columnKeys) if (levelOf(access.columns, k) === 'hidden') s.add(k);
  for (const [k, l] of Object.entries(access.columns)) if (l === 'hidden') s.add(k);
  return s;
};

/**
 * Live keys whose column was created AFTER `at`: whatever the item says under such a key (a run input, a step log, a
 * context path) may be an earlier, since deleted column's value that was hidden then. Empty without `columnCreatedAt`.
 */
const recreatedSince = (ctx: StripContext, at: string): Set<string> => {
  const t = Date.parse(at);
  return new Set([...(ctx.columnCreatedAt ?? [])].filter(([, born]) => born > t).map(([k]) => k));
};

/**
 * True when the viewer lacks at least one column. Fails closed: an entry of `access.columns` that is not a live column
 * (a DELETED column whose access row lingers, whose data may still sit in old history) counts as hidden too.
 */
const hasHiddenColumns = (access: EffectiveAccess, ctx: StripContext, at: string): boolean => {
  if (recreatedSince(ctx, at).size > 0) return true;
  const live = new Set<string>();
  for (const k of ctx.columnKeys) {
    live.add(k);
    if (levelOf(access.columns, k) === 'hidden') return true;
  }
  return Object.entries(access.columns).some(([k, l]) => l === 'hidden' || !live.has(k));
};

/** `_archived` is a system column every reader may see change; any other unlisted key is hidden. */
const changeVisible = (access: EffectiveAccess, column: string, at: string, ctx: StripContext): boolean => {
  if (column === '_archived') return true;
  if (levelOf(access.columns, column) === 'hidden') return false;
  if (!ctx.columnCreatedAt) return true;
  const born = ctx.columnCreatedAt.get(column);
  return born !== undefined && Date.parse(at) >= born;
};

/**
 * Array shape `[{column, old, new}]` (row_history, and run_history before D): hidden columns are removed.
 * Object shape `{ "<context dot path>": {from, to} }` (D's engine: `jsonDiff(old context, new context)`): these are run
 * context paths, not column data, and a path may carry a copy of a cell, so they cannot be attributed to a column.
 * Conservative choice: shown only to a viewer who can see EVERY column, otherwise emptied.
 */
const stripChanges = (v: unknown, access: EffectiveAccess, hidden: boolean, at: string, ctx: StripContext): unknown => {
  if (Array.isArray(v)) return v.filter((c) => isRecord(c) && typeof c.column === 'string' && changeVisible(access, c.column, at, ctx));
  if (isRecord(v)) return hidden ? {} : v;
  return v;
};

/** Removes, at any depth, every object key naming a hidden column (step logs may echo cell values by key). */
const deepDrop = (v: unknown, hidden: Set<string>): unknown => {
  if (Array.isArray(v)) return v.map((x) => deepDrop(x, hidden));
  if (isRecord(v)) return Object.fromEntries(Object.entries(v).filter(([k]) => !hidden.has(k)).map(([k, x]) => [k, deepDrop(x, hidden)]));
  return v;
};

/** Step logs: hidden keys dropped at any depth; with hidden columns, the free-text `message` (may quote values) goes too. */
const stripSteps = (steps: unknown, hiddenKeys: Set<string>, anyHidden: boolean): unknown => {
  const dropped = deepDrop(steps, hiddenKeys);
  if (!anyHidden || !Array.isArray(dropped)) return dropped;
  return dropped.map((st) => (isRecord(st) ? Object.fromEntries(Object.entries(st).filter(([k]) => k !== 'message')) : st));
};

/**
 * Removes what the viewer may not see. `changes` of `edit`/`inflow`/`workflow_write` lose their hidden columns and an
 * item left with none is dropped (null). A `transition` keeps its shape; it is dropped when its status column is
 * hidden or unknown. Its `changes` follow `stripChanges`. Its `input` (the engine's input may be a MAPPED echo of a
 * cell under a different key, e.g. `sal` <- `salary`, which no key-name filter can catch) is `null` with
 * `inputHidden: true` for any viewer with at least one hidden column; otherwise it is kept (deepDrop as belt and
 * braces). `steps` lose hidden keys and, for such viewers, each step's `message`. An `assignment` of a hidden status
 * column is DROPPED (never shown with a null key): a null key would still reveal that the hidden column exists.
 * `ctx` is required (fails closed on unknown status columns).
 */
export function stripActivity(item: ActivityItem, access: EffectiveAccess, ctx: StripContext, writtenAt: string = item.at): ActivityItem | null {
  const d = item.data;
  switch (item.kind) {
    case 'edit':
    case 'inflow':
    case 'workflow_write': {
      const changes = stripChanges(d.changes, access, hasHiddenColumns(access, ctx, writtenAt), writtenAt, ctx);
      if (Array.isArray(changes) && changes.length === 0) return null;
      if (isRecord(changes) && Object.keys(changes).length === 0) return null;
      return { ...item, data: { ...d, changes } };
    }
    case 'assignment': {
      const key = d.statusColumnKey;
      return typeof key === 'string' && levelOf(access.columns, key) === 'hidden' ? null : item;
    }
    case 'transition': {
      const id = d.statusColumnId;
      const key = typeof id === 'string' ? ctx.columnKeyById.get(id) : undefined;
      if (key === undefined || levelOf(access.columns, key) === 'hidden') return null;
      const anyHidden = hasHiddenColumns(access, ctx, item.at);
      const hidden = new Set([...hiddenKeySet(access, ctx), ...recreatedSince(ctx, item.at)]);
      const input = anyHidden ? { input: null, inputHidden: true } : { input: deepDrop(d.input, hidden) };
      return { ...item, data: { ...d, changes: stripChanges(d.changes, access, anyHidden, item.at, ctx), ...input, steps: stripSteps(d.steps, hidden, anyHidden) } };
    }
    default:
      return item;
  }
}

/**
 * Merges adjacent `edit` items (same NON-null actor, same origin, all on this page) into the newest item's id and time,
 * with the oldest `old` and newest `new` per column. A run never spans more than 15 minutes: an item merges only when
 * it is within 15 minutes of the run's newest item (the survivor's own time). A merge that would cancel out entirely
 * (A -> B -> A) is NOT made: the pair stays as two items (lossless). Null actors (inflow, engine) never collapse with
 * each other. Run AFTER stripping, so a merge can never combine or expose a hidden column. Page-local by design.
 */
export function collapseEdits(items: ActivityItem[]): ActivityItem[] {
  const out: ActivityItem[] = [];
  for (const it of items) {
    const prev = out[out.length - 1];
    if (
      prev && prev.kind === 'edit' && it.kind === 'edit' && prev.actorId !== null && prev.actorId === it.actorId &&
      prev.data.origin === it.data.origin && Date.parse(prev.at) - Date.parse(it.at) <= COLLAPSE_WINDOW_MS
    ) {
      const merged = new Map<string, Change>();
      for (const c of (it.data.changes as Change[]) ?? []) merged.set(c.column, { ...c });
      for (const c of (prev.data.changes as Change[]) ?? []) {
        const m = merged.get(c.column);
        merged.set(c.column, m ? { column: c.column, old: m.old, new: c.new } : { ...c });
      }
      const changes = [...merged.values()].filter((c) => JSON.stringify(c.old) !== JSON.stringify(c.new));
      if (changes.length > 0) {
        out[out.length - 1] = { ...prev, data: { ...prev.data, changes } };
        continue;
      }
    }
    out.push(it);
  }
  return out;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const pad = (at: string): string => (at.includes('.') ? at.replace(/\.(\d+)Z$/, (_, f: string) => `.${f.padEnd(6, '0')}Z`) : at.replace(/Z$/, '.000000Z'));
/** A syntactically valid ISO string can still be a non-date (2026-02-30, month 13, year 0000): round-trip it. */
function isRealInstant(at: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(at);
  if (!m) return false;
  const [y, mo, d, h, mi, sec] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  if (y < 1) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d && dt.getUTCHours() === h && dt.getUTCMinutes() === mi && dt.getUTCSeconds() === sec;
}
const invalidCursor = () => new PlatformError('invalid_cursor', 'Invalid cursor');

export function encodeFeedCursor(c: { at: string; id: string }): string {
  return Buffer.from(JSON.stringify({ at: c.at, id: c.id }), 'utf8').toString('base64url');
}

/** `nextCursor` (base64url `{at, id}`), or the client's `before` (ISO time) + `beforeId`. */
export function decodeFeedCursor(before: string | undefined, beforeId: string | undefined): { at: string; id: string } | null {
  if (before === undefined && beforeId === undefined) return null;
  let at: unknown = before;
  let id: unknown = beforeId;
  if (before !== undefined && !ISO_RE.test(before)) {
    try {
      const j = JSON.parse(Buffer.from(before, 'base64url').toString('utf8')) as { at?: unknown; id?: unknown };
      at = j.at;
      id = j.id;
    } catch {
      throw invalidCursor();
    }
  }
  if (typeof at !== 'string' || !ISO_RE.test(at) || !isRealInstant(at) || typeof id !== 'string' || !isUuid(id)) throw invalidCursor();
  return { at: pad(at), id: id.toLowerCase() };
}

const bad = (path: string, message: string) => new PlatformError('validation_failed', message, { issues: [{ path: [path], message }] });

function parseQuery(q: ActivityQuery): { kinds: ActivityKind[] | null; limit: number } {
  let limit = ACTIVITY_MAX_LIMIT;
  if (q.limit !== undefined) {
    if (!/^\d+$/.test(q.limit) || Number(q.limit) < 1 || Number(q.limit) > ACTIVITY_MAX_LIMIT) throw bad('limit', `limit must be 1-${ACTIVITY_MAX_LIMIT}`);
    limit = Number(q.limit);
  }
  let kinds: ActivityKind[] | null = null;
  if (q.kinds !== undefined) {
    const parsed = q.kinds.split(',').map((k) => ActivityKindEnum.safeParse(k.trim()));
    if (parsed.some((p) => !p.success)) throw bad('kinds', 'unknown activity kind');
    kinds = [...new Set(parsed.map((p) => p.data!))];
  }
  return { kinds, limit };
}

const localPart = (email: string | null) => email?.split('@')[0];

/**
 * Track P Task 7: the unified row feed. Read-your-writes matters (a comment posted a moment ago must show), so it
 * uses `withTenant` like the other collab reads rather than a replica.
 */
@Injectable()
export class ActivityService {
  constructor(
    private readonly db: DbService,
    private readonly rowContext: RowContext,
    private readonly permissions: PermissionService,
  ) {}

  async list(ctx: TenantContext, tableId: string, rowId: string, query: ActivityQuery): Promise<Page<ActivityItem>> {
    const { kinds, limit } = parseQuery(query);
    const cursor = decodeFeedCursor(query.before, query.beforeId);
    return this.db.withTenant(ctx, async (tx) => {
      const { table, access } = await this.rowContext.load(tx, ctx, tableId, rowId, 'view'); // VIEW first: 404 for non-readers
      await sql`select set_config('statement_timeout', ${`${TIMEOUT_MS}ms`}, true)`.execute(tx);
      const monitor = (await this.permissions.permissionsIn(tx, ctx)).includes('monitor_runs');
      const born = await sql<{ key: string; created_at: Date }>`select key, created_at from public.data_columns where workspace_id = ${ctx.workspaceId}::uuid and table_id = ${tableId}::uuid and deleted_at is null`.execute(tx);
      const strip: StripContext = {
        columnCreatedAt: new Map(born.rows.map((r) => [r.key, new Date(r.created_at).getTime()])),
        columnKeys: table.columnsByKey.keys(),
        columnKeyById: new Map([...table.columnsByKey.values()].map((c) => [c.id, c.key])),
      };
      const base = { workspaceId: ctx.workspaceId, tableId, rowId, ref: table, viewerId: ctx.actor.userId ?? '', monitor, kinds };

      const kept: ActivityItem[] = [];
      let after = cursor;
      let last: FeedRow | null = null;
      let more = false;
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const fetch = round === 0 ? limit - kept.length + 1 : ACTIVITY_MAX_LIMIT * 2;
        const rows = await selectFeed(tx, { ...base, before: after }, fetch);
        let used = 0;
        for (const row of rows) {
          if (kept.length >= limit) break;
          used += 1;
          last = row;
          const item = stripActivity(this.shape(row), access, strip, typeof row.data.guardAt === 'string' ? row.data.guardAt : row.at);
          if (item) kept.push(item);
        }
        // more = rows we did not look at, or a full batch that may have a next one (a short batch is the end)
        more = used < rows.length || rows.length === fetch;
        if (!more || kept.length >= limit || !last) break;
        after = { at: last.at, id: last.id };
      }
      const names = await this.actorNames(tx, [...new Set(kept.map((k) => k.actorId).filter((x): x is string => x !== null))]);
      const items = collapseEdits(kept.map((k) => ({ ...k, actorName: k.actorId === null ? null : (names.get(k.actorId) ?? 'Someone') })));
      return { items, nextCursor: more && last ? encodeFeedCursor({ at: last.at, id: last.id }) : null };
    });
  }

  /** Raw feed row -> the item with its kind's `data` shape (stripping is separate). */
  private shape(r: FeedRow): ActivityItem {
    const d = r.data;
    const base = { id: r.id, kind: r.kind, at: r.at, actorId: r.actorId, actorName: null as string | null };
    switch (r.kind) {
      case 'created':
        return { ...base, data: { origin: d.origin } };
      case 'edit':
        return { ...base, data: { origin: d.origin, changes: d.changes } };
      case 'inflow':
        return { ...base, data: { syncRunId: d.syncRunId ?? null, syncName: d.syncName ?? null, changes: d.changes } };
      case 'workflow_write':
        return { ...base, data: { runId: d.runId ?? null, changes: d.changes } };
      case 'assignment': {
        const c = (Array.isArray(d.changes) ? d.changes : []).find((x): x is Change => isRecord(x) && typeof x.column === 'string' && x.column.startsWith('_assignees'));
        const col = c?.column ?? '_assignees';
        const oldIds = Array.isArray(c?.old) ? (c.old as string[]) : [];
        const newIds = Array.isArray(c?.new) ? (c.new as string[]) : [];
        return {
          ...base,
          data: {
            statusColumnKey: col === '_assignees' ? null : col.slice('_assignees:'.length),
            added: newIds.filter((u) => !oldIds.includes(u)),
            removed: oldIds.filter((u) => !newIds.includes(u)),
          },
        };
      }
      default:
        return { ...base, data: d };
    }
  }

  /** Full name, else email local part, else "Someone" (also for a departed user without a profile); one query per page. */
  private async actorNames(tx: Parameters<Parameters<DbService['withTenant']>[1]>[0], ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (ids.length === 0) return out;
    const r = await sql<{ id: string; full_name: string | null; email: string | null }>`select id, full_name, email from public.profiles where id = any(${ids}::uuid[])`.execute(tx);
    for (const p of r.rows) out.set(p.id, p.full_name?.trim() || localPart(p.email) || 'Someone');
    return out;
  }
}
