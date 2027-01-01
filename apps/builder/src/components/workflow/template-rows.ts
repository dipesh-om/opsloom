// `name → value` rows for the free-form maps of initiators and emitters: an initiator's input mapping, an event's payload
// mapping, a webhook's headers, a create_row / update_row column mapping. The text of a row is a literal or a template
// (`{{payload.x}}`, `$.payload.x`); the server renders it. A value whose text is unchanged keeps its original JSON type
// (a number stays a number), and a literal typed for a column is read by that column's type (`parseLiteral`).
import { parseLiteral } from "./effects-form.ts";
import { textOfInput } from "./pipeline-forms.ts";

export type KvRow = { key: string; text: string };

/** The rows of a saved map. Non-string values show as JSON. */
export const rowsOfRecord = (rec: Record<string, unknown> | undefined | null): KvRow[] => Object.entries(rec ?? {}).map(([key, v]) => ({ key, text: textOfInput(v) }));

export type RecordOpts = {
  /** Column type by key: a literal is read by it (`parseLiteral`). */
  types?: Record<string, string>;
  /** An empty text is refused (default: yes); headers may be empty. */
  requireText?: boolean;
  /** Message for a row that has a value but no name. */
  nameMessage?: string;
};

/**
 * Rows → the record and one message per row index: a value without a name, a repeated name, an empty value or a literal
 * that does not fit its column's type. A row with neither name nor value is ignored.
 */
export function recordFromRows(orig: Record<string, unknown>, rows: KvRow[], opts: RecordOpts = {}): { value: Record<string, unknown>; errors: Record<number, string> } {
  const value: Record<string, unknown> = {};
  const errors: Record<number, string> = {};
  const requireText = opts.requireText ?? true;
  rows.forEach((r, n) => {
    const key = r.key.trim();
    if (key === "" && r.text === "") return;
    if (key === "") errors[n] = opts.nameMessage ?? "Enter the name";
    else if (Object.prototype.hasOwnProperty.call(value, key)) errors[n] = "This name is used twice";
    else if (requireText && r.text === "") errors[n] = "Enter a value or a template";
    else {
      const kept = Object.prototype.hasOwnProperty.call(orig, key) ? orig[key] : undefined;
      if (kept !== undefined && typeof kept !== "string" && textOfInput(kept) === r.text) value[key] = kept;
      else if (kept !== undefined && typeof kept !== "string" && sameJsonType(r.text, kept)) value[key] = JSON.parse(r.text) as unknown;
      else if (opts.types?.[key] !== undefined) {
        const p = parseLiteral(r.text, opts.types[key]);
        if (p.ok) Object.defineProperty(value, key, { value: p.value, enumerable: true, writable: true, configurable: true });
        else errors[n] = p.error;
      } else Object.defineProperty(value, key, { value: r.text, enumerable: true, writable: true, configurable: true });
    }
  });
  return { value, errors };
}

const kindOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
/** True when `text` is valid JSON of the same kind (number, boolean, array, object, null) as `orig`: an edited number stays a number. */
function sameJsonType(text: string, orig: unknown): boolean {
  try {
    return kindOf(JSON.parse(text)) === kindOf(orig);
  } catch {
    return false;
  }
}

/** JSON with object keys sorted, so two equal values compare equal however the server ordered their keys. */
export function stableJson(v: unknown): string {
  const sort = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sort);
    if (typeof x === "object" && x !== null) return Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort((x as Record<string, unknown>)[k])]));
    return x;
  };
  return JSON.stringify(sort(v));
}

/** A copy of `o` without `key`. */
export const without = (o: Record<string, unknown>, key: string): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));
