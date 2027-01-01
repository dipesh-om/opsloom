import type { PackageModel } from '@wb/config-format';
import { evaluateRule, type RuleSource, type RuleVersionLike } from '@wb/logic';
import type { CalcSpec, CheckFinding, EffectiveAccess, TableMeta, Verdict } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { engineRuleRefs } from '../../engine/engine.service';
import { toRowDTO } from '../../rows/row-mapper';
import { isNumericOutput, mapCalcInputs, rowAsOf } from '../../rules/calc-eval';
import { summarizeImpact, type ImpactItem } from '../../rules/impact-math';
import { withRole } from '../../tables/ddl/ddl-executor';
import { tableRef } from '../../tables/ddl/physical';
import { TableCatalog } from '../../tables/table-catalog';
import type { CheckInput, PlanCheck } from '../plan/checks';
import { boundedBy, shadowBudget, withStatementTimeout } from './shadow-budget';
import { inForce, overlaySource, ruleOverlay } from './shadow-rules';

/** The most rows of a table one rule is run on (the first by record number): a plan reports a count, and a table can hold millions. */
export const IMPACT_ROWS = 1000;

const catalog = new TableCatalog();
const find = (verdict: Verdict, objectId: string, code: string, message: string, count?: number): CheckFinding => ({ check: 'rules_impact', verdict, objectId, code, message, ...(count !== undefined ? { count } : {}) });

/** The calculated columns of the desired package that a rule computes: `table.column`, with the calc. */
function usersOf(desired: PackageModel, rule: string): { table: string; column: string; calc: CalcSpec }[] {
  const out: { table: string; column: string; calc: CalcSpec }[] = [];
  for (const [t, b] of Object.entries(desired.tables)) {
    for (const c of b.table.columns) {
      const calc = (c as { calc?: CalcSpec }).calc;
      if (calc?.rule === rule) out.push({ table: t, column: c.key, calc });
    }
  }
  return out;
}

/**
 * A calculated column the plan adds to a table the workspace already holds with rows: those rows are computed once the plan is applied, and no version of the
 * column exists to compare with. Named with the number of rows (counted up to IMPACT_ROWS), a warning: what the rule computes for them is not judged here.
 */
async function newColumns(i: CheckInput, tx: Transaction<DB>, added: Changed[]): Promise<CheckFinding[]> {
  const out: CheckFinding[] = [];
  const ws = i.ctx.workspaceId;
  for (const c of added) {
    const [table, column] = c.key.split('.');
    const calc = table && column ? (i.desired.tables[table]?.table.columns.find((x) => x.key === column) as { calc?: CalcSpec } | undefined)?.calc : undefined;
    if (!table || !column || !calc) continue;
    const meta = await metaOf(tx, ws, table);
    if (!meta || meta.columnsByKey.has(column)) continue;
    const rows = await withRole(tx, 'wb_app', async () => {
      const { rel, guard } = tableRef(meta);
      return (await sql<{ one: number }>`select 1 one from ${rel} where ${guard} and archived_at is null limit ${IMPACT_ROWS + 1}`.execute(tx)).rows.length;
    });
    if (rows === 0) continue;
    const n = Math.min(rows, IMPACT_ROWS);
    out.push(find('warns', c.id, 'rule_impact_new_column', `The new calculated column ${table}.${column} is computed for ${rows > IMPACT_ROWS ? `at least ${n}` : n} existing rows once the plan is applied: what the rule gives them is not compared here`, n));
  }
  return out;
}

/**
 * For each rule a plan changes (not adds, renames or removes): the rows of the tables that compute a column with it (the first IMPACT_ROWS), run on the
 * version the workspace has in force (or the column's pin) and on the version the package describes. The findings are counts: how many rows would compute
 * differently, and how many the new version cannot compute. No value of a row, an input or an output is in a finding. A rule of kind `code` is not run (it
 * runs in the function sandbox, which a plan does not start for a rule): reported as skipped.
 */
export const rulesImpactCheck: PlanCheck = {
  name: 'rules_impact',
  async run(i: CheckInput): Promise<CheckFinding[]> {
    const changed = i.changes.filter((c) => c.kind === 'rule' && c.op === 'change');
    const added = i.changes.filter((c) => c.kind === 'column' && c.op === 'add');
    const moved = pinMoves(i, changed);
    if (changed.length === 0 && added.length === 0 && moved.length === 0) return [];
    const overlay = ruleOverlay(i.desired, i.changes);
    const none = new Map<string, RuleVersionLike>();
    return i.reader((tx) => withStatementTimeout(tx, boundedBy(i, shadowBudget.readMs), async () => [...(changed.length > 0 ? await measure(i, tx, changed, overlay, none) : []), ...(await newColumns(i, tx, added)), ...moved]));
  },
};

/** A column kept as it is but pinned differently (and not under a rule the plan changes: that rule's own findings name it): the pin is not the one the workspace runs. */
function pinMoves(i: CheckInput, changed: Changed[]): CheckFinding[] {
  const rules = new Set(changed.map((c) => c.key));
  const out: CheckFinding[] = [];
  for (const c of i.changes) {
    if (c.kind !== 'column' || c.op !== 'change') continue;
    const [table, column] = c.key.split('.');
    const calc = table && column ? (i.desired.tables[table]?.table.columns.find((x) => x.key === column) as { calc?: CalcSpec } | undefined)?.calc : undefined;
    if (!table || !column || !calc?.pin || (calc.rule !== undefined && rules.has(calc.rule)) || pinUnchanged(i.current, table, column, calc.pin)) continue;
    out.push(find('warns', c.id, 'rule_impact_pin_unverified', `The pin of the calculated column ${table}.${column} is added or changed by the plan: what it computes is not compared`, 1));
  }
  return out;
}

type Changed = CheckInput['changes'][number];

async function measure(i: CheckInput, tx: Transaction<DB>, changed: Changed[], overlay: ReturnType<typeof ruleOverlay>, none: Map<string, RuleVersionLike>): Promise<CheckFinding[]> {
  const ws = i.ctx.workspaceId;
  const tz = (await sql<{ tz: string | null }>`select settings ->> 'timezone' tz from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0]?.tz ?? null;
  const out: CheckFinding[] = [];
  const deadline = Date.now() + boundedBy(i, shadowBudget.impactMs);
  for (const c of changed) {
    const after = overlay.get(c.key);
    const users = usersOf(i.desired, c.key);
    if (!after || users.length === 0) continue;
    if (after.definition.kind === 'code') {
      out.push(find('warns', c.id, 'rule_impact_skipped_code', 'A rule of kind code is not run by a plan: its impact on the rows was not measured'));
      continue;
    }
    // the time is spent before this rule: it is named, never left out
    if (Date.now() > deadline) {
      out.push(find('warns', c.id, 'rule_impact_not_measured', 'The time limit was reached before this rule was measured: its impact on the rows is not known'));
      continue;
    }
    const items: ImpactItem[] = [];
    let afterErrors = 0;
    // rows the new version cannot map (a required input no column feeds) while the old one could; and rows neither version could map
    let unmapped = 0;
    let unmappedBefore = 0;
    let noDate = 0;
    // rows the current version cannot compute (none in force on the date, or an error) that the new one does; rows neither version computes
    let gained = 0;
    let neither = 0;
    let pinned = 0;
    const unverified: string[] = [];
    let held: Set<number> | null = null;
    let capped = false;
    let notReached = 0;
    const cols: string[] = [];
    for (const u of users) {
      // a column pinned to a version keeps computing with it whatever the rule becomes: the change does not reach its rows, but only when the workspace
      // already runs that pin (unchanged) on a version it holds; any other pin is not judged here (fail closed) and is named
      if (u.calc.pin) {
        held ??= await heldVersions(tx, ws, c.key);
        if (pinUnchanged(i.current, u.table, u.column, u.calc.pin) && held.has(u.calc.pin)) pinned += 1;
        else unverified.push(`${u.table}.${u.column}`);
        continue;
      }
      const meta = await metaOf(tx, ws, u.table);
      // a column the workspace does not hold yet has no rows to compute
      if (!meta || !meta.columnsByKey.has(u.column)) continue;
      cols.push(`${u.table}.${u.column}`);
      if (Date.now() > deadline) {
        notReached += 1;
        continue;
      }
      const recs = await withRole(tx, 'wb_app', async () => {
        const { rel, guard } = tableRef(meta);
        return (await sql<Record<string, unknown>>`select * from ${rel} where ${guard} and archived_at is null order by row_no limit ${IMPACT_ROWS + 1}`.execute(tx)).rows;
      });
      if (recs.length > IMPACT_ROWS) capped = true;
      const access = { actions: [], columns: Object.fromEntries([...meta.columnsByKey.keys()].map((k) => [k, 'edit'])) } as unknown as EffectiveAccess;
      const columnKeys = new Set(meta.columnsByKey.keys());
      const afterSources = new Map<string, RuleSource>();
      const beforeSources = new Map<string, RuleSource>();
      const inForceAt = new Map<string, Awaited<ReturnType<typeof inForce>>>();
      const rows = recs.slice(0, IMPACT_ROWS);
      for (const [at, rec] of rows.entries()) {
        if (Date.now() > deadline) {
          notReached += rows.length - at;
          break;
        }
        const values = toRowDTO(meta, rec, access).values as Record<string, unknown>;
        const asOf = rowAsOf(u.calc.asOf, values, new Date(rec.created_at as string).toISOString(), tz);
        if (asOf === null) {
          noDate++;
          items.push({ rowId: null, index: null, before: null, after: null, error: 'date' });
          continue;
        }
        if (!inForceAt.has(asOf)) inForceAt.set(asOf, await inForce(tx, ws, c.key, u.calc.pin, asOf));
        const was = inForceAt.get(asOf)!;
        const mapped = mapCalcInputs(after.definition.inputs, u.calc.inputs, values, columnKeys, new Set());
        if (mapped.unmapped.some((x) => x.required)) {
          const mappedBefore = was ? !mapCalcInputs(was.definition.inputs, u.calc.inputs, values, columnKeys, new Set()).unmapped.some((x) => x.required) : false;
          if (mappedBefore) unmapped++;
          else unmappedBefore++;
          items.push({ rowId: null, index: null, before: null, after: null, error: 'input' });
          continue;
        }
        if (!afterSources.has(asOf)) afterSources.set(asOf, await overlaySource(tx, ws, overlay, engineRuleRefs([after.definition.body]), asOf));
        if (!beforeSources.has(asOf)) beforeSources.set(asOf, await overlaySource(tx, ws, none, was ? engineRuleRefs([was.definition.body]) : [], asOf));
        const a = evaluateRule(after, mapped.inputs, { asOf, rules: afterSources.get(asOf)! });
        const b = was ? evaluateRule(was, mapped.inputs, { asOf, rules: beforeSources.get(asOf)! }) : null;
        const beforeOk = b !== null && b.errors.length === 0;
        if (a.errors.length > 0) {
          // a row the old version could not compute either is not the change's doing
          if (beforeOk) afterErrors++;
          else neither++;
          items.push({ rowId: null, index: null, before: null, after: null, error: 'after' });
          continue;
        }
        if (!beforeOk) {
          gained++;
          items.push({ rowId: null, index: null, before: null, after: null, error: 'before' });
          continue;
        }
        items.push({ rowId: null, index: null, before: b.value ?? null, after: a.value ?? null });
      }
    }
    if (pinned > 0) out.push(find('safe', c.id, 'rule_impact_pinned', `${pinned} calculated column(s) are pinned to a version of the rule: the change does not reach them`, pinned));
    if (unverified.length > 0) out.push(find('warns', c.id, 'rule_impact_pin_unverified', `${unverified.length} calculated column(s) (${unverified.join(', ')}) are pinned to a version the plan adds or changes, or one the workspace does not hold: what they compute is not compared`, unverified.length));
    if (cols.length === 0) continue;
    const compared = items.filter((x) => x.error === undefined).length;
    const summary = summarizeImpact(items, { numeric: isNumericOutput(after.definition.output.type), sampled: capped || notReached > 0, outputType: after.definition.output.type });
    const where = `${cols.join(', ')}${capped ? ` (the first ${IMPACT_ROWS} rows)` : ''}`;
    if (unmapped > 0) out.push(find('blocks', c.id, 'rule_impact_unmapped', `The new version of the rule has a required input that no column feeds: ${unmapped} rows of ${where} cannot be computed (the current version could)`, unmapped));
    if (unmappedBefore > 0) out.push(find('safe', c.id, 'rule_impact_unmapped_before', `${unmappedBefore} rows of ${where} cannot be computed by either version (a required input no column feeds)`, unmappedBefore));
    if (noDate > 0) out.push(find('warns', c.id, 'rule_impact_no_date', `${noDate} rows of ${where} have no valid date to pick a version by: they were not compared`, noDate));
    if (afterErrors > 0) out.push(find('blocks', c.id, 'rule_impact_errors', `The new version of the rule cannot be computed for ${afterErrors} rows of ${where}`, afterErrors));
    if (gained > 0) out.push(find('warns', c.id, 'rule_impact_new_value', `${gained} rows of ${where} cannot be computed by the current version (none in force on their date, or an error) and the new version computes them`, gained));
    if (neither > 0) out.push(find('safe', c.id, 'rule_impact_failing_before', `${neither} rows of ${where} cannot be computed by either version`, neither));
    // changed + same + the rows above add up to the rows read, so no row is left out of the findings
    if (summary.rowsChanged > 0) out.push(find('warns', c.id, 'rule_impact_changed', `${summary.rowsChanged} of ${compared} rows of ${where} would compute differently`, summary.rowsChanged));
    if (compared - summary.rowsChanged > 0) out.push(find('safe', c.id, 'rule_impact_same', `${compared - summary.rowsChanged} rows of ${where} compute the same`, compared - summary.rowsChanged));
    // the time ran out inside this rule: what was measured is reported above, and the rest is named
    if (notReached > 0) out.push(find('warns', c.id, 'rule_impact_partial', `The time limit was reached: ${notReached > 0 && compared + unmapped + unmappedBefore + noDate + gained + neither + afterErrors > 0 ? 'the rule was measured on part of its rows only' : 'the rule was not measured'} (rows or columns left out: ${notReached})`, notReached));
  }
  return out;
}

/** Whether the package the workspace runs pins this column to the same version (a column it does not have, or another pin, is a changed pin). */
function pinUnchanged(current: PackageModel, table: string, column: string, pin: number): boolean {
  const c = current.tables[table]?.table.columns.find((x) => x.key === column) as { calc?: CalcSpec } | undefined;
  return c?.calc?.pin === pin;
}

/** The published versions of a rule the workspace holds. */
async function heldVersions(tx: Transaction<DB>, ws: string, key: string): Promise<Set<number>> {
  const rows = await tx
    .selectFrom('rule_versions as v')
    .innerJoin('rules as r', (j) => j.onRef('r.workspace_id', '=', 'v.workspace_id').onRef('r.id', '=', 'v.rule_id'))
    .select('v.version_no')
    .where('v.workspace_id', '=', ws)
    .where('r.key', '=', key)
    .where('v.status', '=', 'published')
    .execute();
  return new Set(rows.flatMap((r) => (r.version_no === null ? [] : [r.version_no])));
}

async function metaOf(tx: Transaction<DB>, ws: string, table: string): Promise<TableMeta | null> {
  const r = (await sql<{ id: string }>`select id from public.data_tables where workspace_id = ${ws}::uuid and key = ${table} and archived_at is null`.execute(tx)).rows[0];
  return r ? catalog.load(tx, r.id, { workspaceId: ws }) : null;
}
