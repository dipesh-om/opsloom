import { Injectable } from '@nestjs/common';
import {
  decodeCursor,
  encodeCursor,
  isUuid,
  type LedgerAccountDTO,
  type LedgerAccountListQuery,
  type LedgerAccountPage,
  type LedgerBalanceSummaryDTO,
  type LedgerBalanceSummaryQuery,
  type LedgerStatementExportQuery,
  type LedgerBalanceDTO,
  type LedgerBalanceQuery,
  type LedgerBucketDTO,
  type LedgerEntryDTO,
  type LedgerEntryListQuery,
  type LedgerEntryPage,
  type LedgerStatementPage,
  type LedgerStatementQuery,
  type SortSpec,
  type SqlPredicate,
} from '@wb/types';
import { sql } from 'kysely';
import { predicateSql } from '../../common/access/predicate';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { AccessService } from '../access/access.service';
import { loadTableMeta } from '../access/interim/table-catalog';
import { tableRefSql } from '../tables/ddl/physical';
import { hasPermission } from '../tables/permission';
import { writeAuditEntry } from '../workspace/audit.service';
import { statementCsvHeader, statementCsvLine, statementCsvOpeningLine } from './ledger-statement-csv';

const SEQ_SORT: SortSpec = { column: 'seq', dir: 'desc' };
const SEQ_ASC: SortSpec = { column: 'seq', dir: 'asc' };
const KEY_SORT: SortSpec = { column: 'key', dir: 'asc' };
const DEFAULT_LIMIT = 50;
export const LEDGER_EXPORT_BATCH = 500;
export const LEDGER_EXPORT_AUDIT_ACTION = 'ledger.statement.export';
const MAX_SUMMARY_ACCOUNTS = 100;
const LEDGER_EXPORT_TIMEOUT_MS = 30_000;
const SEQ_RE = /^[1-9][0-9]{0,18}$/;
const ISO_US = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
export const OTHER_ACCOUNTS_LABEL = 'Other accounts';

function decodeSeqCursor(before: string): { seq: string } {
  let c: { value: unknown; id: string };
  try {
    c = decodeCursor(before, SEQ_SORT);
  } catch {
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  }
  if (typeof c.value !== 'string' || !SEQ_RE.test(c.value) || !isUuid(c.id)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
  return { seq: c.value };
}

/** Statement paging cursor: `seq` of the entry plus the line id (oldest first). */
function decodeStatementCursor(after: string): { seq: string; lineId: string } {
  let c: { value: unknown; id: string };
  try {
    c = decodeCursor(after, SEQ_ASC);
  } catch {
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  }
  if (typeof c.value !== 'string' || !SEQ_RE.test(c.value) || !isUuid(c.id)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
  return { seq: c.value, lineId: c.id };
}

function decodeKeyCursor(after: string): { key: string } {
  let c: { value: unknown; id: string };
  try {
    c = decodeCursor(after, KEY_SORT);
  } catch {
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  }
  if (typeof c.value !== 'string' || [...c.value].length < 1 || [...c.value].length > 200 || !isUuid(c.id)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
  return { key: c.value };
}

/**
 * The entry as an owned reader sees it: lines on accounts outside `visible` (by key) are replaced by one line per currency,
 * `{account: null, bucket: null, label: 'Other accounts', amount: <their sum>}`. The entry's lines still sum to zero per currency, and
 * nothing about the hidden accounts or buckets is left in it. An entry that touches an account outside both `visible` and `system` also loses
 * `reason`, `source` and `idempotencyKey` (PAY-GAP-8c). Amounts are summed as bigint. The input is not changed.
 */
export function collapseHidden(entry: LedgerEntryDTO, visible: Set<string>, system: Set<string> = new Set()): LedgerEntryDTO {
  const kept: LedgerEntryDTO['lines'] = [];
  const hidden = new Map<string, bigint>();
  let touchesHidden = false;
  for (const l of entry.lines) {
    if (l.account !== null && visible.has(l.account)) kept.push(l);
    else {
      hidden.set(l.currency, (hidden.get(l.currency) ?? 0n) + BigInt(l.amountMinor));
      // a system account is collapsed like a hidden one, but it names nobody: only an account the reader cannot see counts
      if (l.account === null || !system.has(l.account)) touchesHidden = true;
    }
  }
  const other = [...hidden.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([currency, sum]) => ({ account: null, bucket: null, label: OTHER_ACCOUNTS_LABEL, amountMinor: sum.toString(), currency }));
  const lines = [...kept, ...other];
  // the free-text fields can name who is on the other side of an entry: absent (not blank) when it touches an account the reader cannot see
  if (touchesHidden) {
    const { reason: _reason, source: _source, idempotencyKey: _key, ...rest } = entry;
    return { ...rest, lines };
  }
  return { ...entry, lines };
}

/** `all`: the reader holds `ledger_read`. Otherwise the accounts it may see are the ones `sql` selects (a predicate over `ledger_accounts` aliased `a`). */
export type VisibleAccounts = { all: true } | { all: false; sql: SqlPredicate };

/** Appends the visibility condition to a where clause on `ledger_accounts a`. */
const only = (v: VisibleAccounts) => (v.all ? sql`` : sql`and ${predicateSql(v.sql)}`);

/**
 * Reads of the ledger (entries, lines, balances, buckets). `ledger_read` reads everything; `ledger_read_owned` reads the accounts whose owner
 * row the reader can read under the owner table's row scope (the same view predicate the row read applies), resolved on every call.
 */
@Injectable()
export class LedgerReadService {
  constructor(
    private readonly db: DbService,
    private readonly access: AccessService,
  ) {}

  /** 'all' for `ledger_read`, 'owned' for `ledger_read_owned` alone; 403 `missing_permission` (`ledger_read`) for neither. Holding both is 'all'. */
  private async readLevel(tx: Tx, ws: string): Promise<'all' | 'owned'> {
    if (await hasPermission(tx, ws, 'ledger_read')) return 'all';
    if (await hasPermission(tx, ws, 'ledger_read_owned')) return 'owned';
    throw new PlatformError('missing_permission', 'Missing permission ledger_read', { permission: 'ledger_read' });
  }

  /**
   * Which accounts the caller may see. For an owned reader: one branch per owner table that has an ordinary owned account, each a join from
   * `ledger_accounts` to that table's row where the reader's view scope holds (`effectiveAccessIn(...).rowPredicate.view`, the predicate the
   * row read uses, link scopes and derived lists included); a table the reader cannot view, or that is gone, contributes nothing. System
   * accounts and accounts without an owner row are never visible. Nothing is cached, so a change of row scope applies on the next read.
   */
  async visibleAccounts(tx: Tx, ctx: TenantContext): Promise<VisibleAccounts> {
    const ws = ctx.workspaceId;
    if ((await this.readLevel(tx, ws)) === 'all') return { all: true };
    const tables = (
      await sql<{ id: string }>`
        select distinct owner_table_id as id from public.ledger_accounts
         where workspace_id = ${ws}::uuid and not system and owner_table_id is not null and owner_row_id is not null`.execute(tx)
    ).rows;
    const params: unknown[] = [];
    const bind = (v: unknown): string => {
      params.push(v);
      return `$${params.length}`;
    };
    const guards: string[] = [];
    const branches: string[] = [];
    for (const { id } of tables) {
      let meta;
      try {
        meta = await loadTableMeta(tx, id, { workspaceId: ws });
      } catch (err) {
        if (err instanceof PlatformError && err.code === 'not_found') continue;
        throw err;
      }
      const access = await this.access.effectiveAccessIn(tx, ctx.actor, id);
      if (!access.actions.includes('view')) continue;
      const view = access.rowPredicate.view ?? null;
      const { rel, guard } = tableRefSql(meta, bind);
      guards.push(guard);
      let scope = 'true';
      if (view) {
        const offset = params.length;
        params.push(...view.params);
        scope = view.sql.replace(/\$(\d+)/g, (_m, n: string) => `$${offset + Number(n)}`);
      }
      branches.push(`(a.owner_table_id = ${bind(id)}::uuid and exists (select 1 from ${rel} as r where r.id = a.owner_row_id and (${scope})))`);
    }
    if (branches.length === 0) return { all: false, sql: { sql: 'false', params: [] } };
    // the schema-version guards come first at the top level, as `compileScope` places its own
    return { all: false, sql: { sql: `(${guards.join(' and ')} and not a.system and (${branches.join(' or ')}))`, params } };
  }

  /** Newest first by `seq`, keyset on `seq`; entries come with their lines. */
  async listEntries(ctx: TenantContext, q: LedgerEntryListQuery): Promise<LedgerEntryPage> {
    const limit = q.limit ?? DEFAULT_LIMIT;
    const cursor = q.before ? decodeSeqCursor(q.before) : null;
    const ws = ctx.workspaceId;
    return this.db.withTenant(ctx, async (tx) => {
      const vis = await this.visibleAccounts(tx, ctx);
      // keys resolve to ids first: an unknown (or, for an owned reader, hidden) key is an empty page, never a scan over every entry
      const accountId = q.account ? await this.accountId(tx, ws, q.account, vis) : null;
      const bucketId = q.bucket ? await this.keyId(tx, 'ledger_buckets', ws, q.bucket) : null;
      if ((q.account && !accountId) || (q.bucket && !bucketId)) return { items: [], nextCursor: null };
      const entries = (
        await sql<EntryRow>`
          select e.id, e.seq::text as seq, e.kind, e.idempotency_key as "idempotencyKey", e.reverses, e.transfer_group as "transferGroup", e.reason,
                 e.source, e.posted_by as "postedBy", e.approved_by as "approvedBy", e.historical,
                 to_char(e.effective_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "effectiveAt", to_char(e.created_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "createdAt"
            from public.ledger_entries e
           where e.workspace_id = ${ws}::uuid
             ${cursor ? sql`and e.seq < ${cursor.seq}::bigint` : sql``}
             ${q.kind ? sql`and e.kind = ${q.kind}` : sql``}
             ${
               vis.all
                 ? sql``
                 : sql`and exists (
                     select 1 from public.ledger_lines vl
                       join public.ledger_accounts a on a.workspace_id = vl.workspace_id and a.id = vl.account_id
                      where vl.workspace_id = e.workspace_id and vl.entry_id = e.id and ${predicateSql(vis.sql)})`
             }
             ${
               accountId || bucketId
                 ? sql`and exists (
                     select 1 from public.ledger_lines l
                       join public.ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id
                      where l.workspace_id = e.workspace_id and l.entry_id = e.id
                        ${accountId ? sql`and l.account_id = ${accountId}::uuid` : sql``}
                        ${bucketId ? sql`and l.bucket_id = ${bucketId}::uuid` : sql``}
                        ${vis.all ? sql`` : sql`and ${predicateSql(vis.sql)}`})`
                 : sql``
             }
           order by e.seq desc
           limit ${limit + 1}`.execute(tx)
      ).rows;
      const page = entries.slice(0, limit);
      const lines = page.length === 0 ? [] : (await this.linesOf(tx, ws, page.map((e) => e.id), vis));
      const byEntry = new Map<string, LedgerEntryDTO['lines']>();
      for (const l of lines) (byEntry.get(l.entryId) ?? byEntry.set(l.entryId, []).get(l.entryId)!).push({ account: l.account, bucket: l.bucket, amountMinor: l.amountMinor, currency: l.currency });
      const visibleKeys = new Set(lines.filter((l) => l.visible).map((l) => l.account));
      const systemKeys = new Set(lines.filter((l) => l.system).map((l) => l.account));
      const items = page.map((e) => {
        const entry = { ...e, source: e.source ?? {}, lines: byEntry.get(e.id) ?? [] };
        return vis.all ? entry : collapseHidden(entry, visibleKeys, systemKeys);
      });
      const last = page[page.length - 1];
      return { items, nextCursor: entries.length > limit && last ? encodeCursor({ value: last.seq, id: last.id, sort: SEQ_SORT }) : null };
    });
  }

  async getEntry(ctx: TenantContext, id: string): Promise<LedgerEntryDTO> {
    if (!isUuid(id)) throw new PlatformError('not_found', 'Not found');
    return this.db.withTenant(ctx, async (tx) => {
      const vis = await this.visibleAccounts(tx, ctx);
      const e = (
        await sql<EntryRow>`
          select e.id, e.seq::text as seq, e.kind, e.idempotency_key as "idempotencyKey", e.reverses, e.transfer_group as "transferGroup", e.reason,
                 e.source, e.posted_by as "postedBy", e.approved_by as "approvedBy", e.historical,
                 to_char(e.effective_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "effectiveAt", to_char(e.created_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "createdAt"
            from public.ledger_entries e where e.workspace_id = ${ctx.workspaceId}::uuid and e.id = ${id}::uuid`.execute(tx)
      ).rows[0];
      if (!e) throw new PlatformError('not_found', 'Not found');
      const lines = await this.linesOf(tx, ctx.workspaceId, [e.id], vis);
      const entry: LedgerEntryDTO = { ...e, source: e.source ?? {}, lines: lines.map((l) => ({ account: l.account, bucket: l.bucket, amountMinor: l.amountMinor, currency: l.currency })) };
      if (vis.all) return entry;
      // an entry with no line on a visible account does not exist for this reader
      if (!lines.some((l) => l.visible)) throw new PlatformError('not_found', 'Not found');
      return collapseHidden(entry, new Set(lines.filter((l) => l.visible).map((l) => l.account)), new Set(lines.filter((l) => l.system).map((l) => l.account)));
    });
  }

  /** The cached balances of one account (optionally one bucket), by account and bucket key. */
  async balances(ctx: TenantContext, q: LedgerBalanceQuery): Promise<LedgerBalanceDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      const vis = await this.visibleAccounts(tx, ctx);
      const r = await sql<LedgerBalanceDTO>`
        select a.key as account, b.key as bucket, b.currency, bal.balance_minor::text as "balanceMinor", bal.line_count::int as "lineCount", bal.last_seq::text as "lastSeq"
          from public.ledger_balances bal
          join public.ledger_accounts a on a.workspace_id = bal.workspace_id and a.id = bal.account_id
          join public.ledger_buckets b on b.workspace_id = bal.workspace_id and b.id = bal.bucket_id
         where bal.workspace_id = ${ctx.workspaceId}::uuid and a.key = ${q.account} ${only(vis)}
           ${q.bucket ? sql`and b.key = ${q.bucket}` : sql``}
         order by b.key`.execute(tx);
      return r.rows;
    });
  }

  /** Accounts by key (ascending, keyset on key); with `balances` each carries its cached balance per bucket. */
  async listAccounts(ctx: TenantContext, q: LedgerAccountListQuery): Promise<LedgerAccountPage> {
    const limit = q.limit ?? DEFAULT_LIMIT;
    const cursor = q.after ? decodeKeyCursor(q.after) : null;
    const ws = ctx.workspaceId;
    return this.db.withTenant(ctx, async (tx) => {
      const vis = await this.visibleAccounts(tx, ctx);
      const rows = (
        await sql<{ id: string; key: string; label: string; system: boolean }>`
          select a.id, a.key, a.label, a.system from public.ledger_accounts a
           where a.workspace_id = ${ws}::uuid ${cursor ? sql`and a.key > ${cursor.key}` : sql``} ${only(vis)}
           order by a.key limit ${limit + 1}`.execute(tx)
      ).rows;
      const page = rows.slice(0, limit);
      const byAccount = new Map<string, NonNullable<LedgerAccountDTO['balances']>>();
      if (q.balances === 'true' && page.length > 0) {
        const bal = await sql<{ accountId: string; bucket: string; currency: string; balanceMinor: string }>`
          select bal.account_id as "accountId", b.key as bucket, b.currency, bal.balance_minor::text as "balanceMinor"
            from public.ledger_balances bal
            join public.ledger_buckets b on b.workspace_id = bal.workspace_id and b.id = bal.bucket_id
           where bal.workspace_id = ${ws}::uuid and bal.account_id = any(${page.map((a) => a.id)}::uuid[])
           order by b.key`.execute(tx);
        for (const r of bal.rows) (byAccount.get(r.accountId) ?? byAccount.set(r.accountId, []).get(r.accountId)!).push({ bucket: r.bucket, currency: r.currency, balanceMinor: r.balanceMinor });
      }
      const items: LedgerAccountDTO[] = page.map((a) => ({ key: a.key, label: a.label, system: a.system, ...(q.balances === 'true' ? { balances: byAccount.get(a.id) ?? [] } : {}) }));
      const last = page[page.length - 1];
      return { items, nextCursor: rows.length > limit && last ? encodeCursor({ value: last.key, id: last.id, sort: KEY_SORT }) : null };
    });
  }

  /**
   * One account's lines, oldest first by entry `seq` then line id, with the per-bucket running balance. The running sum is a window over the whole period
   * (before paging), so a later page continues the earlier one. Opening = lines with `effective_at < from`; closing = opening + every period line.
   */
  async statement(ctx: TenantContext, key: string, q: LedgerStatementQuery): Promise<LedgerStatementPage> {
    const { carry: _c, ...page } = await this.statementWithId(ctx, key, q);
    return page;
  }

  private async statementWithId(ctx: TenantContext, key: string, q: LedgerStatementQuery, opts: { carry?: StatementCarry; timeoutMs?: number } = {}): Promise<LedgerStatementPage & { carry: StatementCarry }> {
    const limit = q.limit ?? DEFAULT_LIMIT;
    const cursor = q.after ? decodeStatementCursor(q.after) : null;
    const ws = ctx.workspaceId;
    return this.db.withTenant(ctx, async (tx) => {
      const vis = await this.visibleAccounts(tx, ctx);
      if (opts.timeoutMs) await sql`select set_config('statement_timeout', ${`${opts.timeoutMs}ms`}, true)`.execute(tx);
      // an export's later batches carry the account, bucket, buckets and running totals of the first: only the page query runs again
      const carried = opts.carry;
      if (carried) {
        // a later batch re-checks that the account is still visible: a row-scope change stops a long export at the next batch
        if (!vis.all && !(await this.accountVisible(tx, ws, carried.accountId, vis))) throw new PlatformError('not_found', 'Not found');
        return this.statementPage(tx, ws, carried, q, limit, cursor, key);
      }
      if (q.from && q.to) {
        // compared by the database: Date.parse would truncate sub-millisecond differences
        const bad = (await sql<{ bad: boolean }>`select ${q.from}::timestamptz >= ${q.to}::timestamptz as bad`.execute(tx)).rows[0]!.bad;
        if (bad) throw new PlatformError('validation_failed', 'from must be before to', { reason: 'statement_period_invalid' });
      }
      const acct = (await sql<{ id: string; label: string }>`select a.id, a.label from public.ledger_accounts a where a.workspace_id = ${ws}::uuid and a.key = ${key} ${only(vis)}`.execute(tx)).rows[0];
      if (!acct) throw new PlatformError('not_found', 'Not found');
      const bucketId = q.bucket ? await this.keyId(tx, 'ledger_buckets', ws, q.bucket) : null;
      if (q.bucket && !bucketId) throw new PlatformError('not_found', 'Not found');
      // imported history (`historical`) is in no balance and not in the cache, so it is in no statement: closing = the cached balance
      const scope = sql`l.workspace_id = ${ws}::uuid and l.account_id = ${acct.id}::uuid and not e.historical ${bucketId ? sql`and l.bucket_id = ${bucketId}::uuid` : sql``}`;
      const from = q.from ? sql`and e.effective_at >= ${q.from}::timestamptz` : sql``;
      const to = q.to ? sql`and e.effective_at < ${q.to}::timestamptz` : sql``;
      const openings = q.from
        ? (
            await sql<{ bucket: string; currency: string; sum: string }>`
              select b.key as bucket, b.currency, sum(l.amount_minor)::text as sum
                from public.ledger_lines l
                join public.ledger_entries e on e.workspace_id = l.workspace_id and e.id = l.entry_id
                join public.ledger_buckets b on b.workspace_id = l.workspace_id and b.id = l.bucket_id
               where ${scope} and e.effective_at < ${q.from}::timestamptz
               group by b.key, b.currency`.execute(tx)
          ).rows
        : [];
      const periods = (
        await sql<{ bucket: string; currency: string; sum: string }>`
          select b.key as bucket, b.currency, sum(l.amount_minor)::text as sum
            from public.ledger_lines l
            join public.ledger_entries e on e.workspace_id = l.workspace_id and e.id = l.entry_id
            join public.ledger_buckets b on b.workspace_id = l.workspace_id and b.id = l.bucket_id
           where ${scope} ${from} ${to}
           group by b.key, b.currency`.execute(tx)
      ).rows;
      const opening = new Map(openings.map((o) => [o.bucket, o]));
      const period = new Map(periods.map((p) => [p.bucket, p]));
      const buckets = [...new Set([...opening.keys(), ...period.keys()])].sort().map((bucket) => {
        const o = opening.get(bucket);
        const p = period.get(bucket);
        const openingMinor = BigInt(o?.sum ?? '0');
        return { bucket, currency: (o ?? p)!.currency, openingMinor: openingMinor.toString(), closingMinor: (openingMinor + BigInt(p?.sum ?? '0')).toString() };
      });
      const running = new Map<string, bigint>(openings.map((o) => [o.bucket, BigInt(o.sum)]));
      if (cursor) {
        const prior = await sql<{ bucket: string; sum: string }>`
          select b.key as bucket, sum(l.amount_minor)::text as sum
            from public.ledger_lines l
            join public.ledger_entries e on e.workspace_id = l.workspace_id and e.id = l.entry_id
            join public.ledger_buckets b on b.workspace_id = l.workspace_id and b.id = l.bucket_id
           where ${scope} ${from} ${to} and (e.seq, l.id) <= (${cursor.seq}::bigint, ${cursor.lineId}::uuid)
           group by b.key`.execute(tx);
        for (const r of prior.rows) running.set(r.bucket, (running.get(r.bucket) ?? 0n) + BigInt(r.sum));
      }
      return this.statementPage(tx, ws, { accountId: acct.id, label: acct.label, bucketId, buckets, running }, q, limit, cursor, key);
    });
  }

  /** The page query and running totals of a statement; the returned carry's `running` is advanced past the page so the next batch continues it; the input carry is not changed. */
  private async statementPage(tx: Tx, ws: string, carry: StatementCarry, q: LedgerStatementQuery, limit: number, cursor: { seq: string; lineId: string } | null, key: string): Promise<LedgerStatementPage & { carry: StatementCarry }> {
    const scope = sql`l.workspace_id = ${ws}::uuid and l.account_id = ${carry.accountId}::uuid and not e.historical ${carry.bucketId ? sql`and l.bucket_id = ${carry.bucketId}::uuid` : sql``}`;
    const from = q.from ? sql`and e.effective_at >= ${q.from}::timestamptz` : sql``;
    const to = q.to ? sql`and e.effective_at < ${q.to}::timestamptz` : sql``;
    // only the page's rows are read; the running total starts from the opening plus the period lines up to the cursor
    const rows = (
      await sql<StatementRow>`
        select e.id as "entryId", e.seq::text as seq, e.kind, l.id as "lineId", b.key as bucket, l.currency, l.amount_minor::text as "amountMinor", l.tag,
               to_char(e.effective_at at time zone 'UTC', ${sql.raw(ISO_US)}) as "effectiveAt"
          from public.ledger_lines l
          join public.ledger_entries e on e.workspace_id = l.workspace_id and e.id = l.entry_id
          join public.ledger_buckets b on b.workspace_id = l.workspace_id and b.id = l.bucket_id
         where ${scope} ${from} ${to}
           ${cursor ? sql`and (e.seq, l.id) > (${cursor.seq}::bigint, ${cursor.lineId}::uuid)` : sql``}
         order by e.seq, l.id limit ${limit + 1}`.execute(tx)
    ).rows;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    // a copy: the transaction callback may be re-run after a connection failure, so the input carry is never advanced in place
    const running = new Map(carry.running);
    const items = page.map(({ lineId: _l, ...rest }) => {
      const next = (running.get(rest.bucket) ?? 0n) + BigInt(rest.amountMinor);
      running.set(rest.bucket, next);
      return { ...rest, runningMinor: next.toString() };
    });
    return { carry: { ...carry, running }, account: key, label: carry.label, buckets: carry.buckets, items, nextCursor: rows.length > limit && last ? encodeCursor({ value: last.seq, id: last.lineId, sort: SEQ_ASC }) : null };
  }

  /**
   * Summed cached balances per bucket over a set of accounts: every non-system account by default, `includeSystem` adds the `@` accounts, an
   * explicit `accounts` list (or a key `prefix`) replaces the default. Summed as numeric, so a total never overflows bigint.
   */
  async balanceSummary(ctx: TenantContext, q: LedgerBalanceSummaryQuery): Promise<LedgerBalanceSummaryDTO[]> {
    if (q.accounts !== undefined && q.prefix !== undefined) throw new PlatformError('validation_failed', 'Use accounts or prefix, not both', { reason: 'summary_filter_conflict' });
    const keys = q.accounts === undefined ? null : [...new Set(q.accounts.split(',').map((k) => k.trim()))];
    if (keys && (keys.length > MAX_SUMMARY_ACCOUNTS || keys.some((k) => k.length < 1 || k.length > 200))) throw new PlatformError('validation_failed', `accounts is 1 to ${MAX_SUMMARY_ACCOUNTS} keys`, { reason: 'summary_accounts_invalid' });
    const ws = ctx.workspaceId;
    return this.db.withTenant(ctx, async (tx) => {
      const vis = await this.visibleAccounts(tx, ctx);
      if (keys) {
        const found = await sql<{ key: string }>`select a.key from public.ledger_accounts a where a.workspace_id = ${ws}::uuid and a.key = any(${keys}::text[]) ${only(vis)}`.execute(tx);
        if (found.rows.length !== keys.length) throw new PlatformError('not_found', 'Not found');
      }
      const bucketId = q.bucket ? await this.keyId(tx, 'ledger_buckets', ws, q.bucket) : null;
      if (q.bucket && !bucketId) throw new PlatformError('not_found', 'Not found');
      const select = keys
        ? sql`and a.key = any(${keys}::text[])`
        : sql`${q.prefix !== undefined ? sql`and starts_with(a.key, ${q.prefix})` : sql``} ${q.includeSystem === 'true' ? sql`` : sql`and not a.system`}`;
      const r = await sql<Omit<LedgerBalanceSummaryDTO, 'scope'>>`
        select b.key as bucket, b.currency, sum(bal.balance_minor)::text as "totalMinor", count(distinct bal.account_id)::int as "accountCount"
          from public.ledger_balances bal
          join public.ledger_accounts a on a.workspace_id = bal.workspace_id and a.id = bal.account_id
          join public.ledger_buckets b on b.workspace_id = bal.workspace_id and b.id = bal.bucket_id
         where bal.workspace_id = ${ws}::uuid ${select} ${only(vis)} ${bucketId ? sql`and bal.bucket_id = ${bucketId}::uuid` : sql``}
         group by b.key, b.currency order by b.key`.execute(tx);
      const scope = vis.all ? 'all' : 'owned';
      return r.rows.map((row) => ({ ...row, scope }));
    });
  }

  /**
   * The statement as CSV text chunks: the header with the first batch, then one chunk per batch. Each batch is a `statement` call (same SQL, own
   * transaction), so it re-checks `ledger_read`: a revoked grant stops a long export at the next batch. The audit row is written after the last
   * batch, and for an export that stops early (rows handed out, `complete: false`); counts only, never an amount, key or label.
   */
  async *statementCsvChunks(ctx: TenantContext, key: string, q: LedgerStatementExportQuery, batch = LEDGER_EXPORT_BATCH): AsyncGenerator<string, void, void> {
    let after: string | undefined;
    let sent = 0;
    let carry: StatementCarry | undefined;
    let audited = false;
    const audit = (rows: number, complete: boolean) =>
      this.db.withTenant(ctx, (tx) =>
        writeAuditEntry(tx as never, ctx, {
          action: LEDGER_EXPORT_AUDIT_ACTION,
          targetType: 'ledger_account',
          targetId: carry?.accountId ?? null,
          data: { filters: Object.keys(q).length, rows, ...(complete ? {} : { complete: false }) },
        }),
      );
    try {
      for (let first = true; ; first = false) {
        const page = await this.statementWithId(ctx, key, { ...q, limit: batch, ...(after ? { after } : {}) }, { ...(carry ? { carry } : {}), timeoutMs: LEDGER_EXPORT_TIMEOUT_MS });
        carry = page.carry;
        const opening = first && q.from ? page.buckets.map((b) => statementCsvOpeningLine(b, q.from!)).join('') : '';
        const text = (first ? statementCsvHeader() + opening : '') + page.items.map(statementCsvLine).join('');
        sent += page.items.length; // before the yield: a consumer that stops here has this batch
        yield text;
        if (!page.nextCursor) break;
        after = page.nextCursor;
      }
      audited = true;
      await audit(sent, true);
    } finally {
      if (!audited && sent > 0) await audit(sent, false).catch(() => undefined); // the original error wins over a failing partial audit
    }
  }

  async listBuckets(ctx: TenantContext): Promise<LedgerBucketDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.readLevel(tx, ctx.workspaceId); // bucket definitions carry no account data: either read permission
      const r = await sql<LedgerBucketDTO>`
        select id, key, label, currency, allow_negative as "allowNegative", archived_at is not null as archived
          from public.ledger_buckets where workspace_id = ${ctx.workspaceId}::uuid order by key`.execute(tx);
      return r.rows;
    });
  }

  /** The id of the visible account `key`, or null when it is unknown or (owned reader) hidden: the two are not told apart. */
  private async accountId(tx: Tx, ws: string, key: string, vis: VisibleAccounts): Promise<string | null> {
    const r = await sql<{ id: string }>`select a.id from public.ledger_accounts a where a.workspace_id = ${ws}::uuid and a.key = ${key} ${only(vis)}`.execute(tx);
    return r.rows[0]?.id ?? null;
  }

  private async accountVisible(tx: Tx, ws: string, id: string, vis: VisibleAccounts): Promise<boolean> {
    const r = await sql<{ id: string }>`select a.id from public.ledger_accounts a where a.workspace_id = ${ws}::uuid and a.id = ${id}::uuid ${only(vis)}`.execute(tx);
    return r.rows.length === 1;
  }

  private async keyId(tx: Parameters<Parameters<DbService['withTenant']>[1]>[0], table: 'ledger_accounts' | 'ledger_buckets', ws: string, key: string): Promise<string | null> {
    const r = await sql<{ id: string }>`select id from ${sql.table(`public.${table}`)} where workspace_id = ${ws}::uuid and key = ${key}`.execute(tx);
    return r.rows[0]?.id ?? null;
  }

  /** The lines of the entries with, for each, whether its account is visible to the caller (always true for `ledger_read`). */
  private async linesOf(tx: Tx, ws: string, entryIds: string[], vis: VisibleAccounts) {
    return (
      await sql<{ entryId: string; account: string; bucket: string; amountMinor: string; currency: string; visible: boolean; system: boolean }>`
        select l.entry_id as "entryId", a.key as account, b.key as bucket, l.amount_minor::text as "amountMinor", l.currency,
               ${vis.all ? sql`true` : predicateSql(vis.sql)} as visible, a.system
          from public.ledger_lines l
          join public.ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id
          join public.ledger_buckets b on b.workspace_id = l.workspace_id and b.id = l.bucket_id
         where l.workspace_id = ${ws}::uuid and l.entry_id = any(${entryIds}::uuid[])
         order by l.id`.execute(tx)
    ).rows;
  }
}

type EntryRow = Omit<LedgerEntryDTO, 'lines' | 'source'> & { source: Record<string, unknown> | null };

type StatementRow = Omit<LedgerStatementPage['items'][number], 'runningMinor'> & { lineId: string };

type Tx = Parameters<Parameters<DbService['withTenant']>[1]>[0];
/** What an export's later batches reuse from the first: the account, bucket filter, bucket totals and the running balance per bucket. */
interface StatementCarry {
  accountId: string;
  label: string;
  bucketId: string | null;
  buckets: LedgerStatementPage['buckets'];
  running: Map<string, bigint>;
}
