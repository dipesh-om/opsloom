// Typed member/invitation attribute values (AttributeDefinitionDTO): validation, the payload built from a form, and
// display text. Pure (imported by `node --test`). Values are only ever rendered as React text.
import type { AttributeDefinitionDTO } from "@wb/types";
import { labelOfId, type RowLabels } from "./attribute-sources.ts";
import { isRecord } from "@wb/types";

export type AttributeValues = Record<string, unknown>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const optionValues = (def: AttributeDefinitionDTO) => new Set((def.options ?? []).map((o) => o.value));

/** Whether `value` is a legal value for the definition (null = fine). Unset values are never checked. */
export function attributeProblem(def: AttributeDefinitionDTO, value: unknown): string | null {
  switch (def.type) {
    case "text":
      return typeof value === "string" ? null : "Enter text";
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : "Enter a number";
    case "boolean":
      return typeof value === "boolean" ? null : "Choose yes or no";
    case "date":
      return typeof value === "string" && DATE_RE.test(value) && !Number.isNaN(Date.parse(value)) ? null : "Enter a date";
    case "select":
      if (def.source) return typeof value === "string" && UUID_RE.test(value) ? null : "Choose a record";
      return typeof value === "string" && optionValues(def).has(value) ? null : "Choose one of the options";
    case "multi_select": {
      if (def.source) return Array.isArray(value) && value.every((v) => typeof v === "string" && UUID_RE.test(v)) ? null : "Choose records";
      const ok = optionValues(def);
      return Array.isArray(value) && value.every((v) => typeof v === "string" && ok.has(v)) ? null : "Choose from the options";
    }
    case "member":
      return typeof value === "string" && UUID_RE.test(value) ? null : "Choose a member";
  }
}

const isUnset = (v: unknown) =>
  v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0) || (typeof v === "number" && Number.isNaN(v));

/** A value as it would be sent: unset (undefined) for empty or whitespace-only text, trimmed text otherwise. */
const normalized = (v: unknown): unknown => (isUnset(v) ? undefined : typeof v === "string" ? v.trim() : v);

/**
 * The attributes to send: every defined attribute the form has set (empty and whitespace-only ones are left out).
 * Keys without a definition are never sent: the server rejects unknown keys, so they are dropped.
 */
export function buildAttributes(defs: readonly AttributeDefinitionDTO[], values: AttributeValues): AttributeValues {
  const out: AttributeValues = {};
  for (const d of defs) {
    const v = normalized(values[d.key]);
    if (v !== undefined) out[d.key] = v;
  }
  return out;
}

/** The keys (of the definitions) whose value in `draft` differs from `base`. */
export function changedAttributeKeys(defs: readonly AttributeDefinitionDTO[], base: AttributeValues, draft: AttributeValues): string[] {
  return defs.filter((d) => !sameAttributes({ v: normalized(base[d.key]) ?? null }, { v: normalized(draft[d.key]) ?? null })).map((d) => d.key);
}

/**
 * The `attributes` for a member PATCH (the server replaces the whole object): the freshly saved defined values with
 * the user's changed keys applied. undefined when the user changed none, so attributes are then not sent at all.
 */
export function attributesPatch(defs: readonly AttributeDefinitionDTO[], saved: AttributeValues, base: AttributeValues, draft: AttributeValues): AttributeValues | undefined {
  const changed = changedAttributeKeys(defs, base, draft);
  if (changed.length === 0) return undefined;
  const merged: AttributeValues = { ...saved };
  for (const k of changed) merged[k] = draft[k];
  return buildAttributes(defs, merged);
}

/** `draft` with every attribute the user has not touched (equal to `oldBase`) re-seeded from `newBase`. */
export function rebaseAttributes(oldBase: AttributeValues, draft: AttributeValues, newBase: AttributeValues): AttributeValues {
  const out: AttributeValues = {};
  for (const k of new Set([...Object.keys(oldBase), ...Object.keys(draft), ...Object.keys(newBase)])) {
    const untouched = sameAttributes({ v: normalized(oldBase[k]) ?? null }, { v: normalized(draft[k]) ?? null });
    const v = untouched ? newBase[k] : draft[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** The stored attributes that no definition covers. */
export function unknownAttributes(defs: readonly AttributeDefinitionDTO[], stored: AttributeValues): AttributeValues {
  const known = new Set(defs.map((d) => d.key));
  return Object.fromEntries(Object.entries(stored).filter(([k]) => !known.has(k)));
}

/**
 * Display text for a value (option labels for selects). A table-sourced value is a row id: it shows the row's label from
 * `labels`, "Unknown (archived, removed or not visible to you)" when that table has loaded and lacks the id, and "..." while `labels` is
 * undefined (not loaded). The raw id is never the text.
 */
export function formatAttribute(def: AttributeDefinitionDTO | undefined, value: unknown, labels?: RowLabels): string {
  if (def?.source) {
    const one = (v: unknown) => (labels === undefined ? "..." : labelOfId(labels, String(v)).text);
    return Array.isArray(value) ? value.map(one).join(", ") : one(value);
  }
  const label = (v: unknown) => def?.options?.find((o) => o.value === v)?.label ?? String(v);
  if (def?.type === "boolean") return value === true ? "Yes" : value === false ? "No" : String(value);
  if (Array.isArray(value)) return value.map(label).join(", ");
  if (isRecord(value)) return JSON.stringify(value);
  return label(value);
}

export const DEFS_LOADING = "\u2026";
export const DEFS_UNAVAILABLE = "unavailable";

/**
 * The text for one attribute value when the definitions may not be loaded: without them a value cannot be told from a
 * table-sourced row id, so nothing is printed raw ("…" while loading, "unavailable" if the definitions failed).
 */
export function displayAttribute(defs: readonly AttributeDefinitionDTO[] | undefined, defsFailed: boolean, key: string, value: unknown, labels?: RowLabels): string {
  if (defs === undefined) return defsFailed ? DEFS_UNAVAILABLE : DEFS_LOADING;
  return formatAttribute(defs.find((d) => d.key === key), value, labels);
}

/** The searchable text of one attribute ("Label value"); empty while the definitions are not available. */
export function attributeSearchText(defs: readonly AttributeDefinitionDTO[] | undefined, key: string, value: unknown, labels?: RowLabels): string {
  if (defs === undefined) return "";
  const def = defs.find((d) => d.key === key);
  return `${def?.label ?? key} ${formatAttribute(def, value, labels)}`;
}

const stable = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(stable) : isRecord(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, stable(x)])) : v;

/** Deep equality of two attribute maps, ignoring key order. */
export function sameAttributes(a: AttributeValues, b: AttributeValues): boolean {
  return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
}

/**
 * The per-attribute messages of a `bad_attributes` refusal. The shape of its `details` is not frozen, so this reads
 * `{errors: {key: message}}`, `{attributes|keys: [key]}` and `{issues: [{path, message}]}`; anything else is ignored.
 */
export function attributeErrorsFrom(details: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(details)) return out;
  if (isRecord(details.errors)) {
    for (const [k, v] of Object.entries(details.errors)) if (typeof v === "string") out[k] = v;
  }
  for (const list of [details.attributes, details.keys]) {
    if (Array.isArray(list)) for (const k of list) if (typeof k === "string") out[k] ??= "Not accepted";
  }
  if (Array.isArray(details.issues)) {
    for (const i of details.issues) {
      if (isRecord(i) && typeof i.path === "string" && typeof i.message === "string") out[i.path] ??= i.message;
    }
  }
  return out;
}
