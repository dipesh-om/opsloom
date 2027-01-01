// Templates and JSONPath shared by form actions, verification fields, API-sourced options and the
// integrations executor. The service re-renders a verification field's input templates from the
// submitted values with the same renderInputs and compares the result (deep equality) with the inputs
// the call was made with.
import { renderText, resolvePath } from "./logic.ts";

const EXACT_TOKEN = /^\{\{\s*([A-Za-z0-9_.$]+)\s*\}\}$/;

/**
 * Renders a template value against a root document:
 * - a string that is exactly `{{path}}` keeps the value's JSON type (missing → null);
 * - a string with `{{path}}` tokens in other text interpolates their text forms (missing → "");
 * - objects and arrays are rendered recursively; anything else is returned as is.
 */
export function renderInputs(templates: unknown, root: unknown): unknown {
  if (typeof templates === "string") {
    const m = EXACT_TOKEN.exec(templates);
    if (m) {
      const v = resolvePath(root, m[1]);
      return v === undefined ? null : v;
    }
    if (templates.includes("{{")) return renderText(templates, root);
    return templates;
  }
  if (Array.isArray(templates)) return templates.map((t) => renderInputs(t, root));
  if (templates !== null && typeof templates === "object") {
    const out: Record<string, unknown> = {};
    // own property: a `__proto__` key stays data (as in jsonb) instead of setting the prototype
    for (const [k, v] of Object.entries(templates as Record<string, unknown>)) Object.defineProperty(out, k, { value: renderInputs(v, root), enumerable: true, writable: true, configurable: true });
    return out;
  }
  return templates === undefined ? null : templates;
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*/;
const LOOSE_KEY = /^[^.[\]]+/;
const CANONICAL_INDEX = /^(0|[1-9][0-9]*)$/;

/**
 * The one JSONPath parser (inflow records, mappings, form actions, integration output): `$`, `.key`, `[0]`,
 * `["quoted"]` (escapes `\"` and `\\`). Returns the segments, or null for anything unsupported. Lenient (forms, the
 * default) also accepts a missing `$`, `'single quotes'` and any `.key` text without `.`/`[`/`]`; `strict` (inflow)
 * requires the `$` and identifier keys.
 */
export function parseJsonPath(path: string, strict = false): string[] | null {
  if (typeof path !== "string") return null;
  let p = strict ? path : path.trim();
  if (!strict && (p === "" || p === "$")) return [];
  if (p.startsWith("$")) p = p.slice(1);
  else if (strict) return null;
  else p = `.${p}`; // "a.b" is accepted as "$.a.b"
  const out: string[] = [];
  let i = 0;
  while (i < p.length) {
    if (p[i] === ".") {
      const m = (strict ? IDENT : LOOSE_KEY).exec(p.slice(i + 1));
      if (!m) return null;
      out.push(m[0]);
      i += 1 + m[0].length;
    } else if (p[i] === "[") {
      const q = p[i + 1];
      if (q === '"' || (!strict && q === "'")) {
        let j = i + 2;
        let seg = "";
        for (;;) {
          if (j >= p.length) return null;
          const c = p[j];
          const e = p[j + 1];
          if (c === "\\" && q === '"' && (e === '"' || e === "\\")) {
            seg += e;
            j += 2;
          } else if (c === q) {
            break;
          } else if (c === "\\" && q === '"' && strict) {
            return null;
          } else {
            seg += c;
            j += 1;
          }
        }
        if (p[j + 1] !== "]") return null;
        out.push(seg);
        i = j + 2;
      } else {
        const m = /^\[(\d+)\]/.exec(p.slice(i));
        if (!m) return null;
        out.push(Number.isSafeInteger(Number(m[1])) ? String(Number(m[1])) : m[1]); // "007" reads index 7; a huge key stays as written
        i += m[0].length;
      }
    } else {
      return null;
    }
  }
  return out;
}

/**
 * The value at `segments`: own properties only (`__proto__`, `constructor` and `toString` never reach the prototype
 * chain), arrays by canonical index only (not `length` or methods). `undefined` when any segment is absent.
 */
export function readJsonSegments(source: unknown, segments: readonly string[]): unknown {
  let cur = source;
  for (const key of segments) {
    if (cur === null || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      if (!CANONICAL_INDEX.test(key)) return undefined;
      const n = Number(key);
      cur = n < cur.length ? cur[n] : undefined;
    } else {
      cur = Object.hasOwn(cur, key) ? (cur as Record<string, unknown>)[key] : undefined;
    }
    if (cur === undefined) return undefined;
  }
  return cur;
}

/**
 * A tiny JSONPath getter: `$`, `$.a.b`, `$.items[0].name`, `$['odd key']`. Missing segments (or a
 * malformed path) give undefined. A path without the leading `$` is read as `$.<path>`.
 */
export function getJsonPath(source: unknown, path: string): unknown {
  const segments = parseJsonPath(path ?? "");
  return segments === null ? undefined : readJsonSegments(source, segments);
}

/** Whether a JSONPath is well-formed (for builder-side validation). */
export function isJsonPath(path: string): boolean {
  return parseJsonPath(path ?? "") !== null;
}

/**
 * Applies a `{ "<name>": "$.path" }` mapping to a source document. An empty (or missing) mapping
 * passes the whole source through — the operation `output_mapping` rule (spec §5.1). Missing paths
 * map to null.
 */
export function mapOutput(source: unknown, mapping: Record<string, string> | null | undefined): unknown {
  if (!mapping || Object.keys(mapping).length === 0) return source ?? null;
  const out: Record<string, unknown> = {};
  for (const [name, path] of Object.entries(mapping)) {
    const v = getJsonPath(source, path);
    out[name] = v === undefined ? null : v;
  }
  return out;
}

/**
 * Form-action / verification `map`: `{ "<form key>": "$.path into the output" }` → the values to set.
 * Paths that don't resolve are left out (the field keeps its value).
 */
export function pickMapped(source: unknown, map: Record<string, string> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, path] of Object.entries(map ?? {})) {
    const v = getJsonPath(source, path);
    if (v !== undefined) out[key] = v;
  }
  return out;
}
