import { Inject, Injectable } from '@nestjs/common';
import type { RuleVersionLike } from '@wb/logic';
import { type CalcSpec, isUuid, type RuleImpactDTO, type RuleImpactRequest, type RuleTrace, type TableMeta } from '@wb/types';
import type { Transaction } from 'kysely';
import { isHidden } from '../../common/access/column-levels';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { QueryService } from '../rows/query/query.service';
import { assertViewable } from '../rows/query/access-scope';
import { TableCatalog } from '../tables/table-catalog';
import { CALC_SOURCE, type CalcSource } from './calc-source.port';
import { inlineExpressionVersion, isNumericOutput, mapCalcInputs, rowAsOf } from './calc-eval';
import { isCalendarDate, nestsDeeperThan } from './dto';
import { summarizeImpact, type ImpactItem } from './impact-math';
import { RuleResolver } from './rule-resolver';
import { RuleRunner } from './rule-runner';
import { RULE_REPORT_LIMITS, type RuleReportLimits } from './report-limits';
import { RulesService } from './rules.service';

/** Supplied samples per request (the schema also bounds it). Rows, page size and time budget: `RuleReportLimits`. */
const IMPACT_MAX_SAMPLES = 1000;

/**
 * Dry runs of a draft (spec §6.5, Track R Task 27): the draft against the version in force (or the column's pinned
 * version) over the first 10,000 rows the caller can view, or over supplied samples. Rows come from `QueryService.list`
 * as the caller, so hidden columns are absent and only viewable rows are read. Nothing is written: the rule runs through
 * `RuleRunner` and the result is a summary.
 */
@Injectable()
export class RuleImpactService {
  constructor(
    private readonly db: DbService,
    private readonly rules: RulesService,
    private readonly resolver: RuleResolver,
    private readonly runner: RuleRunner,
    private readonly catalog: TableCatalog,
    private readonly query: QueryService,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
    @Inject(CALC_SOURCE) private readonly calcs: CalcSource,
    @Inject(RULE_REPORT_LIMITS) private readonly limits: RuleReportLimits,
  ) {}

  /** `manage_rules` (the route). 404 for a foreign rule or table, 409 without a draft, 422 `hidden_column` for a hidden date column. */
  async impact(ctx: TenantContext, ruleId: string, req: RuleImpactRequest): Promise<RuleImpactDTO> {
    if ('inputs' in req) return this.#samples(ctx, ruleId, req);
    if (!isUuid(req.tableId)) throw new PlatformError('not_found', 'Not found');
    const prep = await this.db.withTenant(ctx, async (tx) => {
      const { like } = await this.rules.draftLike(tx, ctx, ruleId);
      const table = await this.catalog.load(tx, req.tableId, { workspaceId: ctx.workspaceId });
      const access = await this.access.effectiveAccess(ctx, table.table.id);
      assertViewable(access);
      const column = req.columnKey === undefined ? null : await this.calcs.columnFor(tx, table.table.id, req.columnKey, ctx.workspaceId);
      // one answer for a column that is missing, hidden, not calculated or calculated by another rule (no oracle)
      if (req.columnKey !== undefined && (!column || isHidden(access.columns, req.columnKey) || column.calc.rule !== like.key)) {
        throw new PlatformError('validation_failed', 'That column is not calculated by this rule', { path: 'columnKey' });
      }
      return { like, table, hiddenKeys: hiddenKeysOf(table, access.columns), column, tz: await this.rules.zone(tx, ctx.workspaceId) };
    });
    const { like, table, column, hiddenKeys, tz } = prep;
    const calc: CalcSpec | null = column?.calc ?? null;
    if (calc?.asOf && hiddenKeys.has(calc.asOf.column)) {
      throw new PlatformError('hidden_column', `The date column ${calc.asOf.column} is hidden from you`, { column: calc.asOf.column });
    }

    // the rows, as the caller, in pages (each its own short transaction)
    const rows: Awaited<ReturnType<QueryService['list']>>['rows'] = [];
    let after: string | undefined;
    let sampled = false;
    for (;;) {
      const limit = Math.min(this.limits.impactPage, this.limits.impactMaxRows - rows.length);
      const page = await this.query.list(ctx, table, { filters: [], sort: { column: 'row_no', dir: 'asc' }, limit, ...(after ? { after } : {}) });
      rows.push(...page.rows);
      if (page.nextCursor === null || page.rows.length === 0) break;
      if (rows.length >= this.limits.impactMaxRows) {
        sampled = true;
        break;
      }
      after = page.nextCursor;
    }

    const columnKeys = new Set(table.columnsByKey.keys());
    const items: ImpactItem[] = [];
    const started = Date.now();
    const decls = like.definition.inputs;
    return this.db.withTenant(ctx, async (tx) => {
      for (const row of rows) {
        if (Date.now() - started > this.limits.impactBudgetMs) {
          sampled = true;
          break;
        }
        const mapped = mapCalcInputs(decls, calc?.inputs, row.values, columnKeys, hiddenKeys);
        // a required input that cannot be read evaluates as missing: the row is reported (once, by message) and not compared
        const blocked = mapped.hidden.find((h) => h.required);
        const unmapped = mapped.unmapped.find((u) => u.required);
        if (blocked || unmapped) {
          items.push({
            rowId: row.id,
            index: null,
            before: null,
            after: null,
            error: blocked ? `input ${blocked.name} reads a column you cannot see` : `input ${unmapped!.name} is not mapped to a column`,
          });
          continue;
        }
        const asOf = rowAsOf(calc?.asOf ?? null, row.values, row.createdAt, tz);
        if (asOf === null) {
          items.push({ rowId: row.id, index: null, before: null, after: null, error: 'the row has no date to evaluate on' });
          continue;
        }
        items.push(await this.#both(tx, ctx, like, calc, mapped.inputs, asOf, row.id, null));
      }
      return summarizeImpact(items, { numeric: isNumericOutput(like.definition.output.type), sampled, outputType: like.definition.output.type });
    });
  }

  async #samples(ctx: TenantContext, ruleId: string, req: Extract<RuleImpactRequest, { inputs: unknown }>): Promise<RuleImpactDTO> {
    if (req.inputs.length > IMPACT_MAX_SAMPLES) throw new PlatformError('validation_failed', `At most ${IMPACT_MAX_SAMPLES} samples`, { path: 'inputs' });
    if (req.asOf !== undefined && !isCalendarDate(req.asOf)) throw new PlatformError('validation_failed', 'asOf is not a date between 1900 and 2999', { path: 'asOf' });
    if (nestsDeeperThan(req.inputs, 64)) throw new PlatformError('validation_failed', 'The inputs nest too deeply', { path: 'inputs' });
    return this.db.withTenant(ctx, async (tx) => {
      const { like } = await this.rules.draftLike(tx, ctx, ruleId);
      const asOf = req.asOf ?? (await this.rules.today(tx, ctx.workspaceId));
      const items: ImpactItem[] = [];
      let sampled = false;
      const started = Date.now();
      for (const [i, input] of req.inputs.entries()) {
        if (Date.now() - started > this.limits.impactBudgetMs) {
          sampled = true;
          break;
        }
        items.push(await this.#both(tx, ctx, like, null, input, asOf, null, i));
      }
      return summarizeImpact(items, { numeric: isNumericOutput(like.definition.output.type), sampled, outputType: like.definition.output.type });
    });
  }

  /** The version in force (or the column's pin) and the draft on one input: an item for the summary. */
  async #both(
    tx: Transaction<DB>,
    ctx: TenantContext,
    draft: RuleVersionLike,
    calc: CalcSpec | null,
    input: Record<string, unknown>,
    asOf: string,
    rowId: string | null,
    index: number | null,
  ): Promise<ImpactItem> {
    const key = draft.key as string;
    const base = await this.resolver.resolve(tx, ctx.workspaceId, calc?.pin ? { key, version: calc.pin } : { key }, asOf);
    const current: RuleVersionLike | null = base ? { key: base.key, versionNo: base.versionNo, definition: base.definition } : null;
    const run = async (v: RuleVersionLike): Promise<RuleTrace | string> => {
      try {
        return await this.runner.run(tx, ctx.workspaceId, v, input, asOf, { trace: false });
      } catch (e) {
        return e instanceof Error ? e.message : 'the rule could not be run';
      }
    };
    const after = await run(draft);
    const before = current ? await run(current) : null; // no version in force on that date: there is no "before"
    const bad = typeof after === 'string' ? `draft: ${after}` : after.errors[0] ? `draft: ${after.errors[0].code}: ${after.errors[0].message}` : typeof before === 'string' ? `in force: ${before}` : before?.errors[0] ? `in force: ${before.errors[0].code}: ${before.errors[0].message}` : undefined;
    if (bad !== undefined) return { rowId, index, before: null, after: null, error: bad };
    return { rowId, index, before: before && typeof before !== 'string' ? (before.value ?? null) : null, after: (after as RuleTrace).value ?? null };
  }
}

/** The live columns the reader cannot see. */
export function hiddenKeysOf(table: TableMeta, columns: Parameters<typeof isHidden>[0]): Set<string> {
  const out = new Set<string>();
  for (const c of table.columnsByKey.values()) if (!c.isSystem && c.deletedAt === null && isHidden(columns, c.key)) out.add(c.key);
  return out;
}

