// Pure form logic for the transition inspector's "In-commit effects" tab (spec §2.8.1 stage 5, 02 rev 5): effects that
// create or update rows, or fire another workflow's system-only transition, inside the transition's own commit. The
// server validates everything again (`effect_*` and `system_only_shape` problems from `/validate`); these functions
// build well-formed requests and say what is wrong with a draft before it is sent.
import { FOR_EACH_MAX, FOR_EACH_ROOT_NAMES, type CommitEffect, type Problem, type RowTarget, type TypeSchema } from "@wb/types";
import { parseFormula, textOfBody } from "../rules/expression-text.ts";

export const MAX_EFFECTS = 10;
export const MAX_EFFECTS_MESSAGE = `At most ${MAX_EFFECTS} in-commit effects`;
const EARLIER_EFFECT_MESSAGE = "Choose a row created by an earlier effect";
const NOT_SYSTEM_ONLY_HINT = "Mark it system-only first";
const PUBLISH_HINT = "Publish it first";

const KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;
const KEY_MESSAGE = "Use lowercase letters, digits and underscores, starting with a letter";

type Result<T, E> = { ok: true; value: T } | { ok: false; errors: E };
type ColumnLike = { key: string; label?: string; type?: string; unique?: boolean; isSystem?: boolean; deletedAt?: string | null; linkTableId?: string | null; statusWorkflowId?: string | null };
type TableLike = { id: string; columns: ColumnLike[] };

export type EffectKind = CommitEffect["kind"];
export type EffectDraft = {
  key: string;
  kind: EffectKind;
  /** Table id. */
  table: string;
  target?: RowTarget;
  values?: Record<string, unknown>;
  transitionKey?: string;
  /** `ledger_post` only: kept as it is (the builder does not edit it yet). */
  ledger?: CommitEffect["ledger"];
  condition?: CommitEffect["condition"] | null;
  /** `fire_transition`: the fired transition's input (kept as it is; the builder does not edit it yet). */
  input?: Record<string, unknown>;
  /** `for_each` only: the list (`transforms.<key>.<path>`), the item's name, the item cap, what a failing item does, and the one inner effect. */
  over?: string;
  as?: string;
  max?: number;
  onItemFailure?: "abort" | "skip";
  inner?: EffectDraft;
};

export type EffectCtx = {
  /** Every table the effects may name (unknown tables are not judged here: the server refuses them). */
  tables: TableLike[];
  /** Keys of the `create_row` effects before this one: the only rows an `{effect}` target may name. */
  priorKeys: string[];
  /** The transition's own table id, to check that a link column really links to the effect's table. */
  thisTable?: string;
  /** The earlier `create_row` effects with their tables: an `{effect}` target must name one of the same table as this effect. */
  priorCreates?: { key: string; table: string }[];
  /** Keys of the other effects of the transition (uniqueness). */
  takenKeys?: string[];
  /** This effect's position in the list; from the 11th on it is over the limit. */
  index?: number;
};

const live = (c: ColumnLike) => !c.deletedAt;
const isFilled = (v: unknown) => (typeof v === "string" ? v.trim() !== "" : v !== undefined && v !== null);

/** A draft effect → a `CommitEffect`, or a message per field (`key`, `table`, `target`, `values`, `transitionKey`, `list`). */
export function effectFrom(d: EffectDraft, ctx: EffectCtx): Result<CommitEffect, Record<string, string>> {
  const errors: Record<string, string> = {};
  const table = ctx.tables.find((t) => t.id === d.table);
  if (ctx.index !== undefined && ctx.index >= MAX_EFFECTS) errors.list = MAX_EFFECTS_MESSAGE;
  if (!KEY_RE.test(d.key)) errors.key = KEY_MESSAGE;
  else if (ctx.takenKeys?.includes(d.key)) errors.key = "Another effect has this key";
  if (d.kind === "ledger_post") {
    // a ledger post is authored through the API; the builder only carries it through a save unchanged
    if (Object.keys(errors).length > 0) return { ok: false, errors };
    return { ok: true, value: { key: d.key, kind: "ledger_post", table: "", ...(d.ledger ? { ledger: d.ledger } : {}), ...(d.condition !== undefined && d.condition !== null ? { condition: d.condition } : {}) } };
  }
  if (d.kind === "for_each") return forEachFrom(d, ctx, errors);
  if (d.table === "") errors.table = "Pick a table";

  const values = d.values && Object.keys(d.values).length > 0 ? d.values : undefined;
  if (d.kind === "fire_transition") {
    if (values) errors.values = "Firing a transition takes no values";
    if (!d.transitionKey) errors.transitionKey = "Pick a system-only transition";
  } else {
    if (!values) errors.values = "Set at least one value";
    else if (table) {
      const columns = table.columns.filter((c) => live(c) && !c.isSystem && c.type !== "code_sequence");
      const bad = Object.keys(values).find((k) => !columns.some((c) => c.key === k));
      if (bad !== undefined) errors.values = `Unknown column "${bad}"`;
    }
  }

  if (d.kind === "create_row") {
    if (d.target) errors.target = "A new row has no target";
  } else if (!d.target) {
    errors.target = d.kind === "update_row" ? "Choose the row to update" : "Choose the row whose transition to fire";
  } else {
    const t = d.target;
    if ("effect" in t) {
      const created = ctx.priorCreates ? ctx.priorCreates.some((c) => c.key === t.effect && c.table === d.table) : ctx.priorKeys.includes(t.effect);
      if (!created) errors.target = EARLIER_EFFECT_MESSAGE;
    } else if ("linkColumn" in t) {
      const own = ctx.thisTable ? ctx.tables.find((x) => x.id === ctx.thisTable) : undefined;
      const column = own?.columns.find((c) => live(c) && c.key === t.linkColumn);
      if (t.linkColumn === "" || (own && column?.linkTableId !== d.table)) errors.target = "This column does not link to that table";
    } else if ("id" in t) {
      if (!isFilled(t.id)) errors.target = "Enter the id of the row";
    } else {
      const column = table?.columns.find((c) => live(c) && c.key === t.lookup.column);
      if (t.lookup.column === "" || (table && !(column?.unique && !column.isSystem))) errors.target = "Choose a unique column";
      else if (!isFilled(t.lookup.value)) errors.target = "Enter what to look the row up by";
    }
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const value: CommitEffect = { key: d.key, kind: d.kind, table: d.table };
  if (d.target) value.target = d.target;
  if (d.kind !== "fire_transition" && values) value.values = values;
  if (d.kind === "fire_transition") value.transitionKey = d.transitionKey;
  if (d.kind === "fire_transition" && d.input && Object.keys(d.input).length > 0) value.input = d.input;
  if (d.condition !== undefined && d.condition !== null) value.condition = d.condition;
  return { ok: true, value };
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The inner effect's key is `<for_each key>_item`, so a for_each key may be this long at most for it to stay a valid key (63). */
const INNER_SUFFIX = "_item";
const FOR_EACH_KEY_MAX = 63 - INNER_SUFFIX.length;

/** A `for_each`: its own fields, then the inner effect checked as any single effect (its messages are keyed `inner.<field>`). */
function forEachFrom(d: EffectDraft, ctx: EffectCtx, errors: Record<string, string>): Result<CommitEffect, Record<string, string>> {
  const as = d.as ?? "item";
  const max = d.max ?? FOR_EACH_MAX;
  if (!errors.key && d.key.length > FOR_EACH_KEY_MAX) errors.key = `Use at most ${FOR_EACH_KEY_MAX} characters: the step inside adds ${INNER_SUFFIX}`;
  if (!isFilled(d.over)) errors.over = "Pick a list";
  if (!IDENT_RE.test(as)) errors.as = "Use letters, digits and underscores, not starting with a digit";
  else if (FOR_EACH_ROOT_NAMES.includes(as)) errors.as = `Pick another name: ${as} is already used`;
  if (!Number.isInteger(max) || max < 1 || max > FOR_EACH_MAX) errors.max = `Enter a whole number from 1 to ${FOR_EACH_MAX}`;
  let effect: CommitEffect | undefined;
  if (!d.inner) errors.inner = "Choose what to do for each item";
  else if (d.inner.kind !== "create_row" && d.inner.kind !== "fire_transition") errors.inner = "Choose Create row or Run a step";
  else {
    // the inner effect's key is not shown: it is derived from this one
    const r = effectFrom({ ...d.inner, key: `${d.key}${INNER_SUFFIX}` }, { ...ctx, takenKeys: [] });
    if (r.ok) effect = r.value;
    else for (const [k, m] of Object.entries(r.errors)) if (k !== "key" && k !== "list") errors[`inner.${k}`] = m;
  }
  if (Object.keys(errors).length > 0 || !effect) return { ok: false, errors };
  const value: CommitEffect = { key: d.key, kind: "for_each", table: "", over: d.over, as, max, onItemFailure: d.onItemFailure ?? "abort", effect };
  if (d.condition !== undefined && d.condition !== null) value.condition = d.condition;
  return { ok: true, value };
}

/**
 * The whole list: every effect valid, keys unique, at most 10. Each effect sees the keys of the `create_row` effects
 * before it as its possible `{effect}` targets. Errors are by position; `list` is set when there are too many.
 */
export function effectsFrom(drafts: EffectDraft[], ctx: Pick<EffectCtx, "tables" | "thisTable">): { ok: true; value: CommitEffect[] } | { ok: false; errors: Record<number, Record<string, string>>; list?: string } {
  const errors: Record<number, Record<string, string>> = {};
  const value: CommitEffect[] = [];
  drafts.forEach((d, n) => {
    const r = effectFrom(d, {
      ...ctx,
      priorKeys: drafts.slice(0, n).filter((x) => x.kind === "create_row" && x.key !== "").map((x) => x.key),
      priorCreates: drafts.slice(0, n).filter((x) => x.kind === "create_row" && x.key !== "").map((x) => ({ key: x.key, table: x.table })),
      takenKeys: drafts.filter((_, m) => m !== n).map((x) => x.key),
    });
    if (r.ok) value.push(r.value);
    else errors[n] = r.errors;
  });
  const tooMany = drafts.length > MAX_EFFECTS;
  if (Object.keys(errors).length === 0 && !tooMany) return { ok: true, value };
  return { ok: false, errors, ...(tooMany ? { list: MAX_EFFECTS_MESSAGE } : {}) };
}

/** The draft after switching kind: only the fields that fit the new kind are kept. */
export function withKind(d: EffectDraft, kind: EffectKind): EffectDraft {
  const { key, table, condition } = d;
  if (kind === "ledger_post") return { key, kind, table: "", ...(d.ledger ? { ledger: d.ledger } : {}), ...(condition !== undefined ? { condition } : {}) };
  if (kind === "for_each") return { key, kind, table: "", as: d.as ?? "item", max: d.max ?? FOR_EACH_MAX, onItemFailure: d.onItemFailure ?? "abort", ...(d.over ? { over: d.over } : {}), inner: d.inner ?? { key: `${key}_item`, kind: "create_row", table: "" }, ...(condition !== undefined ? { condition } : {}) };
  const out: EffectDraft = { key, kind, table };
  if (kind !== "create_row" && d.target) out.target = d.target;
  if (kind !== "fire_transition" && d.values) out.values = d.values;
  if (kind === "fire_transition" && d.transitionKey) out.transitionKey = d.transitionKey;
  if (kind === "fire_transition" && d.input) out.input = d.input;
  if (condition !== undefined) out.condition = condition;
  return out;
}

/** `expr`: the text is a formula, saved as `{expr: JsonLogic}` (Track R Task 56: evaluated with rules, any type). */
export type ValueRow = { column: string; text: string; expr?: boolean };

/** An effect value `{expr: JsonLogic}`: an object whose one key is `expr` (as the server tells it apart). */
export const isExprValue = (v: unknown): v is { expr: unknown } => v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && Object.hasOwn(v, "expr");

const textOfValue = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

const TEXTUAL = new Set(["text", "long_text", "email", "url", "phone"]);

/**
 * A literal typed into a value field, read by the target column's type so a typed column gets a typed value (a number
 * column gets 5, not "5"): number and currency → number, checkbox → true/false, multi_select and file → a JSON list,
 * `null` → null (not for text columns, where it is the word). Anything with `{{…}}` is a template and stays a string,
 * as does everything else. INTERFACE NOTE: whether D accepts literals or only templates in `values` is unspecified in
 * 02 (`values` is `Record<string, unknown>`); typed literals are what `checkMapping` against the column type needs.
 */
export function parseLiteral(text: string, type: string | undefined): { ok: true; value: unknown } | { ok: false; error: string } {
  if (text.includes("{{")) return { ok: true, value: text };
  const t = text.trim();
  if (t === "null" && type !== undefined && !TEXTUAL.has(type)) return { ok: true, value: null };
  if (type === "number" || type === "currency") {
    const n = Number(t);
    return t !== "" && Number.isFinite(n) ? { ok: true, value: n } : { ok: false, error: "Enter a number or a {{template}}" };
  }
  if (type === "checkbox") return t === "true" || t === "false" ? { ok: true, value: t === "true" } : { ok: false, error: "Enter true, false or a {{template}}" };
  if (type === "multi_select" || type === "file") {
    try {
      const v: unknown = JSON.parse(t);
      if (Array.isArray(v)) return { ok: true, value: v };
    } catch {
      // falls through to the error
    }
    return { ok: false, error: "Enter a JSON list or a {{template}}" };
  }
  return { ok: true, value: text };
}

/**
 * `column ← value` rows → the values record, and one message per row index that is incomplete, repeats a column or
 * holds a literal that does not fit its column's `types[column]`. A value whose text is unchanged keeps its original
 * value (round trip).
 */
export function valuesFromRows(orig: Record<string, unknown>, rows: ValueRow[], types: Record<string, string> = {}): { values: Record<string, unknown>; errors: Record<number, string> } {
  const values: Record<string, unknown> = {};
  const errors: Record<number, string> = {};
  rows.forEach((r, n) => {
    const column = r.column.trim();
    const kept = column !== "" && Object.prototype.hasOwnProperty.call(orig, column) ? orig[column] : undefined;
    // An empty text is only fine for a value that already is the empty string.
    if (column === "" && r.text === "") return;
    if (column === "") errors[n] = "Pick the column";
    else if (r.expr) {
      if (Object.prototype.hasOwnProperty.call(values, column)) errors[n] = "This column is set twice";
      else if (isExprValue(kept) && textOfBody(kept.expr, {}) === r.text) values[column] = kept;
      else {
        const p = parseFormula(r.text, {});
        if (!p.ok) errors[n] = `Line ${p.marker.line}, column ${p.marker.column}: ${p.marker.message}`;
        else if (p.expr === null) errors[n] = "Write the expression";
        else values[column] = { expr: p.expr };
      }
    } else if (r.text === "" && kept !== "") errors[n] = "Enter a value or a template";
    else if (Object.prototype.hasOwnProperty.call(values, column)) errors[n] = "This column is set twice";
    else if (kept !== undefined && typeof kept !== "string" && textOfValue(kept) === r.text) values[column] = kept;
    else {
      const p = parseLiteral(r.text, types[column]);
      if (p.ok) values[column] = p.value;
      else errors[n] = p.error;
    }
  });
  return { values, errors };
}

/** The value rows of a saved effect. Non-string values show as JSON; an `{expr}` value as its formula. */
export function rowsFromValues(values: Record<string, unknown> | undefined): ValueRow[] {
  return Object.entries(values ?? {}).map(([column, v]) => (isExprValue(v) ? { column, text: textOfBody(v.expr, {}), expr: true } : { column, text: textOfValue(v) }));
}

/** One input of a fired step, from its `inputSchema`: the name, the type its literal is read by, and whether the step needs it. */
export type InputChoice = { key: string; type: string; required: boolean };

/** The inputs of a fired step (a system-only step has no form: its `inputSchema` is the contract). None for no schema. */
export function inputChoices(schema: TypeSchema | null | undefined): InputChoice[] {
  const required = new Set(schema?.required ?? []);
  return Object.entries(schema?.properties ?? {}).map(([key, p]) => ({ key, type: String((p as TypeSchema)["x-wb-type"] ?? (p as TypeSchema).type ?? "text"), required: required.has(key) }));
}

/**
 * `input ← value` rows of a fired step → its `input` record: the rows of a column editor, with a literal read by the input's type, and a name the step does not take
 * told on its row. What the server checks beyond that (a missing required input, a value that does not fit) comes back as `fire_input` problems.
 */
export function fireInputFromRows(orig: Record<string, unknown>, rows: ValueRow[], schema: TypeSchema | null | undefined): { input: Record<string, unknown>; errors: Record<number, string> } {
  const choices = inputChoices(schema);
  const { values, errors } = valuesFromRows(orig, rows, Object.fromEntries(choices.map((c) => [c.key, c.type])));
  if (schema) rows.forEach((r, n) => (r.column.trim() !== "" && !choices.some((c) => c.key === r.column.trim()) ? ((errors[n] = `"${r.column.trim()}" is not an input of this step`), delete values[r.column.trim()]) : undefined));
  return { input: values, errors };
}

/** What a row target can be, for the picker: link columns of this table to the effect's table, earlier creates of it, its unique columns. */
export function targetChoices(a: { thisTable: TableLike | null | undefined; effectTable: TableLike | null | undefined; prior: { key: string; kind: EffectKind; table: string }[] }): {
  links: { column: string; label: string }[];
  effects: { key: string }[];
  uniques: { column: string; label: string }[];
} {
  const et = a.effectTable;
  if (!et) return { links: [], effects: [], uniques: [] };
  return {
    links: (a.thisTable?.columns ?? []).filter((c) => live(c) && c.type === "link" && c.linkTableId === et.id).map((c) => ({ column: c.key, label: c.label ?? c.key })),
    effects: a.prior.filter((e) => e.kind === "create_row" && e.table === et.id).map((e) => ({ key: e.key })),
    uniques: et.columns.filter((c) => live(c) && c.unique && !c.isSystem).map((c) => ({ column: c.key, label: c.label ?? c.key })),
  };
}

export type BoundWorkflowTransitions = {
  workflowId: string;
  workflowName: string;
  /** The published version's transitions. */
  transitions: { key: string; name: string; systemOnly: boolean; inputSchema?: TypeSchema | null }[];
  /** The draft version's transitions, when there is a draft (to tell "mark it system-only" from "publish it"). */
  drafts?: { key: string; name: string; systemOnly: boolean }[];
};
export type TransitionChoice = { id: string; key: string; label: string; disabled: boolean; hint: string | null };

/**
 * The transitions of the target table's bound workflows a `fire_transition` may name: system-only ones of the published
 * version; the rest are listed disabled with the reason ("Mark it system-only first", or "Publish it first" when the
 * draft already has it system-only). Draft-only system-only transitions are listed disabled too. INTERFACE NOTE: D
 * resolves the target in the published version, so a draft change is invisible to the check until it is published.
 */
export function transitionChoices(bound: BoundWorkflowTransitions[]): TransitionChoice[] {
  const count = new Map<string, number>();
  for (const w of bound) for (const t of w.transitions) count.set(t.key, (count.get(t.key) ?? 0) + 1);
  return bound.flatMap((w) => {
    const draftSystem = new Set((w.drafts ?? []).filter((t) => t.systemOnly).map((t) => t.key));
    const published = w.transitions.map((t) => {
      const hint = !t.systemOnly ? (draftSystem.has(t.key) ? PUBLISH_HINT : NOT_SYSTEM_ONLY_HINT) : (count.get(t.key) ?? 0) > 1 ? "More than one workflow defines this key" : null;
      return { id: `${w.workflowId}:${t.key}`, key: t.key, label: `${w.workflowName} · ${t.name}`, disabled: hint !== null, hint };
    });
    const only = (w.drafts ?? [])
      .filter((t) => t.systemOnly && !w.transitions.some((p) => p.key === t.key))
      .map((t) => ({ id: `${w.workflowId}:${t.key}`, key: t.key, label: `${w.workflowName} · ${t.name}`, disabled: true, hint: PUBLISH_HINT }));
    return [...published, ...only];
  });
}

export type EffectTokenSources = {
  columns: { key: string; deletedAt?: string | null }[];
  /** Keys of the transition form's fields. */
  inputKeys: string[];
  runVariables: TypeSchema | null;
  /** Earlier API checks and the values they map (`calls.<key>.<output>`). */
  calls: { key: string; outputs: string[] }[];
  /** Transforms and their output names (`transforms.<key>.<output>`). */
  transforms: { key: string; outputs: string[] }[];
  /** Keys of the `create_row` effects before this one (`effects.<key>.id`, rev 5a). */
  earlierCreates: string[];
};

/**
 * The `{{…}}` tokens a value or lookup template offers: row, input, run, calls, transforms (02 rev 5) and the rows earlier
 * effects created (rev 5a). INTERFACE NOTE: the exact template roots are D's (Task 12b, not on v3 yet); the server
 * renders and checks them, nothing here evaluates them.
 */
export function effectTokens(s: EffectTokenSources): string[] {
  return [
    ...s.columns.filter((c) => !c.deletedAt).map((c) => `{{row.${c.key}}}`),
    ...s.inputKeys.map((k) => `{{input.${k}}}`),
    ...Object.keys(s.runVariables?.properties ?? {}).map((k) => `{{run.context.${k}}}`),
    ...s.calls.flatMap((c) => c.outputs.map((o) => `{{calls.${c.key}.${o}}}`)),
    ...s.transforms.flatMap((t) => t.outputs.map((o) => `{{transforms.${t.key}.${o}}}`)),
    ...s.earlierCreates.map((k) => `{{effects.${k}.id}}`),
  ];
}

const segmentsOf = (path: string | undefined): string[] => (path ?? "").replace(/\[(\d+)\]/g, ".$1").split(".").filter((s) => s !== "");

/**
 * Validation problems for one effect of transition `transitionKey`: `effect_*` (and mapping type) problems whose path
 * runs through `commitEffects.<effect key>` or `commitEffects.<position>`. With `effectKey` null it returns the
 * list-level ones (limit, depth, cycle): the same codes with no effect named. Paths follow D's `transitions.<key>.…`.
 */
export function effectProblems(problems: Problem[], transitionKey: string, effectKey: string | null, index: number): Problem[] {
  return problems.filter((p) => {
    const seg = segmentsOf(p.path);
    if (seg[0] !== "transitions" || seg[1] !== transitionKey) return false;
    const ci = seg.indexOf("commitEffects");
    const isEffectCode = p.code.startsWith("effect_") || p.code === "fire_input" || (ci >= 0 && (p.code === "mapping_type" || p.code === "type_mismatch"));
    if (!isEffectCode) return false;
    const named = ci >= 0 ? seg[ci + 1] : undefined;
    if (effectKey === null) return named === undefined;
    return named !== undefined && (named === effectKey || named === String(index));
  });
}

/** The `system_only_shape` problem of a transition (a system-only transition with a form, API checks or transforms). */
export function systemOnlyProblems(problems: Problem[], transitionKey: string): Problem[] {
  return problems.filter((p) => p.code === "system_only_shape" && segmentsOf(p.path)[0] === "transitions" && segmentsOf(p.path)[1] === transitionKey);
}

/**
 * Whether a server path (`transitions.<t>.commitEffects.<key|position>...`, or `<key>...` for an issue path) names the
 * effect: only the segment right after `commitEffects` counts, or the first segment when the path has none.
 */
export function pathNamesEffect(path: string, key: string, index: number): boolean {
  const seg = segmentsOf(path);
  const ci = seg.indexOf("commitEffects");
  const named = ci >= 0 ? seg[ci + 1] : seg[0];
  return named !== undefined && (named === key || (ci >= 0 && named === String(index)));
}

export type ForEachListChoice = { value: string; label: string; transformKey: string; path: string; itemSchema: TypeSchema };
type TransformOutput = { key: string; label?: string; outputSchema: TypeSchema | null };

const isObjectSchema = (s: TypeSchema | undefined): s is TypeSchema => !!s && s["x-wb-type"] === "object";

/**
 * What a `for_each` may loop over: fields typed `list` whose items are objects, in the output type of the transition's
 * function transforms (a rule transform has no output type, so it offers none). Nested objects are searched; the value
 * is the path the server reads: `transforms.<transform key>.<path>`.
 */
export function forEachListChoices(transforms: TransformOutput[]): ForEachListChoice[] {
  const out: ForEachListChoice[] = [];
  const walk = (t: TransformOutput, schema: TypeSchema, prefix: string) => {
    for (const [name, p] of Object.entries(schema.properties ?? {})) {
      const path = prefix === "" ? name : `${prefix}.${name}`;
      if (p["x-wb-type"] === "list" && isObjectSchema(p.items)) out.push({ value: `transforms.${t.key}.${path}`, label: `${t.label ?? t.key} → ${p.title ?? path}`, transformKey: t.key, path, itemSchema: p.items });
      else if (isObjectSchema(p)) walk(t, p, path);
    }
  };
  for (const t of transforms) if (t.outputSchema && isObjectSchema(t.outputSchema)) walk(t, t.outputSchema, "");
  return out;
}

/** The `{{…}}` tokens the inner effect adds: the item's fields (under the item's name) and `itemIndex`. */
export function itemTokens(as: string, itemSchema: TypeSchema | undefined): string[] {
  return [...Object.keys(itemSchema?.properties ?? {}).map((k) => `{{${as}.${k}}}`), "{{itemIndex}}"];
}

/** The "What changes" line of a `for_each`. Names fall back to the stored keys when the transform or table is not known. */
export function forEachLine(
  e: CommitEffect,
  ctx: { transforms: TransformOutput[]; tableName: (tableId: string) => string | undefined; transitionName: (tableId: string, key: string) => string | undefined },
): string {
  const [, transformKey = "", ...rest] = (e.over ?? "").split(".");
  const path = rest.join(".");
  const t = ctx.transforms.find((x) => x.key === transformKey);
  const choice = forEachListChoices(t ? [t] : []).find((c) => c.path === path);
  const list = `${t?.label ?? transformKey} → ${choice ? choice.label.slice(`${t?.label ?? transformKey} → `.length) : path}`;
  const inner = e.effect;
  const what = !inner
    ? "nothing yet"
    : inner.kind === "fire_transition"
      ? `run ${ctx.transitionName(inner.table, inner.transitionKey ?? "") ?? inner.transitionKey ?? "a step"} on the item's row`
      : `create a row in ${ctx.tableName(inner.table) ?? "a table"}`;
  return `For each item of ${list} (up to ${e.max ?? FOR_EACH_MAX}): ${what}`;
}
