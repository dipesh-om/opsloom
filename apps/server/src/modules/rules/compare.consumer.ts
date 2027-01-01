import { Inject, Injectable, Logger } from '@nestjs/common';
import type { RuleVersionLike } from '@wb/logic';
import { isUuid, type CalcSpec, type CompareReportDTO, type QueueMessage, type TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { QueueConsumer, type JobContext, type QueueHandler } from '../jobs/consumer.decorator';
import { toRowDTO } from '../rows/row-mapper';
import { tableRef } from '../tables/ddl/physical';
import { TableCatalog } from '../tables/table-catalog';
import { asDec, calcPlaces, classifyCause, mapCalcInputs, roundedTo, rowAsOf, sameValue } from './calc-eval';
import { CALC_SOURCE, type CalcSource } from './calc-source.port';
import { RULE_REPORT_LIMITS, type RuleReportLimits } from './report-limits';
import { COMPARE_JOB_KIND } from './rule-compare.service';
import { RuleResolver } from './rule-resolver';
import { RuleRunner } from './rule-runner';
import { RulesService } from './rules.service';

/** Other published versions tried per probe (the newest). Rows, pages, differences and probes: `RuleReportLimits`. */
const COMPARE_PROBE_VERSIONS = 10;

type Diff = CompareReportDTO['differences'][number];

/**
 * `wb_maintenance` handler for `rules_compare` (Track R Task 29). Recomputes every row of a calculated column with the
 * rule (the version in force on the row's date, or the column's pin) and compares with the stored value as decimals
 * rounded to the column's precision. Reads the table and writes only the report. A failure marks the report `failed`
 * (the table is untouched either way). One message per workspace at a time.
 */
@Injectable()
@QueueConsumer('wb_maintenance', { kinds: [COMPARE_JOB_KIND], perWorkspaceConcurrency: 1 })
export class RulesCompareConsumer implements QueueHandler {
  readonly #log = new Logger(RulesCompareConsumer.name);

  constructor(
    private readonly catalog: TableCatalog,
    private readonly resolver: RuleResolver,
    private readonly runner: RuleRunner,
    private readonly rules: RulesService,
    @Inject(CALC_SOURCE) private readonly calcs: CalcSource,
    @Inject(RULE_REPORT_LIMITS) private readonly limits: RuleReportLimits,
  ) {}

  async handle(msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    if (msg.kind !== COMPARE_JOB_KIND) return undefined;
    const reportId = (msg.payload as { reportId?: unknown } | null)?.reportId;
    if (typeof reportId !== 'string' || !isUuid(reportId)) return undefined;
    const tx = ctx.tx;
    const ws = msg.workspaceId;
    const report = await tx
      .selectFrom('rule_compare_reports')
      .selectAll()
      .where('workspace_id', '=', ws)
      .where('id', '=', reportId)
      .forUpdate()
      .executeTakeFirst();
    if (!report || report.status !== 'building') return undefined; // gone, or a repeat delivery of a finished report

    await sql`savepoint rules_compare`.execute(tx);
    try {
      const out = await this.#compute(tx, ws, report.table_id, report.column_key, report.rule_id);
      await sql`release savepoint rules_compare`.execute(tx);
      await tx
        .updateTable('rule_compare_reports')
        .set({ status: 'ready', counts: JSON.stringify(out.counts), differences: JSON.stringify(out.differences) })
        .where('workspace_id', '=', ws)
        .where('id', '=', report.id)
        .execute();
      return out.counts;
    } catch (e) {
      await sql`rollback to savepoint rules_compare`.execute(tx);
      this.#log.warn(`rules_compare ${reportId} failed: ${e instanceof Error ? e.message : String(e)}`);
      await tx.updateTable('rule_compare_reports').set({ status: 'failed' }).where('workspace_id', '=', ws).where('id', '=', report.id).execute();
      return undefined;
    }
  }

  /** A message that is dead-lettered (every delivery threw) leaves no report `building`: it becomes `failed`. */
  async onDead(msg: QueueMessage, _error: string, ctx: JobContext): Promise<void> {
    const reportId = (msg.payload as { reportId?: unknown } | null)?.reportId;
    if (msg.kind !== COMPARE_JOB_KIND || typeof reportId !== 'string' || !isUuid(reportId)) return;
    await ctx.tx
      .updateTable('rule_compare_reports')
      .set({ status: 'failed' })
      .where('workspace_id', '=', msg.workspaceId)
      .where('id', '=', reportId)
      .where('status', '=', 'building')
      .execute();
  }

  async #compute(tx: Transaction<DB>, ws: string, tableId: string, columnKey: string, ruleId: string): Promise<{ counts: CompareReportDTO['counts']; differences: Diff[] }> {
    const meta: TableMeta = await this.catalog.load(tx, tableId, { workspaceId: ws });
    const column = await this.calcs.columnFor(tx, tableId, columnKey, ws);
    const col = meta.columnsByKey.get(columnKey);
    if (!column || !col || column.calc.rule === undefined) throw new Error('the column is no longer calculated by a rule');
    const calc: CalcSpec = column.calc;
    const ruleKey = column.calc.rule as string;
    const rule = await tx.selectFrom('rules').select('key').where('workspace_id', '=', ws).where('id', '=', ruleId).executeTakeFirst();
    if (!rule || rule.key !== ruleKey) throw new Error('the column no longer uses the rule of this report');
    const tz = await this.rules.zone(tx, ws);
    const precision = calcPlaces(col);
    const columnKeys = new Set([...meta.columnsByKey.values()].filter((c) => !c.isSystem && c.deletedAt === null).map((c) => c.key));
    const everything = { columns: Object.fromEntries([...columnKeys].map((k) => [k, 'read'])) } as never;
    const versions = await this.#publishedVersions(tx, ws, ruleId);

    const counts = { rows: 0, equal: 0, different: 0, errors: 0 };
    const differences: Diff[] = [];
    let probes = 0;
    let cursor: string | null = null;
    const { rel, guard } = tableRef(meta);
    for (;;) {
      const page: Record<string, unknown>[] = (
        await sql<Record<string, unknown>>`
          select * from ${rel}
          where ${guard} and archived_at is null and ${cursor === null ? sql`true` : sql`id > ${cursor}::uuid`}
          order by id limit ${sql.lit(this.limits.comparePage)}`.execute(tx)
      ).rows;
      for (const rec of page) {
        if (counts.rows >= this.limits.compareMaxRows) throw new Error(`the table has more than ${this.limits.compareMaxRows} rows`);
        counts.rows++;
        const row = toRowDTO(meta, rec, everything);
        const stored = row.values[columnKey] ?? null;
        const asOf = rowAsOf(calc.asOf, row.values, row.createdAt, tz);
        const push = (d: Omit<Diff, 'rowId' | 'note'>) => {
          if (differences.length < this.limits.compareMaxDiffs) differences.push({ rowId: row.id, note: null, ...d });
        };
        if (asOf === null) {
          counts.errors++;
          push({ stored, computed: null, difference: null, suggestedCause: null });
          continue;
        }
        const inForce = await this.resolver.resolve(tx, ws, calc.pin ? { key: ruleKey, version: calc.pin } : { key: ruleKey }, asOf);
        if (!inForce) {
          counts.errors++;
          push({ stored, computed: null, difference: null, suggestedCause: null });
          continue;
        }
        const like: RuleVersionLike = { key: inForce.key, versionNo: inForce.versionNo, definition: inForce.definition };
        const mapped = mapCalcInputs(like.definition.inputs, calc.inputs, row.values, columnKeys, new Set());
        const requiredMissing = Object.entries(like.definition.inputs).some(([n, d]) => d.required && !Object.hasOwn(mapped.inputs, n));
        const run = await this.runner.run(tx, ws, like, mapped.inputs, asOf, { trace: false }).catch((e: unknown) => ({ errors: [{ code: 'code_error', message: String(e) }], value: null as unknown }));
        if (run.errors.length > 0) {
          counts.errors++;
          push({ stored, computed: null, difference: null, suggestedCause: requiredMissing ? 'input missing' : null });
          continue;
        }
        const computed = run.value ?? null;
        if (sameValue(roundedTo(computed, precision), roundedTo(stored, precision))) {
          counts.equal++;
          continue;
        }
        counts.different++;
        const c = asDec(roundedTo(computed, precision));
        const s = asDec(roundedTo(stored, precision));
        const worthProbing = differences.length < this.limits.compareMaxDiffs && probes < this.limits.compareCauseProbes;
        const suggested =
          differences.length >= this.limits.compareMaxDiffs
            ? null // not listed, so no cause is needed
            : await classifyCause({
                stored: roundedTo(stored, precision),
                computed: roundedTo(computed, precision),
                requiredInputMissing: requiredMissing,
                otherVersionMatches: async () => {
                  if (!worthProbing) return false;
                  probes++;
                  return this.#otherVersionGives(tx, ws, versions, inForce.versionNo, mapped.inputs, asOf, roundedTo(stored, precision), precision);
                },
              });
        push({ stored, computed, difference: c && s ? c.sub(s).toNumber() : null, suggestedCause: suggested });
      }
      if (page.length < this.limits.comparePage) break;
      cursor = String(page[page.length - 1]!.id);
    }
    return { counts, differences };
  }

  /** The newest published versions of the rule, as runnable versions. */
  async #publishedVersions(tx: Transaction<DB>, ws: string, ruleId: string): Promise<RuleVersionLike[]> {
    const rows = await tx
      .selectFrom('rule_versions as v')
      .innerJoin('rules as r', (j) => j.onRef('r.workspace_id', '=', 'v.workspace_id').onRef('r.id', '=', 'v.rule_id'))
      .select(['r.key', 'v.version_no'])
      .where('v.workspace_id', '=', ws)
      .where('v.rule_id', '=', ruleId)
      .where('v.status', '=', 'published')
      .orderBy('v.version_no', 'desc')
      .limit(COMPARE_PROBE_VERSIONS + 1)
      .execute();
    const out: RuleVersionLike[] = [];
    for (const r of rows) {
      const v = await this.resolver.pinned(tx, ws, r.key, r.version_no as number);
      if (v) out.push({ key: v.key, versionNo: v.versionNo, definition: v.definition });
    }
    return out;
  }

  async #otherVersionGives(
    tx: Transaction<DB>,
    ws: string,
    versions: RuleVersionLike[],
    usedNo: number,
    input: Record<string, unknown>,
    asOf: string,
    stored: unknown,
    precision: number | null,
  ): Promise<boolean> {
    for (const v of versions) {
      if (v.versionNo === usedNo) continue;
      try {
        const t = await this.runner.run(tx, ws, v, input, asOf, { trace: false });
        if (t.errors.length === 0 && sameValue(roundedTo(t.value ?? null, precision), stored)) return true;
      } catch {
        // a version that cannot run is not the cause
      }
    }
    return false;
  }
}
