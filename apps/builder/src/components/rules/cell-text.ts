// A decision-table cell as text (pure: imported by the editor and `node --test`): `>= 2000`, `< 5000`, `2000..4999.99`,
// `in (a, b)`, `empty`, `-` (any) and operands that are expressions. Operands go through `parseExpr` and `printExpr`, so a
// name in `params` is `{param}` and any other name is `{var}`. No operator means "equals".
import { parseExpr, printExpr } from "@wb/logic";
import type { CellTest } from "@wb/types";

export type CellParse = { ok: true; test: CellTest | null } | { ok: false; message: string };
export type ValueParse = { ok: true; expr: unknown } | { ok: false; message: string };

const scope = (params: readonly string[]) => ({ params: [...params] });

function operand(text: string, params: readonly string[]): ValueParse {
  const t = text.trim();
  if (t === "") return { ok: false, message: "A value is missing." };
  const r = parseExpr(t, scope(params));
  return r.ok ? { ok: true, expr: r.expr } : { ok: false, message: r.error.message };
}

/** An output cell or an input header: an expression; empty text is null (no value). */
export function parseValue(text: string, params: readonly string[]): ValueParse {
  return text.trim() === "" ? { ok: true, expr: null } : operand(text, params);
}

export function printValue(expr: unknown, params: readonly string[]): string {
  return expr === null || expr === undefined ? "" : printExpr(expr, scope(params));
}

/** The index of the first `..` outside quotes and brackets, or -1. */
function rangeAt(t: string): number {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "." && t[i + 1] === "." && depth === 0) return i;
  }
  return -1;
}

const COMPARISONS: [string, keyof Pick<Record<string, 0>, string>][] = [
  [">=", ">="], ["≥", ">="], ["<=", "<="], ["≤", "<="], ["!=", "!="], ["≠", "!="], ["==", "=="], ["=", "=="], [">", ">"], ["<", "<"],
];

export function parseCell(text: string, params: readonly string[]): CellParse {
  const t = text.trim();
  if (t === "" || t === "-") return { ok: true, test: null };
  if (t === "empty") return { ok: true, test: { empty: [] } };
  for (const [prefix, op] of COMPARISONS) {
    if (!t.startsWith(prefix)) continue;
    const r = operand(t.slice(prefix.length), params);
    return r.ok ? { ok: true, test: { [op]: [r.expr] } as CellTest } : r;
  }
  if (/^in(\s+\S|[(\[])/.test(t)) {
    const body = t.replace(/^in\s*/, "");
    const inner = body.startsWith("(") ? (body.endsWith(")") ? `[${body.slice(1, -1)}]` : body) : body;
    const r = operand(inner, params);
    if (!r.ok) return r;
    return { ok: true, test: { in: [r.expr] } };
  }
  const at = rangeAt(t);
  if (at >= 0) {
    const lo = operand(t.slice(0, at), params);
    if (!lo.ok) return lo;
    const hi = operand(t.slice(at + 2), params);
    if (!hi.ok) return hi;
    return { ok: true, test: { between: [lo.expr, hi.expr] } };
  }
  const r = operand(t, params);
  return r.ok ? { ok: true, test: { "==": [r.expr] } } : r;
}

const raw = (x: unknown): string => {
  try {
    return JSON.stringify(x) ?? String(x);
  } catch {
    return String(x);
  }
};
const CMP = new Set(["==", "!=", "<", "<=", ">", ">="]);

/** Total: a shape that is not a cell test prints as its raw JSON, so a malformed draft can still be shown and repaired. */
export function printCell(test: CellTest | null, params: readonly string[]): string {
  if (test === null || test === undefined) return "-";
  try {
    if (typeof test !== "object" || Array.isArray(test)) return raw(test);
    const p = (x: unknown) => printExpr(x, scope(params));
    const t = test as Record<string, unknown>;
    if ("empty" in t) return "empty";
    if ("between" in t) {
      const b = t.between;
      return Array.isArray(b) && b.length === 2 ? `${p(b[0])}..${p(b[1])}` : raw(test);
    }
    if ("in" in t) {
      const a = t.in;
      if (!Array.isArray(a) || a.length < 1) return raw(test);
      const list = a[0];
      return Array.isArray(list) ? `in (${list.map(p).join(", ")})` : `in ${p(list)}`;
    }
    const keys = Object.keys(t);
    const op = keys[0];
    if (keys.length !== 1 || !CMP.has(op)) return raw(test);
    const a = t[op];
    if (!Array.isArray(a) || a.length !== 1) return raw(test);
    return `${op === "==" ? "=" : op} ${p(a[0])}`;
  } catch {
    return raw(test);
  }
}
