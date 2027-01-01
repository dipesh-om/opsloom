// The calculated-column step of RowWriter (Track R Task 47, spec 2026-09-30-rules-engine-design.md §7.1.2): which calculated
// columns of a row to compute for a write, in dependency order, the rule version in force on the row's date, the value
// rounded to the column precision, and the issues a strict error leaves behind. `RulesModule` binds `CalcStep` to
// `CalcStepBinding` (RowsModule cannot import the rules module).
import { Injectable } from '@nestjs/common';
import type { RuleVersionLike } from '@wb/logic';
import type { CalcSpec, CellValue, ColumnType, RowCheck, RuleIssue, TableMeta } from '@wb/types';
import type { Transaction } from 'kysely';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { fitToColumn, inlineExpressionVersion, inputColumnsOf, mapCalcInputs, rowAsOf, sameValue } from '../../rules/calc-eval';
import { RuleResolver } from '../../rules/rule-resolver';
import { RuleRunner } from '../../rules/rule-runner';
import { RulesService } from '../../rules/rules.service';
import type { CalcStepPort } from '../../rows/ports';
import { evaluateRowChecks, type CheckEvaluation, type RowCheckOutcome } from './row-checks';
import type { PhysicalColumnDTO } from '../table-catalog';

/**
 * `keys` with each calculated column after the calculated columns it reads (`reads`: key to the columns it reads). The given
 * order is kept where nothing orders two columns. A loop (the save refuses one) cannot hang: the columns left in it come last.
 */
export function orderCalcColumns(keys: readonly string[], reads: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const inSet = new Set(keys);
  const done = new Set<string>();
  const out: string[] = [];
  const visiting = new Set<string>();
  const visit = (k: string): void => {
    if (done.has(k) || visiting.has(k)) return;
    visiting.add(k);
    for (const dep of reads.get(k) ?? []) if (inSet.has(dep) && dep !== k) visit(dep);
    visiting.delete(k);
    if (!done.has(k)) {
      done.add(k);
      out.push(k);
    }
  };
  for (const k of keys) visit(k);
  return out;
}

/** The calculated columns that are on a loop of reads (a column reading itself, or a ring of columns): the ones no order can compute. */
export function loopMembers(keys: readonly string[], reads: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const inSet = new Set(keys);
  const out = new Set<string>();
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  let n = 0;
  const visit = (v: string): void => {
    index.set(v, n);
    low.set(v, n);
    n++;
    stack.push(v);
    onStack.add(v);
    for (const w of reads.get(v) ?? []) {
      if (!inSet.has(w)) continue;
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
    }
    if (low.get(v) === index.get(v)) {
      const scc: string[] = [];
      for (let w: string; (w = stack.pop()!), onStack.delete(w), scc.push(w), w !== v; );
      if (scc.length > 1 || (reads.get(v)?.has(v) ?? false)) for (const w of scc) out.add(w);
    }
  };
  for (const k of keys) if (!index.has(k)) visit(k);
  return out;
}

const issueId = (i: RuleIssue): string => JSON.stringify([i.kind, i.key, i.code, i.message, i.severity ?? null, i.rule?.key ?? null, i.rule?.versionNo ?? null]);

/** Do two issue lists say the same thing? When an issue was found (`at`) is not part of it. */
export function sameIssues(a: readonly RuleIssue[], b: readonly RuleIssue[]): boolean {
  return a.length === b.length && a.every((x, i) => issueId(x) === issueId(b[i]!));
}

/**
 * The issues of a row after a calc step: the calc issues of the columns that were `evaluated` are replaced by `found`, the
 * calc issues of calculated columns that were not evaluated (`live`) are kept, calc issues of a column that is no longer
 * calculated are dropped, and check issues are untouched. An issue that did not change keeps the time it was found.
 */
export function mergeIssues(existing: readonly RuleIssue[], found: readonly RuleIssue[], evaluated: ReadonlySet<string>, live: ReadonlySet<string>): RuleIssue[] {
  const before = new Map(existing.map((i) => [issueId(i), i]));
  const calc = [
    ...existing.filter((i) => i.kind === 'calc' && live.has(i.key) && !evaluated.has(i.key)),
    ...found.map((i) => before.get(issueId(i)) ?? i),
  ];
  const checks = existing.filter((i) => i.kind === 'check');
  return [...calc.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0)), ...checks];
}

type Col = PhysicalColumnDTO & { calc: CalcSpec };

interface Prepared {
  asOf: string | null;
  version: RuleVersionLike | null;
  reads: Set<string>;
}

@Injectable()
export class CalcStep implements CalcStepPort {
  readonly #zones = new WeakMap<object, Promise<string | null>>();

  constructor(
    private readonly resolver: RuleResolver,
    private readonly runner: RuleRunner,
    private readonly rules: RulesService,
  ) {}

  /** `row.values` is the row as it will be stored (calculated cells as they are now), `changed` the keys the write changes. */
  async run(
    tx: Transaction<DB>,
    table: TableMeta,
    row: { values: Record<string, CellValue>; createdAt: string; issues: RuleIssue[] },
    changed: ReadonlySet<string>,
    ctx: TenantContext,
    /** `only`: compute just that calculated column (its key); every other calculated cell and its issues are left as they are. */
    opts: { all: boolean; keepOnError?: boolean; only?: string },
  ): Promise<{ cells: Record<string, unknown>; issues: RuleIssue[]; refs: Record<string, { key: string; versionNo: number }> }> {
    const ws = ctx.workspaceId;
    const calcCols = [...table.columnsByKey.values()].filter((c): c is Col => c.calc !== null && c.deletedAt === null);
    const live = new Set(calcCols.map((c) => c.key));
    if (calcCols.length === 0) return { cells: {}, issues: mergeIssues(row.issues, [], new Set(), live), refs: {} };

    const tz = await this.zone(tx, ws);
    const columnKeys = new Set([...table.columnsByKey.values()].filter((c) => !c.isSystem && c.deletedAt === null).map((c) => c.key));
    const byKey = new Map(calcCols.map((c) => [c.key, c]));
    const values: Record<string, CellValue> = { ...row.values };

    const prepare = async (col: Col): Promise<Prepared> => {
      const calc = col.calc;
      const asOf = rowAsOf(calc.asOf, values, row.createdAt, tz);
      let version: RuleVersionLike | null;
      if (calc.rule === undefined) {
        version = inlineExpressionVersion(calc, col.type, (k) => table.columnsByKey.get(k)?.type);
      } else if (asOf === null && !calc.pin) {
        version = null;
      } else {
        const r = await this.resolver.resolve(tx, ws, calc.pin ? { key: calc.rule, version: calc.pin } : { key: calc.rule }, asOf ?? '');
        version = r ? { key: r.key, versionNo: r.versionNo, definition: r.definition } : null;
      }
      const reads = version ? (inputColumnsOf(calc.inputs, [version.definition.inputs], columnKeys) ?? new Set<string>()) : new Set<string>();
      if (calc.asOf) reads.add(calc.asOf.column);
      return { asOf, version, reads };
    };

    // order by what each reads; the version is picked on the row as it will be (a date that is itself calculated is read as stored)
    const readsOf = new Map<string, Set<string>>();
    for (const c of calcCols) readsOf.set(c.key, (await prepare(c)).reads);
    const order = orderCalcColumns(
      calcCols.map((c) => c.key),
      readsOf,
    );

    const dirty = new Set(changed);
    const cells: Record<string, unknown> = {};
    const refs: Record<string, { key: string; versionNo: number }> = {};
    const found: RuleIssue[] = [];
    const evaluated = new Set<string>();
    const at = new Date().toISOString();
    // different rows pick different versions, so a ring of reads can exist on one row though the save refused every ring it saw
    const looping = loopMembers(order, readsOf);

    // The messages of calc issues are generic: an issue is shown to whoever sees the calculated column, and a column the calc
    // reads (a date, an input, its value) may be hidden from them.
    for (const key of order) {
      const col = byKey.get(key)!;
      const calc = col.calc;
      if (opts.only !== undefined && key !== opts.only) continue;
      const p = await prepare(col);
      if (!opts.all && !looping.has(key) && ![...p.reads].some((r) => dirty.has(r))) continue;
      evaluated.add(key);
      const ruleInfo = p.version?.key ? { rule: { key: p.version.key, versionNo: p.version.versionNo } } : calc.rule !== undefined ? { rule: { key: calc.rule, versionNo: calc.pin ?? null } } : {};
      const issue = (code: RuleIssue['code'], message: string): RuleIssue => ({ kind: 'calc', key, code, message, ...ruleInfo, at });
      let value: unknown = null;
      const issuesBefore = found.length;
      if (looping.has(key)) {
        found.push(issue('calc_loop', 'This column reads itself through other calculated columns on this row, so it is left empty'));
      } else if (p.asOf === null) {
        found.push(issue('not_in_force', 'The row has no date to pick a rule version by, so no rule version applies'));
      } else if (p.version === null) {
        found.push(issue('not_in_force', 'No version of the rule is in force on the date of this row'));
      } else {
        const mapped = mapCalcInputs(p.version.definition.inputs, calc.inputs, values, columnKeys, new Set());
        // a failure of the runner itself throws (the write aborts, retryable); only the rule's own errors are issues
        const run = await this.runner.run(tx, ws, p.version, mapped.inputs, p.asOf, { trace: false, abortOnInfrastructure: true });
        if (run.errors.length > 0) {
          found.push(issue(run.errors[0]!.code, genericMessage(run.errors[0]!.code)));
        } else {
          const fit = fitToColumn(col, run.value ?? null);
          if (fit.ok) value = fit.value;
          else found.push(issue('output_type', fit.message));
        }
      }
      // A recompute of an existing row (`keepOnError`): the stored value came from a rule version that worked, so when this
      // evaluation finds a problem (the issue says which) the cell keeps it: the row reads stale, never blank. On an insert,
      // a first fill or a write that changes an input there is nothing valid to keep and the cell is empty with the issue.
      if (opts.keepOnError && found.length > issuesBefore) value = values[key] ?? null;
      if (!sameValue(value, values[key] ?? null)) {
        cells[key] = value;
        if (p.version?.key && p.version.versionNo != null) refs[key] = { key: p.version.key, versionNo: p.version.versionNo };
        values[key] = value as CellValue;
        dirty.add(key);
      }
    }
    return { cells, issues: mergeIssues(row.issues, found, evaluated, live), refs };
  }

  /**
   * The row checks of `table` on the row as it will be (calculated cells included), as of the date of its `created_at`. A
   * check with no version in force fails; a failure of the runner itself throws (the write aborts), never a pass.
   * `row.previous` is the row as it was before this write (null or absent on an insert): what a `{previous}` input reads. The checks
   * named in `skip` are not run and add no block or issue, but the columns they read are still returned.
   */
  async checks(
    tx: Transaction<DB>,
    table: TableMeta,
    row: { values: Record<string, CellValue>; createdAt: string; previous?: Record<string, CellValue> | null },
    ctx: TenantContext,
    skip?: ReadonlySet<string>,
  ): Promise<RowCheckOutcome> {
    const checks = table.table.checks;
    if (checks.length === 0) return { block: [], issues: [] };
    const ws = ctx.workspaceId;
    const tz = await this.zone(tx, ws);
    const asOf = rowAsOf(null, row.values, row.createdAt, tz);
    const columnKeys = new Set([...table.columnsByKey.values()].filter((c) => !c.isSystem && c.deletedAt === null).map((c) => c.key));
    const evaluate = async (check: RowCheck, skipped?: boolean): Promise<CheckEvaluation> => {
      let version: RuleVersionLike | null;
      if (check.rule === undefined) {
        version = inlineExpressionVersion(
          { expression: check.expression, inputs: check.inputs ?? {}, pin: null, asOf: null },
          'checkbox' as ColumnType,
          (k) => table.columnsByKey.get(k)?.type,
        );
      } else if (asOf === null) {
        version = null;
      } else {
        const r = await this.resolver.resolve(tx, ws, check.pin ? { key: check.rule, version: check.pin } : { key: check.rule }, asOf);
        version = r ? { key: r.key, versionNo: r.versionNo, definition: r.definition } : null;
      }
      if (version === null || asOf === null) {
        return { value: null, errors: [{ code: 'not_in_force' }], reads: skipped ? [...(inputColumnsOf(check.inputs, [], columnKeys) ?? columnKeys)] : [] };
      }
      // null = a link mapping we cannot trace to columns: treat the check as reading every column (fail closed)
      const reads = [...(inputColumnsOf(check.inputs, [version.definition.inputs], columnKeys) ?? columnKeys)];
      if (skipped) return { value: null, errors: [], reads };
      const mapped = mapCalcInputs(version.definition.inputs, check.inputs, row.values, columnKeys, new Set(), row.previous ?? null);
      const run = await this.runner.run(tx, ws, version, mapped.inputs, asOf, { trace: false, abortOnInfrastructure: true });
      return { value: run.value ?? null, errors: run.errors, reads };
    };
    return evaluateRowChecks(checks, evaluate, new Date().toISOString(), skip);
  }

  private zone(tx: Transaction<DB>, ws: string): Promise<string | null> {
    let p = this.#zones.get(tx);
    if (!p) this.#zones.set(tx, (p = this.rules.zone(tx, ws)));
    return p;
  }
}

/** What a rule error says on a row: the kind of problem, never a name or a value (those may belong to a column the reader cannot see). */
function genericMessage(code: RuleIssue['code']): string {
  switch (code) {
    case 'missing_input':
      return 'A required input of the rule is empty';
    case 'type_mismatch':
      return 'An input of the rule has a value of the wrong type';
    case 'division_by_zero':
      return 'The rule divided by zero';
    case 'not_in_force':
      return 'No version of the rule is in force on the date of this row';
    case 'no_match':
      return 'No row of the rule matched';
    case 'code_timeout':
      return 'The rule took too long to run';
    case 'limit':
      return 'The rule went past a limit';
    default:
      return 'The rule could not be evaluated';
  }
}
