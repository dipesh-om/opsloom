// API-sourced options (spec §2.13.5): the one place the inputs of an options call are rendered and the items of its output are read.
// The browser picker and the server re-check (CE-O7) both use these, so a value the picker offers is a value the server accepts.
import { getJsonPath, renderInputs } from "./templates.ts";
import type { OptionsSource } from "./types.ts";

/** The inputs an action / verification sends: templates rendered against the overlaid form scope. */
export function renderCallInputs(templates: unknown, scope: unknown): Record<string, unknown> {
  const rendered = renderInputs(templates ?? {}, scope);
  return rendered && typeof rendered === "object" && !Array.isArray(rendered) ? (rendered as Record<string, unknown>) : {};
}

/**
 * The inputs of an options call: the rendered templates plus, when the source names a `search_input` and the user has
 * typed something, that text. An empty search leaves the key out (a `null` fails the operation's text input check).
 */
export function sourcedInputs(templates: unknown, scope: unknown, searchInput: string | undefined, search: string): Record<string, unknown> {
  const inputs = renderCallInputs(templates, scope);
  const text = search.trim();
  if (searchInput && text) inputs[searchInput] = text;
  return inputs;
}

export type SourcedOption = { value: string | number; label: string };

/** Options from an options_source output: items at items_path, each item's value/label paths. */
export function sourcedOptions(src: OptionsSource, output: unknown): SourcedOption[] {
  const items = getJsonPath(output, src.items_path || "$");
  if (!Array.isArray(items)) return [];
  const out: SourcedOption[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const rawValue = src.value_path ? getJsonPath(item, src.value_path) : item && typeof item === "object" ? (item as Record<string, unknown>).value ?? (item as Record<string, unknown>).id : item;
    if (typeof rawValue !== "string" && typeof rawValue !== "number") continue;
    const k = String(rawValue);
    if (seen.has(k)) continue;
    seen.add(k);
    const rawLabel = src.label_path
      ? getJsonPath(item, src.label_path)
      : item && typeof item === "object"
        ? ((item as Record<string, unknown>).label ?? (item as Record<string, unknown>).name)
        : undefined;
    out.push({ value: rawValue, label: rawLabel === undefined || rawLabel === null ? k : String(rawLabel) });
  }
  return out;
}


/** Key of the label snapshot in a run's input/context. Reserved: only the server writes it, a client value under it is dropped. */
export const OPTION_LABELS_KEY = "__labels";
/** Longest stored option label (UTF-16 units). */
export const MAX_OPTION_LABEL = 200;

/**
 * An option label is external data: trimmed, control and bidi-direction characters (C0, DEL, C1, U+200E/F, U+2028-202E, U+2066-2069) removed, at most 200 characters.
 * Rendered as text by the UI, never as markup, never interpreted by rules or reports.
 */
export function scrubOptionLabel(label: string): string {
  // eslint-disable-next-line no-control-regex
  return label.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "").trim().slice(0, MAX_OPTION_LABEL).trim();
}

/** One stored (value, label) pair of an API-sourced option; `v` is the value as text. */
export type OptionLabelEntry = { v: string; l: string };

/**
 * The snapshot a run keeps under `__labels`: per field path the (value, label) pairs of the values that passed the server check
 * (a select: one pair; a multiselect: one per value, in order). `values` is the validated form output, `labels` its `optionLabels`.
 * A path whose value cannot be found (a dropped field) has no entry.
 */
export function optionLabelEntries(values: Record<string, unknown>, labels: Record<string, string | string[]> | undefined): Record<string, OptionLabelEntry[]> {
  const out: Record<string, OptionLabelEntry[]> = {};
  for (const [path, label] of Object.entries(labels ?? {})) {
    let cur: unknown = values;
    for (const seg of path.split(".")) {
      if (Array.isArray(cur)) cur = cur[Number(seg)];
      else if (cur !== null && typeof cur === "object") cur = Object.hasOwn(cur, seg) ? (cur as Record<string, unknown>)[seg] : undefined;
      else cur = undefined;
    }
    const vs = Array.isArray(cur) ? cur : [cur];
    const ls = Array.isArray(label) ? label : [label];
    if (vs.length !== ls.length || vs.some((v) => typeof v !== "string" && typeof v !== "number")) continue;
    // a value kept as stored (no call) has no label to snapshot: it is left out rather than recorded with an empty one
    const entries = vs.map((v, i) => ({ v: String(v), l: ls[i]! })).filter((e) => e.l !== "");
    if (entries.length > 0) out[path] = entries;
  }
  return out;
}

/**
 * The run's snapshot after a form submit: the entries the form just produced, plus the earlier entries of fields this form did
 * not submit. An earlier entry of a field this form did submit (`formKeys` = its top-level keys) is dropped when it has no fresh
 * entry (the value changed to a non-sourced one or was cleared), so a cleared-then-picked value is checked again. Anything in
 * `existing` that is not a list of {v, l} text pairs is ignored (the run's context is not trusted to be well formed).
 */
export function mergeOptionLabels(existing: unknown, fresh: Record<string, OptionLabelEntry[]>, formKeys: ReadonlySet<string>): Record<string, OptionLabelEntry[]> {
  const out: Record<string, OptionLabelEntry[]> = {};
  if (existing !== null && typeof existing === "object" && !Array.isArray(existing)) {
    for (const [path, list] of Object.entries(existing as Record<string, unknown>)) {
      if (formKeys.has(path.split(".")[0]!)) continue;
      if (Array.isArray(list) && list.every((e) => e && typeof e === "object" && typeof (e as OptionLabelEntry).v === "string" && typeof (e as OptionLabelEntry).l === "string")) out[path] = list as OptionLabelEntry[];
    }
  }
  return { ...out, ...fresh };
}
