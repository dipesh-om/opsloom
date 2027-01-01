// The formula as text (pure: imported by the editor and `node --test`). Wraps `parseExpr`, `printExpr` and `inferType`
// with the rule's param scope, so a name that is a param prints and parses as `{param}` and any other as `{var}`.
import { inferType, parseExpr, printExpr, type TypeEnv } from "@wb/logic";
import type { Problem, RuleInputDecl, RuleParamDecl } from "@wb/types";

export type Marker = { line: number; column: number; offset: number; message: string };
export type FormulaParse = { ok: true; expr: unknown } | { ok: false; marker: Marker };

type Params = Record<string, RuleParamDecl>;
type Inputs = Record<string, RuleInputDecl>;

const scopeOf = (params: Params) => ({ params: Object.keys(params) });

/** The text of a body; no body is empty text. */
export function textOfBody(expr: unknown, params: Params): string {
  return expr === null || expr === undefined ? "" : printExpr(expr, scopeOf(params));
}

/** Text to the JSON expression, or a marker at the error's line and column (both 1-based). Empty text is no formula (null). */
export function parseFormula(text: string, params: Params): FormulaParse {
  if (text.trim() === "") return { ok: true, expr: null };
  const r = parseExpr(text, scopeOf(params));
  if (r.ok) return { ok: true, expr: r.expr };
  const { line, column, offset, message } = r.error;
  return { ok: false, marker: { line, column, offset, message } };
}

export function typeEnvOf(inputs: Inputs, params: Params): TypeEnv {
  const env: TypeEnv["inputs"] = { as_of: "date" };
  for (const [name, decl] of Object.entries(inputs)) env[name] = decl.type;
  return { inputs: env, params };
}

/** Type problems of an expression, shown under the field. */
export function formulaProblems(expr: unknown, inputs: Inputs, params: Params): Problem[] {
  if (expr === null || expr === undefined) return [];
  return inferType(expr, typeEnvOf(inputs, params)).problems;
}

/** The fields the condition rows offer: inputs, `as_of` and params (a param is read as `var` by the rows, so these are names the text also accepts). */
export function conditionFields(inputs: Inputs, params: Params): { path: string; label: string }[] {
  return [
    ...Object.keys(inputs).map((k) => ({ path: k, label: k })),
    { path: "as_of", label: "as_of" },
    ...Object.keys(params).map((k) => ({ path: k, label: `${k} (param)` })),
  ];
}

/** Renames `{param: p}` to `{var: p}` (for the rows, which only know paths) or back; only names in `params` change. */
export function swapParamRefs(expr: unknown, params: Params, to: "var" | "param"): unknown {
  const from = to === "var" ? "param" : "var";
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v === null || typeof v !== "object") return v;
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && keys[0] === from && typeof o[from] === "string" && Object.hasOwn(params, o[from] as string)) return { [to]: o[from] };
    return Object.fromEntries(keys.map((k) => [k, walk(o[k])]));
  };
  return walk(expr);
}

/** A key of the param names (sorted), to notice when the names the text parses against change. */
export function paramsKey(params: Params): string {
  return JSON.stringify(Object.keys(params).sort());
}

/** `ConditionEditor` emits `{"!!": x}` and `{length: x}`; the logic wants array args (`{"!!": [x]}`), so printing and parsing round trip. */
export function normalizeRowsBody(expr: unknown): unknown {
  if (Array.isArray(expr)) return expr.map(normalizeRowsBody);
  if (expr === null || typeof expr !== "object") return expr;
  const o = expr as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(o).map(([k, v]) => [k, (k === "!!" || k === "length") && !Array.isArray(v) ? [normalizeRowsBody(v)] : normalizeRowsBody(v)]),
  );
}
