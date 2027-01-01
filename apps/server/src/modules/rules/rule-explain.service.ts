import { Inject, Injectable } from '@nestjs/common';
import type { RuleVersionLike } from '@wb/logic';
import { isUuid, type RowOrigin, type RuleExplainDTO, type RuleExplainRequest, type RuleTrace, type TableRulesDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { isHidden } from '../../common/access/column-levels';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { notFound, PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { assertViewable } from '../rows/query/access-scope';
import { RowsService } from '../rows/rows.service';
import { TableCatalog } from '../tables/table-catalog';
import { inlineExpressionVersion, inputColumnsOf, mapCalcInputs, rowAsOf, sameValue } from './calc-eval';
import { CALC_SOURCE, type CalcSource } from './calc-source.port';
import { hiddenKeysOf } from './rule-impact.service';
import { RuleResolver } from './rule-resolver';
import { RuleRunner } from './rule-runner';
import { RulesService } from './rules.service';
import { calleesOf } from './rule-resolver';
import { definitionOf } from './dto';

/** Row-history lookups per Explain (one per input); a rule with more inputs than this shows no origins for the rest. */
const MAX_ORIGINS = 50;
/** Versions of one rule a table's rules route returns (the newest), pinned versions on top; and rules in all. */
const TABLE_RULES_MAX_VERSIONS = 50;
export const TABLE_RULES_MAX_RULES = 200;

/**
 * Explain a stored calculated value (spec §9, Track R Task 28) and serve a table's rules to the browser. Both read the
 * table's calculated columns and checks through the `CalcSource` port.
 */
@Injectable()
export class RuleExplainService {
  constructor(
    private readonly db: DbService,
    private readonly rules: RulesService,
    private readonly resolver: RuleResolver,
    private readonly runner: RuleRunner,
    private readonly catalog: TableCatalog,
    private readonly rowsSvc: RowsService,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
    @Inject(CALC_SOURCE) private readonly calcs: CalcSource,
  ) {}

  /**
   * Any member who can read the row. 404 for a foreign table or row (or one the caller cannot view), 422 `hidden_column`
   * for a column hidden from the caller, 422 `validation_failed` (reason `not_calculated`) for a column without a calc.
   * Re-evaluates with the version in force on the row's date (or the column's pin) and compares with the stored value.
   * Inputs the caller cannot see are listed as `{name, hidden: true}`; the trace is then withheld below the top level
   * (its nodes would show those values).
   */
  async explain(ctx: TenantContext, req: RuleExplainRequest): Promise<RuleExplainDTO> {
    if (!isUuid(req.tableId) || !isUuid(req.rowId)) throw notFound();
    const table = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, req.tableId, { workspaceId: ctx.workspaceId }));
    const access = await this.access.effectiveAccess(ctx, table.table.id);
    assertViewable(access);
    const row = await this.rowsSvc.get(ctx, table, req.rowId); // 404 when the row is not readable
    const col = table.columnsByKey.get(req.columnKey);
    if (!col || col.isSystem || col.deletedAt !== null) throw notFound();
    if (isHidden(access.columns, req.columnKey)) throw new PlatformError('hidden_column', 'That column is hidden from you', { column: req.columnKey });
    const hiddenKeys = hiddenKeysOf(table, access.columns);
    const columnKeys = new Set(table.columnsByKey.keys());

    return this.db.withTenant(ctx, async (tx) => {
      const calc = await this.calcs.columnFor(tx, table.table.id, req.columnKey, ctx.workspaceId);
      if (!calc) throw new PlatformError('validation_failed', `${req.columnKey} is not a calculated column`, { reason: 'not_calculated', path: 'columnKey' });
      const tz = await this.rules.zone(tx, ctx.workspaceId);
      const asOf = rowAsOf(calc.calc.asOf, row.values, row.createdAt, tz);
      if (calc.calc.asOf && hiddenKeys.has(calc.calc.asOf.column)) {
        throw new PlatformError('hidden_column', `The date column ${calc.calc.asOf.column} is hidden from you`, { column: calc.calc.asOf.column });
      }
      if (asOf === null) throw new PlatformError('rule_error', 'The row has no date to evaluate on');

      // Which version made the stored value: a pin is what the column runs; else the one the newest history entry that changed the
      // cell recorded (`row_history.rule_ref`, written by a recompute that moved cells of ONE rule version; null for a write by
      // a person, for a recompute that moved cells of several rules, and for the first fill, which writes no history); else the
      // one in force on the row's date. A recorded version that no longer resolves, or that was recorded before the column's last change
      // (its calc was edited, or a backfill finished since), falls back to the one in force (or the pin) and `versionSource` says so.
      let version: RuleVersionLike;
      let versionSource: NonNullable<RuleExplainDTO['versionSource']> = 'inline';
      if (calc.calc.rule !== undefined) {
        const recorded = calc.calc.pin ? null : await this.#recordedRef(tx, ctx.workspaceId, table.table.id, req.rowId, req.columnKey, calc.calc.rule);
        let r = recorded ? await this.resolver.resolve(tx, ctx.workspaceId, { key: calc.calc.rule, version: recorded.versionNo }, asOf) : null;
        versionSource = r ? 'recorded' : calc.calc.pin ? 'pinned' : 'in_force';
        r ??= await this.resolver.resolve(tx, ctx.workspaceId, calc.calc.pin ? { key: calc.calc.rule, version: calc.calc.pin } : { key: calc.calc.rule }, asOf);
        if (!r) throw new PlatformError('rule_error', `Rule ${calc.calc.rule} has no version in force on ${asOf}`, { rule: calc.calc.rule, asOf });
        version = { key: r.key, versionNo: r.versionNo, definition: r.definition };
      } else {
        version = inlineExpressionVersion(calc.calc, calc.type, (k) => table.columnsByKey.get(k)?.type);
      }

      const mapped = mapCalcInputs(version.definition.inputs, calc.calc.inputs, row.values, columnKeys, hiddenKeys);
      const trace = await this.runner.run(tx, ctx.workspaceId, version, mapped.inputs, asOf, { trace: true });
      const names = Object.keys(version.definition.inputs);
      const inputs: RuleExplainDTO['inputs'] = [];
      let origins = 0;
      for (const name of names) {
        if (mapped.hidden.some((h) => h.name === name)) {
          inputs.push({ name, hidden: true });
          continue;
        }
        const src = calc.calc.inputs[name] ?? (columnKeys.has(name) ? { column: name } : undefined);
        if (src && 'const' in src) {
          inputs.push({ name, value: src.const ?? null, origin: { const: true } });
        } else if (src && 'column' in src && columnKeys.has(src.column)) {
          const h = origins++ < MAX_ORIGINS ? await this.#lastChange(tx, ctx.workspaceId, table.table.id, req.rowId, src.column) : null;
          inputs.push({
            name,
            value: row.values[src.column] ?? null,
            origin: { column: src.column, historyId: h?.id ?? null, at: h?.at ?? null, actorId: h?.actor_id ?? null, origin: h?.origin ?? null },
          });
        } else {
          inputs.push({ name, value: null, origin: { const: true } });
        }
      }
      const stored = row.values[req.columnKey] ?? null;
      return {
        trace: mapped.hidden.length > 0 ? redacted(trace) : trace,
        inputs,
        stored,
        matchesStored: trace.errors.length === 0 && sameValue(trace.value ?? null, stored),
        // the row says its value was left alone under a state lock (the issue is on the row only for a reader who sees the column)
        staleReason: row.ruleIssues.some((i) => i.kind === 'calc' && i.key === req.columnKey && i.code === 'locked_stale') ? ('locked_stale' as const) : null,
        versionSource,
      };
    });
  }

  /** The rule version the newest `row_history` entry that changed `columnKey` recorded in `rule_ref`, when it names rule `ruleKey`. */
  async #recordedRef(tx: Transaction<DB>, ws: string, tableId: string, rowId: string, columnKey: string, ruleKey: string): Promise<{ versionNo: number } | null> {
    const r = await sql<{ rule_ref: { key?: unknown; versionNo?: unknown } | null }>`
      select h.rule_ref from public.row_history h
      where h.workspace_id = ${ws}::uuid and h.table_id = ${tableId}::uuid and h.row_id = ${rowId}::uuid
        and h.changes @> jsonb_build_array(jsonb_build_object('column', ${columnKey}::text))
        -- not before the column's last change (its calc edited, a backfill finished: both touch updated_at): a backfill writes no
        -- history for a cell it leaves as it was, so an older record may name a version it no longer has anything to do with
        and h.created_at >= coalesce((select c.updated_at from public.data_columns c where c.workspace_id = ${ws}::uuid and c.table_id = ${tableId}::uuid and c.key = ${columnKey} and c.deleted_at is null), '-infinity'::timestamptz)
      order by h.created_at desc, h.id desc limit 1`.execute(tx);
    const ref = r.rows[0]?.rule_ref;
    return ref && ref.key === ruleKey && typeof ref.versionNo === 'number' && Number.isInteger(ref.versionNo) ? { versionNo: ref.versionNo } : null;
  }

  /** The newest `row_history` entry that changed `columnKey` of the row (history names columns by key). */
  async #lastChange(tx: Transaction<DB>, ws: string, tableId: string, rowId: string, columnKey: string) {
    const r = await sql<{ id: string; at: Date; actor_id: string | null; origin: RowOrigin }>`
      select id, created_at as at, actor_id, origin from public.row_history
      where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and row_id = ${rowId}::uuid
        and changes @> jsonb_build_array(jsonb_build_object('column', ${columnKey}::text))
      order by created_at desc, id desc limit 1`.execute(tx);
    const h = r.rows[0];
    return h ? { id: h.id, at: new Date(h.at).toISOString(), actor_id: h.actor_id, origin: h.origin } : null;
  }

  /**
   * `GET /v1/tables/:id/rules`: the published versions the table's calculated columns and checks use, plus their callees.
   * Needs view on the table; calculated columns hidden from the caller are left out. A pinned column or call contributes
   * its pinned version; a followed rule its published versions (the newest 50, so a browser can evaluate a row of any
   * date). Ordered by key, then version.
   */
  async tableRules(ctx: TenantContext, tableId: string): Promise<TableRulesDTO> {
    if (!isUuid(tableId)) throw notFound();
    const table = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
    const access = await this.access.effectiveAccess(ctx, table.table.id);
    assertViewable(access);
    return this.db.withTenant(ctx, async (tx) => {
      const roots: { key: string; version?: number }[] = [];
      for (const c of await this.calcs.calcColumns(tx, table.table.id, ctx.workspaceId)) {
        if (isHidden(access.columns, c.key) || c.calc.rule === undefined) continue;
        roots.push(c.calc.pin ? { key: c.calc.rule, version: c.calc.pin } : { key: c.calc.rule });
      }
      // A check is left out when the caller does not see every column it names or reads (the same rule as a check issue on a row,
      // and as a calculated column: the Task 51 cap protects columns, not checks). Reads: the mapped columns and the inputs of
      // every version that may run bound by name; a mapping a table cannot trace fails closed.
      const hidden = hiddenKeysOf(table, access.columns);
      const columnKeys = new Set([...table.columnsByKey.values()].filter((c) => !c.isSystem && c.deletedAt === null).map((c) => c.key));
      for (const c of await this.calcs.rowChecks(tx, table.table.id, ctx.workspaceId)) {
        if (c.rule === undefined) continue;
        const ref = c.pin ? { key: c.rule, version: c.pin } : { key: c.rule };
        const reads = inputColumnsOf(c.inputs, (await this.#versions(tx, ctx.workspaceId, ref)).map((v) => v.definition.inputs), columnKeys);
        if (reads === null || [...reads, ...(c.columns ?? [])].some((k) => hidden.has(k))) continue;
        roots.push(ref);
      }
      const out = new Map<string, TableRulesDTO['rules'][number]>();
      const seen = new Set<string>();
      const queue = [...roots];
      const rulesSeen = new Set<string>();
      while (queue.length > 0) {
        const ref = queue.shift()!;
        const id = `${ref.key}|${ref.version ?? '*'}`;
        if (seen.has(id)) continue;
        seen.add(id);
        rulesSeen.add(ref.key);
        if (rulesSeen.size > TABLE_RULES_MAX_RULES) break;
        for (const v of await this.#versions(tx, ctx.workspaceId, ref)) {
          const k = `${v.key}|${v.versionNo}`;
          if (out.has(k)) continue;
          out.set(k, v);
          for (const callee of calleesOf(v.definition.body)) queue.push(callee);
        }
      }
      return { rules: [...out.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.versionNo - b.versionNo)) };
    });
  }

  #versions(tx: Transaction<DB>, ws: string, ref: { key: string; version?: number }): Promise<TableRulesDTO['rules']> {
    return publishedRuleVersions(tx, ws, ref);
  }
}

/**
 * The published versions of one rule a reader may evaluate: the pinned one, or the newest `TABLE_RULES_MAX_VERSIONS` of a
 * followed rule. Shared by the table rules route and the rules a form definition carries (Track R Task 57).
 */
export async function publishedRuleVersions(tx: Transaction<DB>, ws: string, ref: { key: string; version?: number }): Promise<TableRulesDTO['rules']> {
  let q = tx
    .selectFrom('rule_versions as v')
    .innerJoin('rules as r', (j) => j.onRef('r.workspace_id', '=', 'v.workspace_id').onRef('r.id', '=', 'v.rule_id'))
    .select(['r.key', 'r.kind', 'v.version_no', 'v.effective_from', 'v.inputs', 'v.params', 'v.body', 'v.output', 'v.tests'])
    .where('v.workspace_id', '=', ws)
    .where('r.key', '=', ref.key)
    .where('v.status', '=', 'published');
  q = ref.version === undefined ? q.orderBy('v.version_no', 'desc').limit(TABLE_RULES_MAX_VERSIONS) : q.where('v.version_no', '=', ref.version);
  return (await q.execute()).map((r) => ({
    key: r.key,
    versionNo: r.version_no as number,
    effectiveFrom: String(r.effective_from).slice(0, 10),
    definition: definitionOf(r.kind as never, { inputs: r.inputs, params: r.params, body: r.body, output: r.output, tests: r.tests } as never),
  }));
}

/** The trace without what was computed from inputs the reader cannot see: its value and errors only. */
function redacted(t: RuleTrace): RuleTrace {
  return { rule: t.rule, asOf: t.asOf, input: {}, value: t.value, errors: t.errors, nodes: [], calls: [] };
}
