// Validating a rule definition (spec §6.4 publish checks that need no data): the schema, the operator allowlist, the
// types, the size limits, the kind's own checks and the static call graph. Problems are `error` (blocks publish) or
// `warning`. `validateRule` never throws and never evaluates the body, except to find saved tests that fall in a table gap.
import { LOGIC_LIMITS, RuleDefinitionSchema, type Problem, type RuleDefinition, type RuleType } from '@wb/types';
import { isOperator } from '../text/names.ts';
import { sizeProblem, validateExpr } from '../eval/limits.ts';
import { inferType } from '../types/check.ts';
import { isAssignableType, type InferredType, type TypeEnv } from '../types/types.ts';
import { parseDate } from '../eval/dates.ts';
import { callGraphProblems } from './calls.ts';
import { isFunctionExpression } from './code.ts';
import { checkTable, hasNoDefault, type TableColumnInfo } from './decision-table.ts';
import { coerceValue, evaluateRule, shapeIssues, type RuleSource } from './evaluate-rule.ts';
import { expressionsOf } from './expression.ts';

export { checkTable } from './decision-table.ts';

export interface ValidateOptions {
  /** Where the callees of `rule` calls come from (static checks of calls and call types). */
  rules?: RuleSource;
  /** The key of the rule being validated, so a path back to it is a loop. */
  key?: string;
  /** The date callees are resolved as of (default: the latest version). */
  asOf?: string;
}

const pointer = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');
const err = (code: string, message: string, path: string): Problem => ({ level: 'error', code, message, path });
const prefixed = (problems: Problem[], base: string): Problem[] => problems.map((p) => ({ ...p, path: `${base}${p.path ?? ''}` }));
const MAX_TESTS_RUN = 200;
const MAX_PROBLEMS = 200;

/** Operators written in an expression that the evaluator does not know (once per name; the first place). */
function unknownOps(expr: unknown, base: string): { op: string; path: string }[] {
  const found = new Map<string, string>();
  const stack: [unknown, string][] = [[expr, base]];
  while (stack.length > 0) {
    const [v, path] = stack.pop()!;
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) stack.push([v[i], `${path}/${i}`]);
      continue;
    }
    if (v === null || typeof v !== 'object') continue;
    const keys = Object.keys(v);
    if (keys.length !== 1) continue;
    const op = keys[0];
    if (!isOperator(op) && !found.has(op)) found.set(op, path);
    const raw = (v as Record<string, unknown>)[op];
    const args = Array.isArray(raw) ? raw : [raw];
    const seg = `${path}/${pointer(op)}`;
    if (op === 'var') {
      if (args.length > 0 && typeof args[0] !== 'string') stack.push([args[0], Array.isArray(raw) ? `${seg}/0` : seg]); // the default is data
      continue;
    }
    if (op === 'rule') {
      if (args.length > 0 && typeof args[0] !== 'string') stack.push([args[0], `${seg}/0`]);
      const bound = args[1];
      if (bound !== null && typeof bound === 'object' && !Array.isArray(bound)) {
        for (const name of Object.keys(bound)) stack.push([(bound as Record<string, unknown>)[name], `${seg}/1/${pointer(name)}`]);
      }
      continue;
    }
    for (let i = args.length - 1; i >= 0; i--) stack.push([args[i], Array.isArray(raw) ? `${seg}/${i}` : seg]);
  }
  return [...found].map(([op, path]) => ({ op, path }));
}

/** Can a value of inferred type `got`, written as `expr`, be used where `want` is declared? A bare literal adopts its kind. */
function fits(expr: unknown, got: InferredType, want: RuleType | 'any'): boolean {
  if (isAssignableType(got, want)) return true;
  if (typeof expr === 'number' && (want === 'currency' || want === 'number')) return true;
  if (typeof expr === 'string' && (want === 'date' || want === 'datetime')) {
    try {
      if (want === 'date') parseDate(expr);
      else return /^\d{4}-\d{2}-\d{2}T/.test(expr);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

const describe = (t: InferredType | RuleType): string => (typeof t === 'string' ? t : 'list' in t ? `list of ${describe(t.list)}` : 'record');

function envOf(def: RuleDefinition, opts: ValidateOptions): TypeEnv {
  const inputs: Record<string, RuleType | 'any'> = { as_of: 'date' };
  for (const [name, decl] of Object.entries(def.inputs)) inputs[name] = decl.type;
  const env: TypeEnv = { inputs, params: def.params };
  const src = opts.rules;
  if (src) {
    env.callee = (key, version) => {
      try {
        const v = src.resolve(key, version === undefined ? { asOf: opts.asOf ?? '9999-12-31' } : { asOf: opts.asOf ?? '9999-12-31', version });
        if (!v) return null;
        const callee: Record<string, RuleType | 'any'> = {};
        for (const [n, d] of Object.entries(v.definition.inputs)) callee[n] = d.type;
        return { inputs: callee, output: v.definition.output.type };
      } catch {
        return null;
      }
    };
  }
  return env;
}

/** Type problems and the type of one expression, its paths placed under `base`. */
function typeOf(expr: unknown, env: TypeEnv, base: string): { type: InferredType; problems: Problem[] } {
  const r = inferType(expr, env);
  return { type: r.type, problems: prefixed(r.problems, base) };
}

function checkDecisionTable(def: Extract<RuleDefinition, { kind: 'decision_table' }>, env: TypeEnv, opts: ValidateOptions): Problem[] {
  const body = def.body;
  const problems: Problem[] = [];
  const inputTypes: InferredType[] = body.inputs.map((inp, i) => {
    const r = typeOf(inp.expr, env, `/inputs/${i}/expr`);
    problems.push(...r.problems);
    return r.type;
  });
  // Cell tests: `input op x` is checked with the type checker's own comparison laws.
  body.rows.forEach((row, r) => {
    row.tests.forEach((cell, c) => {
      if (cell === null) return;
      const op = Object.keys(cell)[0];
      const args = (cell as Record<string, unknown[]>)[op];
      const t = inputTypes[c];
      const cellEnv: TypeEnv = { ...env, inputs: { ...env.inputs, __in: t === 'null' ? 'any' : t } };
      const here = `/rows/${r}/tests/${c}`;
      const checks: unknown[] = [];
      if (op === 'empty') return;
      if (op === 'between') checks.push({ '<=': [args[0], { var: '__in' }] }, { '<=': [{ var: '__in' }, args[1]] });
      else if (op === 'in') {
        const list = args[0];
        if (Array.isArray(list)) for (const e of list) checks.push({ '==': [{ var: '__in' }, e] });
        else {
          const lt = inferType(list, cellEnv);
          problems.push(...prefixed(lt.problems, `${here}/in/0`));
          const el = typeof lt.type === 'object' && lt.type !== null && 'list' in lt.type ? lt.type.list : undefined;
          if (lt.type !== 'any' && lt.type !== 'null' && el === undefined) problems.push(err('type_mismatch', `"in" needs a list of values, got ${describe(lt.type)}.`, `${here}/in/0`));
          else if (el !== undefined) checks.push({ '==': [{ var: '__in' }, { var: '__el' }] });
          if (el !== undefined) cellEnv.inputs.__el = el;
        }
      } else checks.push({ [op]: [{ var: '__in' }, args[0]] });
      for (const chk of checks) {
        const res = inferType(chk, cellEnv);
        for (const p of res.problems) problems.push({ ...p, path: here });
      }
    });
  });
  // Outputs, per cell and as the declared output of the rule.
  const cellType = (cell: unknown, j: number, path: string) => {
    const r = typeOf(cell, env, path);
    problems.push(...r.problems);
    const want = body.outputs[j].type;
    if (r.problems.length === 0 && !fits(cell, r.type, want)) problems.push(err('type_mismatch', `Output "${body.outputs[j].name}" is ${describe(want)}, got ${describe(r.type)}.`, path));
  };
  body.rows.forEach((row, r) => row.outputs.forEach((cell, j) => cellType(cell, j, `/rows/${r}/outputs/${j}`)));
  body.default?.forEach((cell, j) => cellType(cell, j, `/default/${j}`));
  const one: RuleType = body.outputs.length === 1 ? body.outputs[0].type : { record: Object.fromEntries(body.outputs.map((o) => [o.name, o.type])) };
  const derived: RuleType = body.hitPolicy === 'collect' ? { list: one } : one;
  if (!isAssignableType(derived, def.output.type)) problems.push(err('type_mismatch', `The table gives ${describe(derived)} but the rule's output is ${describe(def.output.type)}.`, '/output/type'));
  // Unreachable rows and gaps, trying only the values each column can hold.
  const checks = checkTable(body, def.params, body.inputs.map((inp, i) => columnInfo(def, inp.expr, inputTypes[i])));
  const gaps = checks.filter((p) => p.code === 'table_gap');
  problems.push(...checks.filter((p) => p.code !== 'table_gap'));
  if (gaps.length > 0 || hasNoDefault(body.default)) {
    // A saved test that falls in a gap makes it an error.
    const hit: Problem[] = [];
    def.tests.slice(0, MAX_TESTS_RUN).forEach((test, i) => {
      if (!hasNoDefault(body.default)) return;
      const expectsGap = test.expect !== null && typeof test.expect === 'object' && (test.expect as { $error?: unknown }).$error === 'no_match';
      if (expectsGap) return;
      const t = evaluateRule({ key: null, versionNo: null, definition: def }, test.input, { asOf: test.asOf ?? opts.asOf ?? '9999-12-31', rules: opts.rules });
      if (t.errors.some((e) => e.code === 'no_match')) hit.push(err('table_gap_tested', `Saved test "${test.name}" matches no row, and the table has no default.`, `/tests/${i}`));
    });
    problems.push(...(hit.length > 0 ? hit : gaps));
  }
  return problems;
}

/** The kind of a table column's values, and whether it can be empty (anything but a required or defaulted input can). */
function columnInfo(def: RuleDefinition, expr: unknown, type: InferredType): TableColumnInfo {
  const kind = type === 'number' || type === 'currency' ? 'number' : type === 'text' || type === 'datetime' ? 'text' : type === 'date' ? 'date' : type === 'boolean' ? 'boolean' : undefined;
  let nullable = true;
  if (expr !== null && typeof expr === 'object' && !Array.isArray(expr) && Object.keys(expr).length === 1 && 'var' in expr) {
    const raw = (expr as { var: unknown }).var;
    const args = Array.isArray(raw) ? raw : [raw];
    const name = args[0];
    const fallback = args.length > 1 && args[1] !== null && args[1] !== undefined;
    if (typeof name === 'string') {
      const decl = Object.prototype.hasOwnProperty.call(def.inputs, name) ? def.inputs[name] : undefined;
      nullable = !(fallback || name === 'as_of' || (decl !== undefined && (decl.required || (decl.default !== undefined && decl.default !== null))));
    }
  }
  return { ...(kind ? { kind } : {}), nullable };
}

function checkTermList(def: Extract<RuleDefinition, { kind: 'term_list' }>, env: TypeEnv): Problem[] {
  const body = def.body;
  const problems: Problem[] = [];
  const kinds = new Set<'currency' | 'number'>();
  let unknown = false;
  body.lines.forEach((line, i) => {
    const s = typeOf(line.source, env, `/lines/${i}/source`);
    problems.push(...s.problems);
    let amount: InferredType = s.type;
    const bare = typeof line.source === 'number';
    if (line.multiplier !== undefined) {
      const m = typeOf(line.multiplier, env, `/lines/${i}/multiplier`);
      problems.push(...m.problems);
      if (s.type === 'currency' && m.type === 'currency') problems.push(err('type_mismatch', 'A currency amount times a currency multiplier is not allowed.', `/lines/${i}/multiplier`));
      if (m.type === 'currency' && s.type === 'number') amount = 'currency';
      if (m.type === 'currency' && bare) amount = 'currency';
    }
    for (const [w, path] of [[line.when, `/lines/${i}/when`]] as const) if (w !== undefined) problems.push(...typeOf(w, env, path).problems);
    if (amount !== 'currency' && amount !== 'number' && amount !== 'any' && amount !== 'null') {
      problems.push(err('type_mismatch', `A line must be a number or currency, got ${describe(amount)}.`, `/lines/${i}/source`));
    } else if (amount === 'any' || amount === 'null') unknown = true;
    else if (!(bare && amount === 'number')) kinds.add(amount);
  });
  body.brackets?.forEach((b, i) => problems.push(...typeOf(b.when, env, `/brackets/${i}/when`).problems));
  if (kinds.size > 1) problems.push(err('type_mismatch', 'The lines of a list must all be currency or all numbers.', '/lines'));
  // The output: {record: {total, lines}} or the shorthand (the total alone).
  const out = def.output.type;
  const total: RuleType | undefined = kinds.size === 1 && !unknown ? [...kinds][0] : undefined;
  if (typeof out === 'string') {
    if (!((out === 'currency' || out === 'number') && (total === undefined || total === out))) {
      problems.push(err('type_mismatch', `A term list outputs {total, lines}, or the shorthand "currency" (its total); this one is ${describe(out)}.`, '/output/type'));
    }
  } else if ('record' in out) {
    const declaredTotal = out.record.total;
    const t: RuleType = total ?? (declaredTotal === 'currency' || declaredTotal === 'number' ? declaredTotal : 'number');
    const derived: RuleType = { record: { total: t, lines: { list: { record: { index: 'number', amount: t, skipped: 'boolean' } } } } };
    if (!(declaredTotal === 'currency' || declaredTotal === 'number') || !isAssignableType(derived, out)) {
      problems.push(err('type_mismatch', 'A term list outputs {total, lines}; the declared output does not match (total is currency or number; lines are {index, amount, skipped}).', '/output/type'));
    }
  } else problems.push(err('type_mismatch', 'A term list outputs {total, lines}, or the shorthand "currency" (its total).', '/output/type'));
  return problems;
}

export function validateRule(def: RuleDefinition, opts: ValidateOptions = {}): Problem[] {
  const parsed = RuleDefinitionSchema.safeParse(def);
  if (!parsed.success) {
    return parsed.error.issues.slice(0, MAX_PROBLEMS).map((i) => err('invalid_definition', i.message, i.path.length === 0 ? '' : `/${i.path.map((s) => pointer(String(s))).join('/')}`));
  }
  const problems: Problem[] = [];
  // Counts first: nothing below walks a table or a list that is over its limit.
  const shape = shapeIssues(def);
  if (shape.length > 0) return shape.slice(0, MAX_PROBLEMS).map((i) => err(i.code, i.message, i.path));
  const env = envOf(def, opts);
  // Declared defaults and param values must be of their type.
  for (const [name, decl] of Object.entries(def.inputs)) {
    if (decl.default === undefined || decl.default === null) continue;
    try {
      coerceValue(decl.default, decl.type, LOGIC_LIMITS);
    } catch (e) {
      problems.push(err('invalid_definition', `The default of input "${name}" is not a ${describe(decl.type)}: ${(e as Error).message}`, `/inputs/${pointer(name)}/default`));
    }
  }
  for (const [name, decl] of Object.entries(def.params)) {
    try {
      coerceValue(decl.value, decl.type, LOGIC_LIMITS);
    } catch (e) {
      problems.push(err('invalid_definition', `The value of param "${name}" is not a ${describe(decl.type)}: ${(e as Error).message}`, `/params/${pointer(name)}/value`));
    }
  }
  if (def.kind === 'code') {
    // The source is run as `(<source>\n)(input, params, h)`, so it must be one function expression (spec §5.5).
    const shape = isFunctionExpression(def.body.source) ? [] : [err('invalid_definition', 'The code must be a function expression, such as (input, params, h) => output.', '/body/source')];
    return [...shape, ...problems, ...callGraphIfAny(def, opts)];
  }
  // Every expression: size, operators, strict-mode shape.
  let walkable = true;
  for (const { expr, path } of expressionsOf(def)) {
    const size = sizeProblem(expr);
    if (size) {
      problems.push(err('limit', size.message, path));
      walkable = false;
      continue;
    }
    for (const u of unknownOps(expr, path)) problems.push(err('unknown_logic_op', `Unknown operator "${u.op}".`, u.path));
    problems.push(...prefixed(validateExpr(expr, { mode: 'strict' }), path));
  }
  if (!walkable) return problems;
  if (def.kind === 'expression') {
    const r = typeOf(def.body, env, '');
    problems.push(...r.problems);
    if (r.problems.length === 0 && !fits(def.body, r.type, def.output.type)) {
      problems.push(err('type_mismatch', `The body gives ${describe(r.type)} but the rule's output is ${describe(def.output.type)}.`, '/output/type'));
    }
  } else if (def.kind === 'decision_table') problems.push(...checkDecisionTable(def, env, opts));
  else problems.push(...checkTermList(def, env));
  problems.push(...callGraphIfAny(def, opts));
  return problems;
}

function callGraphIfAny(def: RuleDefinition, opts: ValidateOptions): Problem[] {
  return opts.rules && def.kind !== 'code' ? callGraphProblems(def, opts.rules, opts.key, opts.asOf ?? '9999-12-31') : [];
}
