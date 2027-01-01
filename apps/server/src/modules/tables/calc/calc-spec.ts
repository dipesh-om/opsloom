// Calculated column and row check definitions (Track R Task 46): validation (`validateCalc`, `validateChecks`), the
// usage refs a save records, and the loop check between the calculated columns of one table. Pure of Nest; the caller
// hands over its transaction and the rule resolver.
import { collectRuleCalls, columnRuleType, isAssignableType, validateRule } from '@wb/logic';
import type { CalcSpec, ColumnDTO, Problem, RowCheck, RuleDefinition, RowCheckInputMapping, RuleRef, RuleType, TableMeta } from '@wb/types';
import { CHECK_INPUT_SOURCES, TABLE_INPUT_SOURCES } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import { inlineExpressionVersion, inputColumnsOf } from '../../rules/calc-eval';
import { calleesOf, type ResolvedRule } from '../../rules/rule-resolver';
import type { UsageRef } from '../../rules/usages';
import type { RuleSource } from '@wb/logic';


/** What validation needs of `RuleResolver` (the caller checks pass a resolver that overlays the version being published). */
export interface CalcResolver {
  resolve(tx: Transaction<DB>, workspaceId: string, ref: RuleRef, asOf: string): Promise<ResolvedRule | null>;
  sourceFor(tx: Transaction<DB>, workspaceId: string, roots: { ref: RuleRef; asOf: string }[]): Promise<RuleSource>;
}

/** A table has at most this many row checks. */
const MAX_ROW_CHECKS = 50;

const err = (code: string, message: string, path?: string): Problem => ({ level: 'error', code, message, ...(path !== undefined ? { path } : {}) });
const today = (): string => new Date().toISOString().slice(0, 10);
const ASOF_TYPES: ReadonlySet<string> = new Set(['date', 'datetime', 'created_at', 'updated_at']);
/** SP-CB-01: a sensitive column's cell is a vault token plus its last characters; a calculation or check that read it would copy those into another column. */
const sensitiveReads = (table: TableMeta, reads: Iterable<string> | null, base: string): Problem[] =>
  [...(reads ?? [])].filter((k) => table.columnsByKey.get(k)?.type === 'sensitive').map((k) => err('sensitive_input', `The column "${k}" is sensitive and cannot be an input of a calculation or a check.`, base));

/** Column types a calculation cannot fill: relations, engine and system-written values (`any` output would otherwise fit them). */
const NO_CALC_TYPES: ReadonlySet<string> = new Set(['link', 'status', 'member', 'file', 'photo_checklist', 'location', 'created_by', 'updated_by', 'created_at', 'updated_at', 'sensitive', 'code_sequence']);

/** 422 `invalid_calc` `{problems}` when there are any error problems. */
export function throwIfProblems(problems: Problem[], what = 'calculated column'): void {
  const errors = problems.filter((p) => p.level === 'error');
  if (errors.length > 0) {
    throw new PlatformError('invalid_calc', `The ${what} is not valid: ${errors[0].message}`, { problems: errors.slice(0, 50) });
  }
}

interface Binding {
  rule?: string;
  expression?: unknown;
  pin?: number | null;
  inputs?: RowCheckInputMapping;
}

interface Bound {
  problems: Problem[];
  /** Columns the definition reads (null: a source a table does not take). */
  reads: Set<string> | null;
}

/** Binds a rule or an inline expression to the columns of `table`: sources, types and (when given) the output type. */
async function bind(
  tx: Transaction<DB>,
  table: TableMeta,
  resolver: CalcResolver,
  b: Binding,
  want: { output: RuleType | 'any'; base: string; outputColumn?: ColumnDTO; sources: readonly string[] },
): Promise<Bound> {
  const ws = table.table.workspaceId;
  const problems: Problem[] = [];
  const cols = table.columnsByKey;
  const columnKeys = new Set(cols.keys());
  const mapping = b.inputs ?? {};
  for (const [name, src] of Object.entries(mapping)) {
    const kind = Object.keys(src)[0];
    if (!want.sources.includes(kind) || 'link' in src) {
      problems.push(err('bad_source', `Input "${name}" reads from "${kind}", and here a table only gives ${want.sources.map((x) => `"${x}"`).join(', ').replace(/, ([^,]*)$/, ' or $1')}.`, `${want.base}/inputs/${name}`));
    } else if ('column' in src && !columnKeys.has(src.column)) {
      problems.push(err('unknown_column', `Input "${name}" reads the column "${src.column}", which this table does not have.`, `${want.base}/inputs/${name}`));
    } else if ('previous' in src && !columnKeys.has(src.previous)) {
      problems.push(err('unknown_column', `Input "${name}" reads the previous value of the column "${src.previous}", which this table does not have.`, `${want.base}/inputs/${name}`));
    }
  }
  const asOfDay = today();
  let def: RuleDefinition | null = null;
  const hasRule = b.rule !== undefined;
  const hasExpr = b.expression !== undefined;
  if (hasRule === hasExpr) {
    problems.push(err('rule_or_expression', 'Give exactly one of a rule and an expression.', want.base));
    return { problems, reads: null };
  }
  if (hasRule) {
    const resolved = await resolver.resolve(tx, ws, b.pin ? { key: b.rule!, version: b.pin } : { key: b.rule! }, asOfDay);
    if (!resolved) {
      problems.push(err(b.pin ? 'unknown_version' : 'unknown_rule', b.pin ? `Rule "${b.rule}" has no published version ${b.pin}.` : `Rule "${b.rule}" is unknown or has no version in force.`, `${want.base}/rule`));
      return { problems, reads: null };
    }
    def = resolved.definition;
    for (const name of Object.keys(mapping)) {
      if (!Object.hasOwn(def.inputs, name)) problems.push(err('unknown_input', `Rule "${b.rule}" has no input "${name}".`, `${want.base}/inputs/${name}`));
    }
  } else {
    const colType = (k: string) => cols.get(k)?.type;
    const version = inlineExpressionVersion(
      { expression: b.expression, inputs: mapping, pin: null, asOf: null } as CalcSpec,
      want.outputColumn?.type ?? ('checkbox' as ColumnDTO['type']),
      colType,
    );
    def = version.definition;
    const source = await resolver.sourceFor(
      tx,
      ws,
      calleesOf(b.expression).map((c) => ({ ref: c.version === undefined ? { key: c.key } : { key: c.key, version: c.version }, asOf: asOfDay })),
    );
    for (const p of validateRule(def, { rules: source, asOf: asOfDay }).filter((x) => x.level === 'error')) {
      problems.push({ ...p, path: `${want.base}/expression${p.path ?? ''}` });
    }
  }
  // inputs: auto-mapped by the same name, each source assignable to the declared type
  for (const [name, decl] of Object.entries(def.inputs)) {
    const src = Object.hasOwn(mapping, name) ? mapping[name] : columnKeys.has(name) ? { column: name } : undefined;
    if (!src) {
      if (hasRule && decl.required && (decl.default === undefined || decl.default === null)) {
        problems.push(err('missing_input', `Input "${name}" is required and no column or value is mapped to it.`, `${want.base}/inputs/${name}`));
      }
      continue;
    }
    if ('previous' in src) {
      // an insert gives it empty, so it can be neither required nor defaulted (a default would apply on an insert)
      if (hasRule && decl.required) problems.push(err('previous_input_required', `Input "${name}" is fed by a previous value, which is empty on an insert, so it cannot be required.`, `${want.base}/inputs/${name}`));
      if (hasRule && decl.default !== undefined && decl.default !== null) problems.push(err('previous_input_default', `Input "${name}" is fed by a previous value, so it cannot have a default.`, `${want.base}/inputs/${name}`));
    }
    const colKey = 'column' in src && !('link' in src) ? src.column : 'previous' in src ? src.previous : undefined;
    if (colKey === undefined) continue;
    const col = cols.get(colKey);
    if (!col) continue;
    const from = columnRuleType(col.type);
    if (!isAssignableType(from, decl.type)) {
      problems.push(err('type_mismatch', `Input "${name}" takes ${describe(decl.type)}, but ${'previous' in src ? 'the previous value of ' : ''}column "${colKey}" (${col.type}) gives ${describe(from)}.`, `${want.base}/inputs/${name}`));
    }
  }
  if (hasRule && !isAssignableType(def.output.type, want.output)) {
    problems.push(err('type_mismatch', `The rule gives ${describe(def.output.type)}, but ${want.outputColumn ? `column "${want.outputColumn.key}" is ${describe(want.output)}` : 'a check needs boolean'}.`, `${want.base}/output`));
  }
  const reads = inputColumnsOf(b.inputs, [def.inputs], columnKeys);
  return { problems, reads };
}

const describe = (t: unknown): string => (typeof t === 'string' ? t : t !== null && typeof t === 'object' && 'list' in t ? `a list of ${describe((t as { list: unknown }).list)}` : 'a record');

/** The first loop among calculated columns, as the keys in order (`a → b → a`), or null. `edges` maps a calc column to the columns it reads. */
export function findCalcLoop(edges: ReadonlyMap<string, ReadonlySet<string>>): string[] | null {
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (k: string): string[] | null => {
    state.set(k, 1);
    stack.push(k);
    for (const next of edges.get(k) ?? []) {
      if (!edges.has(next)) continue; // not a calculated column: a leaf
      const s = state.get(next);
      if (s === 1) return [...stack.slice(stack.indexOf(next)), next];
      if (s === undefined) {
        const found = visit(next);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(k, 2);
    return null;
  };
  for (const k of edges.keys()) {
    if (!state.has(k)) {
      const found = visit(k);
      if (found) return found;
    }
  }
  return null;
}

/** The input declarations a rule or inline expression binding exposes (for same-name auto-mapping), resolved as of today. */
export async function declsOf(tx: Transaction<DB>, table: TableMeta, b: { rule?: string; pin?: number | null; expression?: unknown; inputs?: RowCheckInputMapping | null }, outputType: ColumnDTO['type'], resolver: CalcResolver): Promise<Record<string, unknown>[]> {
  if (b.rule !== undefined) {
    const r = await resolver.resolve(tx, table.table.workspaceId, b.pin ? { key: b.rule, version: b.pin } : { key: b.rule }, today());
    return r ? [r.definition.inputs] : [];
  }
  if (b.expression === undefined) return [];
  const colType = (k: string) => table.columnsByKey.get(k)?.type;
  return [inlineExpressionVersion({ expression: b.expression, inputs: b.inputs ?? {}, pin: null, asOf: null } as CalcSpec, outputType, colType).definition.inputs];
}

/**
 * The columns a calculated column reads: its mapped columns, same-name auto-mapped inputs (of the rule in force, or of
 * the inline expression) and `asOf`. Only the version in force is consulted: a rule's older or later versions may
 * declare other inputs, which the caller checks cover when such a version is published.
 */
export async function calcReads(tx: Transaction<DB>, table: TableMeta, column: ColumnDTO, resolver: CalcResolver): Promise<Set<string>> {
  const calc = column.calc;
  if (!calc) return new Set();
  const decls = await declsOf(tx, table, calc, column.type, resolver);
  const out = inputColumnsOf(calc.inputs, decls, new Set(table.columnsByKey.keys())) ?? new Set<string>();
  if (calc.asOf) out.add(calc.asOf.column);
  return out;
}

/** The columns a row check reads: the ones it names, its mapped inputs and its same-name auto-mapped inputs. */
async function checkReads(tx: Transaction<DB>, table: TableMeta, check: RowCheck, resolver: CalcResolver): Promise<Set<string>> {
  const decls = await declsOf(tx, table, check, 'checkbox' as ColumnDTO['type'], resolver);
  const out = inputColumnsOf(check.inputs, decls, new Set(table.columnsByKey.keys())) ?? new Set<string>();
  for (const k of check.columns) out.add(k);
  return out;
}

/**
 * The calculated columns and row checks of `table` that read `columnKey` (a column being deleted or retyped). A calc
 * column's own key is not a reader of itself.
 */
export async function readersOf(tx: Transaction<DB>, table: TableMeta, columnKey: string, resolver: CalcResolver): Promise<{ calcs: ColumnDTO[]; checks: RowCheck[] }> {
  const calcs: ColumnDTO[] = [];
  for (const c of table.columnsByKey.values()) {
    if (c.key === columnKey || !c.calc) continue;
    if ((await calcReads(tx, table, c, resolver)).has(columnKey)) calcs.push(c);
  }
  const checks: RowCheck[] = [];
  for (const ck of table.table.checks) {
    if ((await checkReads(tx, table, ck, resolver)).has(columnKey)) checks.push(ck);
  }
  return { calcs, checks };
}

/**
 * The problems of `spec` as the calculated `columnKey` of `table` (which must already list the column, so its type is known):
 * the rule exists (or the expression checks), inputs map to existing columns or consts of assignable types, the output
 * fits the column, `asOf` is a date or datetime column, and no calculated column of the table reads itself, directly or not.
 */
export async function validateCalc(tx: Transaction<DB>, table: TableMeta, columnKey: string, spec: CalcSpec, resolver: CalcResolver): Promise<Problem[]> {
  const col = table.columnsByKey.get(columnKey);
  if (!col) return [err('unknown_column', `The table has no column "${columnKey}".`)];
  const problems: Problem[] = [];
  if (col.isSystem || NO_CALC_TYPES.has(col.type)) {
    problems.push(err('column_type', `A ${col.type} column cannot be calculated.`));
  }
  if (col.required || col.unique || (col.defaultValue !== null && col.defaultValue !== undefined)) {
    problems.push(err('column_constraint', 'A calculated column takes no required, unique or default value.'));
  }
  const want = columnRuleType(col.type);
  const { problems: bound, reads } = await bind(
    tx,
    table,
    resolver,
    { ...(spec.rule !== undefined ? { rule: spec.rule } : {}), ...(spec.expression !== undefined ? { expression: spec.expression } : {}), pin: spec.pin, inputs: spec.inputs },
    { output: want, base: '/calc', outputColumn: col, sources: TABLE_INPUT_SOURCES },
  );
  problems.push(...bound, ...sensitiveReads(table, reads, '/calc/inputs'));
  if (spec.asOf) {
    const a = table.columnsByKey.get(spec.asOf.column);
    if (!a) problems.push(err('unknown_column', `asOf reads the column "${spec.asOf.column}", which this table does not have.`, '/calc/asOf'));
    else if (!ASOF_TYPES.has(a.type)) problems.push(err('type_mismatch', `asOf must be a date or datetime column; "${a.key}" is ${a.type}.`, '/calc/asOf'));
  }
  // loops between calculated columns, by depth-first search over what each reads
  const edges = new Map<string, Set<string>>();
  for (const c of table.columnsByKey.values()) {
    if (c.key === columnKey || !c.calc) continue;
    edges.set(c.key, await calcReads(tx, table, c, resolver));
  }
  const mine = new Set(reads ?? []);
  if (spec.asOf) mine.add(spec.asOf.column);
  edges.set(columnKey, mine);
  const loop = findCalcLoop(edges);
  if (loop) problems.push(err('calc_loop', `Calculated columns read each other in a loop: ${loop.join(' → ')}.`, '/calc'));
  return problems;
}

/** The problems of every row check of a table: unique keys, named columns exist, the check gives boolean, sources and types as a calc. */
export async function validateChecks(tx: Transaction<DB>, table: TableMeta, checks: readonly RowCheck[], resolver: CalcResolver): Promise<Problem[]> {
  const problems: Problem[] = [];
  if (checks.length > MAX_ROW_CHECKS) problems.push(err('limit', `A table has at most ${MAX_ROW_CHECKS} row checks.`, '/checks'));
  const seen = new Set<string>();
  for (const [i, c] of checks.entries()) {
    const base = `/checks/${i}`;
    if (seen.has(c.key)) problems.push(err('duplicate_key', `Two checks have the key "${c.key}".`, base));
    seen.add(c.key);
    for (const k of c.columns) {
      if (!table.columnsByKey.has(k)) problems.push(err('unknown_column', `Check "${c.key}" names the column "${k}", which this table does not have.`, `${base}/columns`));
    }
    const { problems: bound, reads } = await bind(
      tx,
      table,
      resolver,
      { ...(c.rule !== undefined ? { rule: c.rule } : {}), ...(c.expression !== undefined ? { expression: c.expression } : {}), pin: c.pin ?? null, ...(c.inputs ? { inputs: c.inputs } : {}) },
      { output: 'boolean', base, sources: CHECK_INPUT_SOURCES },
    );
    problems.push(...bound, ...sensitiveReads(table, [...(reads ?? []), ...c.columns], base));
  }
  return problems;
}

/** The rule uses of a calculated column (`column` consumer), one per (path, rule). */
export function calcUsageRefs(spec: CalcSpec): UsageRef[] {
  if (spec.rule !== undefined) return [{ ruleKey: spec.rule, path: '/calc/rule', pin: spec.pin }];
  return collectRuleCalls({ kind: 'expression', body: spec.expression } as Pick<RuleDefinition, 'kind' | 'body'>).map((c) => ({
    ruleKey: c.key,
    path: `/calc/expression${c.path}`,
    pin: c.version ?? null,
  }));
}

/** The rule uses of a table's row checks (`row_check` consumer). */
export function checkUsageRefs(checks: readonly RowCheck[]): UsageRef[] {
  return checks.flatMap((c, i) => {
    if (c.rule !== undefined) return [{ ruleKey: c.rule, path: `/checks/${i}/rule`, pin: c.pin ?? null }];
    return collectRuleCalls({ kind: 'expression', body: c.expression } as Pick<RuleDefinition, 'kind' | 'body'>).map((x) => ({
      ruleKey: x.key,
      path: `/checks/${i}/expression${x.path}`,
      pin: x.version ?? null,
    }));
  });
}
