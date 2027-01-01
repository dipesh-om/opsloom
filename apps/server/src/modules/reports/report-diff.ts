import { Injectable } from '@nestjs/common';
import { REPORT_LIMITS, type ReportDiffParams, type ReportDiffResult, type ReportDiffRow } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { WorkspaceSchemas } from '../tables/workspace-schemas';
import { ReportAccessService } from './report-access';
import { buildIdOf, type PlanColumn, readPlan } from './report-reader';
import { rollupExpr } from './report-rollup';
import { reportObjects } from './report-sql';

// Diff report (CE-L4): two BUILT reports of one workspace compared by key dimensions, e.g. an old report against the one
// that replaces it during a parallel run. Each side is rolled up to the keys first (so a key is one row per side), then
// full-joined with null-safe key equality; deltas are exact numerics (b − a). Both reports are authorized for `view`
// exactly as a read is (hidden columns and row scope refuse), and both builds are re-checked after the read.

const MAX_KEYS = 3;
const MAX_MEASURES = 20;
const q = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const PAGE_DEFAULT = 100;
const PAGE_MAX = 500;

const list = (raw: string): string[] => raw.split(',').map((k) => k.trim());
const bad = (message: string, extra: Record<string, unknown> = {}): never => {
  throw new PlatformError('invalid_filter', message, { reason: 'bad_diff', ...extra });
};

/** Both columns must be the same dimension (key, type, bucket) in both reports. */
const sameDimension = (a: PlanColumn | undefined, b: PlanColumn | undefined): boolean =>
  !!a && !!b && a.dto.kind === 'dimension' && b.dto.kind === 'dimension' && a.dto.type === b.dto.type && a.dto.bucket === b.dto.bucket;

@Injectable()
export class ReportDiff {
  constructor(
    private readonly db: DbService,
    private readonly access: ReportAccessService,
  ) {}

  /** `GET /v1/reports/:id/diff?against=…&keys=…`. */
  async diff(ctx: TenantContext, id: string, p: ReportDiffParams): Promise<ReportDiffResult> {
    if (id === p.against) bad('Choose two different reports');
    const keys = list(p.keys);
    if (keys.length > MAX_KEYS || keys.some((k) => k === '') || new Set(keys).size !== keys.length) bad(`keys takes 1–${MAX_KEYS} distinct dimension keys`);
    const limit = p.limit === undefined ? PAGE_DEFAULT : /^[0-9]{1,9}$/.test(p.limit) ? Number(p.limit) : NaN;
    if (!(limit >= 1 && limit <= PAGE_MAX)) throw new PlatformError('validation_failed', `limit must be 1–${PAGE_MAX}`, { issues: [{ path: ['limit'], message: `1–${PAGE_MAX}` }] });
    const show = p.show ?? 'diff';
    const bound = `${keys.join(',')}|${show}|${p.against}|${p.measures ?? ''}`;
    return this.db.withTenant(ctx, async (tx) => {
      const A = await this.access.authorize(tx, ctx, id, 'view');
      const B = await this.access.authorize(tx, ctx, p.against, 'view');
      // a diff could difference a blanked group away; until the diff applies the stored pattern to both sides (k_min design note §6) it is closed to k readers
      if (A.scope !== null || B.scope !== null) throw new PlatformError('report_scope_unsupported', 'A comparison is not available to a reader with a row scope.', { reason: 'diff' }); // SP-CB-11 R11
      if (A.blank !== null || B.blank !== null) throw new PlatformError('k_min_fixed_view', 'A comparison is not available for a report shown with small groups blanked.', { reason: 'diff' });
      // the cursor is pinned to the two builds it was issued from: a rebuild or refresh between pages would shift or mix the rows
      const build = `${buildIdOf(A.row)}|${buildIdOf(B.row)}`;
      const offset = this.#offset(p.after, bound, build);
      const planA = readPlan(A.def, A.metas);
      const planB = readPlan(B.def, B.metas);
      for (const k of keys) if (!sameDimension(planA.byKey.get(k), planB.byKey.get(k))) bad(`${k} is not the same dimension in both reports`, { column: k });
      const comparable = (def: typeof A.def, plan: typeof planA, k: string): boolean => {
        const m = def.measures.find((x) => x.key === k);
        return !!m && plan.byKey.get(k)?.family === 'numeric' && rollupExpr(def, m) !== null;
      };
      const measureKeys = p.measures === undefined ? planA.columns.filter((c) => c.dto.kind === 'measure' && comparable(A.def, planA, c.dto.key) && comparable(B.def, planB, c.dto.key)).map((c) => c.dto.key) : list(p.measures);
      if (measureKeys.length === 0 || measureKeys.length > MAX_MEASURES || new Set(measureKeys).size !== measureKeys.length) bad(`measures takes 1–${MAX_MEASURES} distinct shared measure keys`);
      const defOf = (def: typeof A.def, k: string) => def.measures.find((m) => m.key === k);
      for (const k of measureKeys) {
        const ma = defOf(A.def, k);
        const mb = defOf(B.def, k);
        const ca = planA.byKey.get(k);
        if (!ma || !mb || ca?.family !== 'numeric' || planB.byKey.get(k)?.family !== 'numeric') bad(`${k} is not a numeric measure in both reports`, { column: k });
        if (rollupExpr(A.def, ma!) === null || rollupExpr(B.def, mb!) === null) bad(`${k} cannot be compared across keys (distinct is not additive)`, { column: k });
      }

      const schema = await WorkspaceSchemas.of(tx, ctx.workspaceId);
      const side = (alias: string, a: typeof A): string => {
        const o = reportObjects(schema, a.row.key);
        // a plain-equality join (a full join cannot use `is not distinct from`): the text of the key, and whether it is NULL
        const dims = keys.map((k, i) => `r.${q(k)}::text as ${q(`k${i}`)}, coalesce(r.${q(k)}::text, '') as ${q(`kc${i}`)}, (r.${q(k)} is null) as ${q(`kn${i}`)}`).join(', ');
        const ms = measureKeys.map((k, i) => `${rollupExpr(a.def, defOf(a.def, k)!)}::numeric as ${q(`m${i}`)}`).join(', ');
        return `${alias} as (select ${dims}, ${ms}, 1 as ${q('p')} from ${o.view} r group by ${keys.map((k) => `r.${q(k)}`).join(', ')} limit ${REPORT_LIMITS.rollupMaxGroups + 1})`;
      };
      const keyCols = keys.map((_k, i) => `coalesce(a.${q(`k${i}`)}, b.${q(`k${i}`)}) as ${q(`k${i}`)}`);
      const on = keys.map((_k, i) => `a.${q(`kc${i}`)} = b.${q(`kc${i}`)} and a.${q(`kn${i}`)} = b.${q(`kn${i}`)}`).join(' and ');
      const differs = measureKeys.map((_k, i) => `a.${q(`m${i}`)} is distinct from b.${q(`m${i}`)}`).join(' or ');
      const mCols = measureKeys.flatMap((_k, i) => [`a.${q(`m${i}`)} as ${q(`a${i}`)}`, `b.${q(`m${i}`)} as ${q(`b${i}`)}`, `b.${q(`m${i}`)} - a.${q(`m${i}`)} as ${q(`d${i}`)}`]);
      const status = `case when b.p is null then 'only_a' when a.p is null then 'only_b' when ${differs} then 'changed' else 'same' end`;
      const wanted = { diff: `status <> 'same'`, only_a: `status = 'only_a'`, only_b: `status = 'only_b'`, changed: `status = 'changed'`, all: 'true' }[show];
      const order = keys.map((_k, i) => `${q(`k${i}`)} nulls last`).join(', ');
      const text = `with ${side('a', A)}, ${side('b', B)},
        j as (select ${[...keyCols, ...mCols].join(', ')}, ${status} as status, a.p as pa, b.p as pb from a full join b on ${on}),
        c as (select count(*) filter (where status = 'only_a') as only_a, count(*) filter (where status = 'only_b') as only_b,
                     count(*) filter (where status = 'changed') as changed, count(*) filter (where status = 'same') as same,
                     count(*) filter (where pa is not null) as na, count(*) filter (where pb is not null) as nb from j)
        select j.*, c.* from c left join j on ${wanted} order by ${order} offset ${offset} limit ${limit + 1}`;
      await sql`select set_config('statement_timeout', ${`${REPORT_LIMITS.readTimeoutMs * 4}ms`}, true)`.execute(tx);
      const res = await sql.raw<Record<string, unknown>>(text).execute(tx);
      const head = res.rows[0];
      const counts = { onlyA: Number(head?.only_a ?? 0), onlyB: Number(head?.only_b ?? 0), changed: Number(head?.changed ?? 0), same: Number(head?.same ?? 0) };
      if (Number(head?.na ?? 0) > REPORT_LIMITS.rollupMaxGroups || Number(head?.nb ?? 0) > REPORT_LIMITS.rollupMaxGroups) {
        throw new PlatformError('invalid_filter', `A side has more than ${REPORT_LIMITS.rollupMaxGroups} keys; compare by fewer or coarser keys.`, { reason: 'rollup_too_many_groups' });
      }
      // both builds must still be the authorized ones (a rebuild swaps live_hash and last_refresh_at in one commit)
      for (const a of [A, B]) {
        const r = (await sql<{ live_hash: string | null; last_refresh_at: Date | null }>`select live_hash, last_refresh_at from public.reports where workspace_id = ${ctx.workspaceId}::uuid and id = ${a.row.id}::uuid`.execute(tx)).rows[0];
        const t = (d: Date | string | null | undefined): number | null => (d == null ? null : new Date(d).getTime());
        if (!r || r.live_hash !== a.row.live_hash || t(r.last_refresh_at) !== t(a.row.last_refresh_at)) throw new PlatformError('report_not_ready', 'A report was rebuilt while it was being read; try again.', { status: a.row.status });
      }
      const real = res.rows.filter((r) => r.status != null);
      const more = real.length > limit;
      const rows: ReportDiffRow[] = real.slice(0, limit).map((r) => ({
        status: r.status as ReportDiffRow['status'],
        keys: Object.fromEntries(keys.map((k, i) => [k, (r[`k${i}`] ?? null) as string | null])),
        measures: Object.fromEntries(measureKeys.map((k, i) => [k, { a: (r[`a${i}`] ?? null) as string | null, b: (r[`b${i}`] ?? null) as string | null, delta: (r[`d${i}`] ?? null) as string | null }])),
      }));
      const iso = (d: Date | string | null | undefined): string | null => (d == null ? null : new Date(d).toISOString());
      return {
        keys,
        measures: measureKeys,
        rows,
        nextCursor: more ? this.#cursor(offset + limit, bound, build) : null,
        counts,
        refreshedAtA: iso(A.row.last_refresh_at),
        refreshedAtB: iso(B.row.last_refresh_at),
      };
    });
  }

  #cursor(offset: number, bound: string, build: string): string {
    return Buffer.from(JSON.stringify({ o: offset, s: bound, b: build })).toString('base64url');
  }

  #offset(raw: string | undefined, bound: string, build: string): number {
    if (raw === undefined) return 0;
    try {
      const o = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { o?: unknown; s?: unknown; b?: unknown };
      if (o.s === bound && Number.isInteger(o.o) && (o.o as number) >= 0) {
        if (o.b !== build) throw new PlatformError('report_rebuilt', 'A report was rebuilt since this page was read; start again from the first page.', {});
        return o.o as number;
      }
    } catch (e) {
      if (e instanceof PlatformError) throw e;
    }
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  }
}
