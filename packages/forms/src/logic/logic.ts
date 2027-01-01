// The JSONLogic subset and {{path}} templates used by forms, checks and integrations: the single
// implementation (no SQL mirror). Value semantics follow jsonb (text forms, `#>` paths, numeric round).

import { evaluate, LOGIC_OPERATORS_V2 } from "@wb/logic/eval";

type JsonType = "null" | "string" | "number" | "boolean" | "array" | "object";

function jsonType(v: unknown): JsonType {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return "array";
  const t = typeof v;
  if (t === "string" || t === "number" || t === "boolean") return t;
  return "object";
}

// A value's text form, like jsonb's `#>> '{}'`: null/undefined
// have no text form (null), scalars stringify plainly, everything else falls
// back to its JSON text.
export function toText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

// resolvePath: a dot path into a JSON document ('' or '$' means the root itself; a leading '$.' is stripped). Missing
// segments resolve to undefined, like jsonb's `#>` returning NULL rather than raising. Array indexes follow `#>` too
// (optional leading spaces and sign, a negative index counts from the end, anything else misses), and only own
// properties resolve. This is the v1 reader, kept for templates, prefill and http render: only the expression
// evaluator's `var` follows the D1 legacy mode (a text's characters and length), so `{{s.length}}` stays empty.
const ARRAY_INDEX = /^ *[+-]?[0-9]+$/;
export function resolvePath(root: unknown, path: string): unknown {
  const trimmed = (path ?? "").trim();
  if (trimmed === "" || trimmed === "$") return root;
  const stripped = trimmed.replace(/^\$\./, "");
  let cur: unknown = root;
  for (const seg of stripped.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      if (!ARRAY_INDEX.test(seg)) return undefined;
      let idx = parseInt(seg, 10);
      if (idx < 0) idx += cur.length;
      if (idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return cur;
}

// truthy: JSONLogic truthiness.
export function truthy(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return v !== "";
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && v !== undefined && typeof v === "object") return true;
  return false;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// looseEq: deep-equal, or (for two scalars) equal as text — so
// `"10" == 10` is true, matching Postgres's `a #>> '{}' = b #>> '{}'` branch.
export function looseEq(a: unknown, b: unknown): boolean {
  const an = a === undefined ? null : a;
  const bn = b === undefined ? null : b;
  if (deepEqual(an, bn)) return true;
  const at = jsonType(an);
  const bt = jsonType(bn);
  const scalar = new Set<JsonType>(["string", "number", "boolean"]);
  if (scalar.has(at) && scalar.has(bt)) {
    return toText(an) === toText(bn);
  }
  return false;
}

// compare: numeric-aware when both sides look like numbers, else a
// plain text compare; null when either side has no text form.
export function compare(a: unknown, b: unknown): number | null {
  const x = toText(a);
  const y = toText(b);
  if (x === null || y === null) return null;
  const numeric = /^-?\d+(\.\d+)?$/;
  if (numeric.test(x) && numeric.test(y)) {
    const diff = Number(x) - Number(y);
    return diff > 0 ? 1 : diff < 0 ? -1 : 0;
  }
  return x < y ? -1 : x > y ? 1 : 0;
}

// toNum: numbers as is (finite only), numeric-looking strings
// (space-trimmed), booleans 1/0; anything else is not a number (null).
export function toNum(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const t = v.replace(/^ +| +$/g, "");
    return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
  }
  if (typeof v === "boolean") return v ? 1 : 0;
  return null;
}

// Postgres round(numeric, places): half away from zero, on the decimal text so
// 1.005 rounds to 1.01 like numeric does. places is clamped to -10..10.
export function roundHalfAway(x: number, places: number): number {
  const p = Math.max(-10, Math.min(10, Math.trunc(places)));
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  if (String(ax).includes("e")) return (sign * Math.round(ax * 10 ** p)) / 10 ** p;
  const shifted = Math.round(Number(`${ax}e${p}`));
  const out = sign * Number(`${shifted}e${-p}`);
  return out === 0 ? 0 : out;
}

// Operators `rule` and `param` exist in @wb/logic but not on the forms and workflow paths (they need a rule source and
// params): they stay unknown here, as before.
const DENIED_OPS = ["rule", "param"] as const;

// Operators evalLogic supports (definitions using others are rejected): the superset allowlist of @wb/logic, without
// `rule` and `param`.
export const LOGIC_OPERATORS: readonly string[] = LOGIC_OPERATORS_V2.filter((o) => !(DENIED_OPS as readonly string[]).includes(o));

// The operators before the switch to @wb/logic (json-logic-js plus the access-scope rewrite supports these): what a
// transition access condition, evaluated by evalScope at request time, may still use.
export const SCOPE_LOGIC_OPERATORS: readonly string[] = Object.freeze([
  "var", "==", "===", "!=", "!==", ">", ">=", "<", "<=", "and", "or", "!", "!!", "in", "if",
  "+", "-", "*", "/", "%", "min", "max", "round", "cat", "substr", "length",
]);

// Legacy mode must not newly return null where the old code computed a value: no text, list or depth caps (the
// old evaluator had none). The operation budget stays, and so does a generous 64 MiB cap on a built value.
const NO_CAPS = {
  textBytes: Infinity,
  listItems: Infinity,
  outputBytes: 64 * 1024 * 1024, // finite: `reduce` can double a shared value, and finish() copies the result
  depth: Infinity,
  nodes: Infinity,
} as const;

// evalLogic: @wb/logic in legacy mode (forgiving: a missing or non-numeric value is empty, x/0 is empty; exact
// decimals). An unsupported operator throws, as before.
export function evalLogic(rule: unknown, data: unknown): unknown {
  const r = evaluate(rule, data, { mode: "legacy", limits: NO_CAPS, denyOps: DENIED_OPS });
  const unsupported = r.errors.find((e) => e.message.startsWith("Unsupported rule operator"));
  if (unsupported) throw new Error(unsupported.message);
  return r.value;
}

// passes: a missing/null rule always passes.
export function passes(rule: unknown, data: unknown): boolean {
  if (rule === null || rule === undefined) return true;
  return truthy(evalLogic(rule, data));
}

// renderText: replaces every {{path}} token with that path's text
// form (resolved against root), or '' when missing.
/** The one `{{path}}` token pattern: renderText and every check of a template (the email publish check) must use this, never their own. */
export const TEMPLATE_TOKEN = /(\{\{\s*([A-Za-z0-9_.$]+)\s*\}\})/g;

export function renderText(tpl: string, root: unknown): string {
  return tpl.replace(new RegExp(TEMPLATE_TOKEN), (_match, _whole, path: string) => {
    // the server's option-label snapshot is external text kept for display only: no template (notification, title, email) renders it
    if (path.split(".").includes("__labels")) return "";
    const v = resolvePath(root, path);
    return toText(v) ?? "";
  });
}
