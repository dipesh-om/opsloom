import { type GlobalSearchParams, isUuid, type ResolvedAccess, type SearchHitDTO, type TableMeta } from '@wb/types';
import { sql, type SqlBool } from 'kysely';
import type { RowAccessPort } from '../../../common/access/row-access.port';
import { notFound, PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import type { DbService } from '../../../db/db.service';
import { isPgError } from '../../../db/pg-errors';
import { tableRef } from '../../tables/ddl/physical';
import type { TableCatalog } from '../../tables/table-catalog';
import { scopeWhere, visibleColumns } from './access-scope';
import { MIN_SEARCH_CHARS, parseSearch } from './params';
import { behaviourOf } from './column-behaviour';
import { displayId } from '../row-mapper';
import { keepReplicaEligible, readTx, type ReadOpts } from './read-route';
import { searchWhere } from './search';
import { predicateOf } from './predicate-columns';
import { withPredicateColumns } from '../row-lock-hidden';

// Track B Task 12: workspace-wide search (`GET /v1/workspaces/:ws/search`, spec §2.6).
//
// Tables searched: the workspace's non-archived tables in (module position, table position, id) order, where the actor
// holds `view` (one `effectiveAccess` per table, resolved sequentially and never inside another transaction). Each
// table is searched in its own short transaction with `searchWhere` (the reader's column access), the view row scope,
// archived rows excluded and a per-table statement timeout; a table that times out (57014) or whose physical table is
// missing (42P01) is skipped, and so is a table whose meta cannot be loaded inside the (possibly replica) read transaction (`not_found`, e.g. replica lag). One connection is in use at a time.
//
// ORDER (deterministic): hits are grouped by table in the order above, and within a table by `row_no` desc (newest
// first). Without `table`, each table contributes at most PER_TABLE_HITS hits and the search stops once `limit` hits
// are collected, so with many matching tables the later ones may not appear; with `table`, up to `limit` hits.
//
// `table` naming a table the actor cannot view (or an archived, unknown or foreign one) is 404 `not_found`, so the
// answer does not reveal whether it exists (the same "existence is not disclosed" rule as cross-tenant ids).
// A visible table's `snippet` is the first VISIBLE searchable column (table order) whose text contains the term.
//
// BUDGET (review, DoS bound): the whole request has SEARCH_BUDGET_MS. Each table's statement_timeout is
// min(statementTimeoutMs, time left), and no further table is started once the budget is spent, so a workspace with
// hundreds of tables answers within ~budget + one access resolution instead of N x 1500 ms. What was found so far is
// returned (later tables are absent, as with the `limit` stop rule); there is no "partial" flag in SearchHitDTO[].

export const PER_TABLE_HITS = 5;
export const SNIPPET_MAX = 120;
const SEARCH_LIMIT_DEFAULT = 20;
const SEARCH_LIMIT_MAX = 50;
export const SEARCH_BUDGET_MS = 5000;

export interface GlobalSearchOpts extends ReadOpts {
  tableId?: string;
  limit: number;
}

/** `q` (trimmed, 3..200 chars, else `invalid_filter`), `table` and `limit` (default 20, 1..50, else `validation_failed`). */
export function parseGlobalSearchParams(p: GlobalSearchParams): { q: string; opts: GlobalSearchOpts } {
  const q = checkQuery(p.q);
  let limit = SEARCH_LIMIT_DEFAULT;
  if (p.limit !== undefined) {
    limit = /^\d{1,6}$/.test(p.limit) ? Number(p.limit) : 0;
    if (limit < 1 || limit > SEARCH_LIMIT_MAX)
      throw new PlatformError('validation_failed', `limit must be 1..${SEARCH_LIMIT_MAX}`, { issues: [{ path: ['limit'], message: `1..${SEARCH_LIMIT_MAX}` }] });
  }
  return { q, opts: { limit, ...(p.table !== undefined ? { tableId: p.table } : {}) } };
}

function checkQuery(raw: string): string {
  const q = parseSearch(raw, MIN_SEARCH_CHARS);
  if (q === undefined) throw new PlatformError('invalid_filter', `Search must be at least ${MIN_SEARCH_CHARS} characters`);
  return q;
}

/** Up to SNIPPET_MAX characters of `text` around the first case-insensitive occurrence of `term`, or null when absent. */
export function snippetOf(text: string, term: string): string | null {
  const at = text.toLowerCase().indexOf(term.toLowerCase());
  if (at < 0) return null;
  const chars = Array.from(text);
  if (chars.length <= SNIPPET_MAX) return text;
  const start = Array.from(text.slice(0, at)).length;
  const from = Math.max(0, Math.min(start - Math.floor((SNIPPET_MAX - Array.from(term).length) / 2), chars.length - SNIPPET_MAX));
  return chars.slice(from, from + SNIPPET_MAX).join('');
}

interface Deps {
  db: DbService;
  access: RowAccessPort;
  catalog: TableCatalog;
  statementTimeoutMs: number;
  slow?: boolean;
  /** Total time for the request (default SEARCH_BUDGET_MS); tests shrink it. */
  budgetMs?: number;
}

interface TableRef {
  id: string;
}

export async function globalSearch(deps: Deps, ctx: TenantContext, qRaw: string, opts: GlobalSearchOpts): Promise<SearchHitDTO[]> {
  const q = checkQuery(qRaw);
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > SEARCH_LIMIT_MAX)
    throw new PlatformError('validation_failed', `limit must be 1..${SEARCH_LIMIT_MAX}`, { issues: [{ path: ['limit'], message: `1..${SEARCH_LIMIT_MAX}` }] });
  // the table list and each table's access are primary steps; only the per-table search transactions may use a replica
  const tables = await keepReplicaEligible(opts.read, () => deps.db.withTenant(ctx, async (tx) => {
    const r = await sql<TableRef>`
      select t.id from public.data_tables t join public.modules m on m.workspace_id = t.workspace_id and m.id = t.module_id
      where t.workspace_id = ${ctx.workspaceId}::uuid and t.archived_at is null
        ${opts.tableId !== undefined ? sql`and t.id = ${isUuid(opts.tableId) ? opts.tableId : '00000000-0000-0000-0000-000000000000'}::uuid` : sql``}
      order by m.position, m.id, t.position, t.id`.execute(tx);
    return r.rows;
  }));
  if (opts.tableId !== undefined && tables.length === 0) throw notFound();

  const deadline = Date.now() + (deps.budgetMs ?? SEARCH_BUDGET_MS);
  const hits: SearchHitDTO[] = [];
  for (const { id } of tables) {
    if (hits.length >= opts.limit || (opts.tableId === undefined && Date.now() >= deadline)) break; // `table`: the 404 check still runs
    const access = await keepReplicaEligible(opts.read, () => deps.access.effectiveAccess(ctx, id));
    if (!access.actions.includes('view')) {
      if (opts.tableId !== undefined) throw notFound();
      continue;
    }
    const cap = opts.tableId !== undefined ? opts.limit : Math.min(PER_TABLE_HITS, opts.limit - hits.length);
    const timeoutMs = Math.min(deps.statementTimeoutMs, deadline - Date.now());
    if (timeoutMs < 1) break;
    hits.push(...(await searchTable(deps, ctx, id, access, q, cap, timeoutMs, opts.read)));
  }
  return hits;
}

async function searchTable(deps: Deps, ctx: TenantContext, tableId: string, access: ResolvedAccess, q: string, cap: number, timeoutMs: number, read?: ReadOpts['read']): Promise<SearchHitDTO[]> {
  try {
    // (Task 15a) the heavy part; a replica connection error re-runs this read-only callback once on the primary
    // withMeta: a stale schema version (a column added/dropped since the meta was read) re-reads the meta and retries once
    return await deps.catalog.withMeta((fn) => readTx(deps.db, ctx, read, fn), [tableId], async (tx, metas) => {
      const meta = metas.get(tableId)!;
      await sql`select set_config('statement_timeout', ${`${Math.max(1, Math.floor(timeoutMs))}ms`}, true)`.execute(tx);
      if (deps.slow) await sql`select pg_sleep(0.05)`.execute(tx);
      // SLH-E1: a column some state hides is not matched, and no snippet shows it, on any row
      const wide = await withPredicateColumns(tx, meta, access, ctx.actor);
      const shown = visibleColumns(meta, { columns: predicateOf(wide) }).filter((c) => behaviourOf(c).storage.searchable);
      const titleCol = meta.table.titleColumnId ? visibleColumns(meta, { columns: predicateOf(wide) }).find((c) => c.id === meta.table.titleColumnId) : undefined;
      const scope = scopeWhere(access, 'view');
      const textOf = (c: (typeof shown)[number]) => {
        const ref = sql.ref(`r.${c.physicalName}`);
        return behaviourOf(c).storage.shape === 'array' ? sql`array_to_string(${ref}, ' ')` : sql`${ref}::text`;
      };
      const selects = [
        sql`r.id`,
        sql`r.row_no`,
        titleCol ? sql`${sql.ref(`r.${titleCol.physicalName}`)}::text as __title` : sql`null::text as __title`,
        ...shown.map((c, i) => sql`${textOf(c)} as ${sql.id(`__s${i}`)}`),
      ];
      const { rel, guard } = tableRef(meta);
      const r = await sql<Record<string, unknown>>`
        select ${sql.join(selects)} from ${rel} as r
        where r.archived_at is null and ${searchWhere(meta, q, predicateOf(wide))}${scope ? sql<SqlBool>` and ${scope}` : sql``} and ${guard}
        order by r.row_no desc limit ${cap}`.execute(tx);
      return r.rows.map((rec) => toHit(meta, rec, q, shown.map((_, i) => rec[`__s${i}`])));
    }, { workspaceId: ctx.workspaceId });
  } catch (e) {
    if (isPgError(e) && (e.code === '57014' || e.code === '42P01')) return []; // timed out / no physical table: skipped
    // The table list came from the primary; a replica that has not replayed a just-created table yet (or a table
    // deleted since the listing) cannot load its meta. Skipped like a missing physical table, not a 404 for the search.
    if (e instanceof PlatformError && e.code === 'not_found') return [];
    throw e;
  }
}

function toHit(meta: TableMeta, rec: Record<string, unknown>, q: string, texts: unknown[]): SearchHitDTO {
  const did = displayId(meta.table.recordPrefix, Number(rec.row_no));
  const values = texts.map((t) => (typeof t === 'string' ? t : ''));
  let snippet: string | null = null;
  for (const v of values) {
    snippet = snippetOf(v, q);
    if (snippet !== null) break;
  }
  // The match can span cells (only `search_text` sees that): fall back to the first non-empty visible value.
  snippet ??= Array.from(values.find((v) => v !== '') ?? '').slice(0, SNIPPET_MAX).join('');
  const title = typeof rec.__title === 'string' && rec.__title !== '' ? rec.__title : did;
  return { tableId: meta.table.id, tableName: meta.table.name, row: { id: String(rec.id), title }, displayId: did, snippet };
}
