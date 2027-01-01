import { sql, type Expression, type SqlBool, type Transaction } from 'kysely';
import { isPgError } from '../../../db/pg-errors';

// The `total` strategy (spec §2.6, Global Constraints): exact when the planner estimate is at most `exactCountMax`
// AND the bounded count confirms it, else the estimate flagged `totalIsEstimate`. The estimate for an unfiltered table is pg_class.reltuples (-1 = never
// analyzed: count exactly); for a filtered one it is EXPLAIN (FORMAT JSON)'s "Plan Rows" of the filtered scan. The exact
// count runs in a savepoint under its own statement_timeout; on 57014 the savepoint is rolled back and the estimate is
// returned (the page itself never fails because the count was slow). The count is bounded to `exactCountMax + 1` rows
// (`count(*) over (select 1 … limit cap+1)`): planner estimates can be far too low (stacked filters, RLS-scoped plans), and
// an unbounded count would scan them all. Reaching the bound means "more than exactCountMax", reported as an estimate of
// at least exactCountMax + 1, so an exact-looking under-estimate is never shown.

export interface TotalSource {
  /** Qualified, quoted physical table (`"data_x"."t_y"`), also passed to to_regclass for reltuples. */
  rel: string;
  /** The row filter of the page (archived, filters, search, scope), over alias `r`. */
  where: Expression<SqlBool>;
  /** False only when nothing narrows the table (no filters, no search, no row predicate). */
  hasFilters: boolean;
}

export interface TotalOpts {
  exactCountMax: number;
  countTimeoutMs: number;
  /** Test only: sleeps before the count so a tiny countTimeoutMs fires. */
  slowCount?: boolean;
}

export interface TotalResult {
  total: number;
  totalIsEstimate: boolean;
}

/** The bounded exact count: at most `cap + 1` rows of the page's own `where`; `cap + 1` back means "more than cap". */
export function countStatement(rel: string, where: Expression<SqlBool>, cap: number) {
  return sql<{ n: string }>`select count(*)::text as n from (select 1 from ${sql.raw(rel)} as r where ${where} limit ${cap + 1}) c`;
}

async function estimateOf(tx: Transaction<any>, src: TotalSource): Promise<number | null> {
  if (!src.hasFilters) {
    const r = await sql<{ n: string }>`select reltuples::bigint::text as n from pg_class where oid = to_regclass(${src.rel})`.execute(tx);
    const n = Number(r.rows[0]?.n ?? -1);
    return n >= 0 ? n : null;
  }
  const r = await sql<{ 'QUERY PLAN': unknown }>`explain (format json) select 1 from ${sql.raw(src.rel)} as r where ${src.where}`.execute(tx);
  const plan = r.rows[0]?.['QUERY PLAN'];
  const parsed = (typeof plan === 'string' ? JSON.parse(plan) : plan) as { Plan?: { 'Plan Rows'?: number } }[] | undefined;
  const rows = parsed?.[0]?.Plan?.['Plan Rows'];
  return typeof rows === 'number' ? Math.max(0, Math.round(rows)) : null;
}

export async function computeTotal(tx: Transaction<any>, src: TotalSource, opts: TotalOpts): Promise<TotalResult> {
  const estimate = await estimateOf(tx, src);
  if (estimate !== null && estimate > opts.exactCountMax) return { total: estimate, totalIsEstimate: true };
  await sql`savepoint wb_count`.execute(tx);
  try {
    await sql`select set_config('statement_timeout', ${`${opts.countTimeoutMs}ms`}, true)`.execute(tx);
    if (opts.slowCount) await sql`select pg_sleep(0.05)`.execute(tx);
    const r = await countStatement(src.rel, src.where, opts.exactCountMax).execute(tx);
    await sql`release savepoint wb_count`.execute(tx);
    const n = Number(r.rows[0]!.n);
    if (n <= opts.exactCountMax) return { total: n, totalIsEstimate: false };
    return { total: Math.max(estimate ?? 0, opts.exactCountMax + 1), totalIsEstimate: true };
  } catch (e) {
    if (!isPgError(e) || e.code !== '57014') throw e;
    await sql`rollback to savepoint wb_count`.execute(tx);
    await sql`release savepoint wb_count`.execute(tx);
    // without a usable estimate the best we can say is "at least the cap"
    return { total: estimate ?? opts.exactCountMax, totalIsEstimate: true };
  }
}
