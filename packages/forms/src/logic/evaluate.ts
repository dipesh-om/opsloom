// Form evaluation helpers shared by validateForm (validate.ts) and the renderer: overlays (read-only, read_only_if,
// computed), the condition scope, options, visibility, initial values and value parsers (spec §2.13.4–2.13.5).
// Inside a group row the current row is `item` in the scope (v3; v2 called it `row`, which is now the table row).
import { resolvePath, toText, truthy } from "./logic.ts";
import { makeFormEval, type FormEval } from "./rule-eval.ts";
import { renderInputs } from "./templates.ts";
import { fieldRules } from "./types.ts";
import type { FieldOption, FieldRules, FormDefinition, FormErrors, FormField, FormRoot } from "./types.ts";

// The evaluator of the browser and of every helper called without one: an old-only expression runs exactly as before; one that calls
// a rule or reads a param is unknown here (no rules), and the server, which is authoritative, decides. Unknown means visible,
// not required, not read-only, no computed value.
const browserEv = makeFormEval({ lenient: true });

/** A visibility-style condition (`visible_if`, an action's `when`): a missing one passes; an unknown one passes. */
export function browserPasses(rule: unknown, data: unknown): boolean {
  return browserEv.passes(rule, data);
}

/** The scope slot of the values a list of fields sees: `form` at the top level, `item` inside a group row. */
export type ValueSlot = "form" | "item";

/** A missing value (spec §2.13.4): null, undefined, "" or []. */
export function isMissingValue(v: unknown): boolean {
  return v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// linkIds: normalizes a member / link value to an array of
// uuid strings (scalar or array accepted whatever `multiple` says); null
// when malformed.
export function linkIds(value: unknown, multiple: boolean): string[] | null {
  let arr: unknown[];
  if (typeof value === "string") arr = [value];
  else if (Array.isArray(value)) arr = value;
  else return null;
  if (!multiple && arr.length > 1) return null;
  if (arr.some((e) => typeof e !== "string" || !UUID_RE.test(e))) return null;
  return arr as string[];
}

// staticValue: a read-only field's value (spec §2.13.4): the prefill path when it
// resolves to a value, else the default.
function staticValue(field: FormField, scope: unknown): unknown {
  if (field.prefill) {
    const v = resolvePath(scope, field.prefill);
    if (v !== undefined && v !== null) return v;
  }
  return Object.prototype.hasOwnProperty.call(field, "default") ? field.default : undefined;
}

// overlayReadOnly: the input with each read-only field (not
// group/display) replaced by its resolved prefill/default, or removed when
// that resolves to nothing. Conditions see this as `form` (or `item`).
export function overlayReadOnly(
  fields: FormField[],
  input: Record<string, unknown>,
  scope: unknown,
): Record<string, unknown> {
  const result: Record<string, unknown> =
    input && typeof input === "object" && !Array.isArray(input) ? { ...input } : {};
  for (const field of fields) {
    if (!field.read_only || field.type === "group" || field.type === "display" || field.type === "panel" || field.type === "verification") continue;
    const value = staticValue(field, scope);
    if (value === undefined || value === null) delete result[field.key];
    else result[field.key] = value;
  }
  return result;
}

// overlayFields: static read-only values, then read_only_if (evaluated
// against the input with the static ones overlaid; the keys where it holds are
// returned in readOnly and overlaid the same way), then computed fields in
// order (each sees the ones before it). A computed field with rules.function has no value here unless `resolved`
// (key → value, from the computeFunction server check) holds one. `slot` is "form" or "item".
export function overlayFields(
  fields: FormField[],
  input: Record<string, unknown>,
  scope: unknown,
  slot: ValueSlot,
  resolved: Record<string, unknown> = {},
  ev?: FormEval,
): { input: Record<string, unknown>; readOnly: Set<string> } {
  const base = (scope && typeof scope === "object" ? scope : {}) as Record<string, unknown>;
  const raw: Record<string, unknown> =
    input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const result = overlayReadOnly(fields, raw, { ...base, [slot]: raw });
  const readOnly = new Set<string>();

  const cond = { ...base, [slot]: { ...result } };
  for (const field of fields) {
    if (!field.key || field.type === "group" || field.type === "display" || field.type === "panel" || field.type === "computed") continue;
    // A verification value is only ever the submitted one (checked against its logged call), never prefilled or defaulted.
    if (field.type === "verification" || field.read_only) continue;
    if (field.read_only_if === undefined || field.read_only_if === null) continue;
    if (!(ev ?? browserEv).passes(field.read_only_if, cond, false)) continue;
    readOnly.add(field.key);
    const value = staticValue(field, { ...base, [slot]: raw });
    if (value === undefined || value === null) delete result[field.key];
    else result[field.key] = value;
  }

  for (const field of fields) {
    if (!field.key || field.type !== "computed") continue;
    const rules = fieldRules(field);
    // Track R Task 58: a server-only computed field has no browser preview (its rule reads data this user cannot see): the browser
    // keeps the value the server last answered with. The server always computes (it passes `ev`), so a submitted value never counts.
    if (field.serverOnly === true && ev === undefined) continue;
    const value =
      rules.expression !== undefined
        ? (ev ?? browserEv).value(rules.expression, { ...base, [slot]: result })
        : rules.function !== undefined
          ? resolved[field.key]
          : undefined;
    if (value === undefined || value === null) delete result[field.key];
    else result[field.key] = value;
  }
  return { input: result, readOnly };
}

// fieldOptions: rules.options_by (the sibling's value — the group row's (`item`)
// field inside a group row when the row has it, else the form's) or
// rules.options.
export function fieldOptions(rules: FieldRules | undefined, scope: unknown): FieldOption[] {
  const r = rules ?? {};
  const ob = r.options_by;
  if (!ob) return Array.isArray(r.options) ? r.options : [];
  const sc = (scope ?? {}) as Record<string, unknown>;
  const row = sc.item;
  let parent: unknown;
  if (row && typeof row === "object" && !Array.isArray(row) && Object.prototype.hasOwnProperty.call(row, ob.field)) {
    parent = (row as Record<string, unknown>)[ob.field];
  } else {
    const form = sc.form as Record<string, unknown> | undefined;
    parent = form?.[ob.field];
  }
  if (parent === null || parent === undefined || !ob.map || typeof ob.map !== "object") return [];
  const list = ob.map[toText(parent) ?? ""];
  return Array.isArray(list) ? list : [];
}

/**
 * The options offered for a pick: retired (`archived`) ones are left out unless the field already holds them, so an
 * old value still shows its label and can be kept. `current` is the field value (one value or a list).
 */
export function pickableOptions(options: readonly FieldOption[], current: unknown): FieldOption[] {
  const held = new Set((Array.isArray(current) ? current : [current]).filter((v) => v !== null && v !== undefined).map((v) => String(v)));
  return options.filter((o) => !o.archived || held.has(String(o.value)));
}

const DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(\.\d{1,6})?)?(Z|([+-])([01]\d|2[0-3])(?::?([0-5]\d))?)?$/;

// parseDateTime: ISO 8601 ('T' or ' ', optional seconds/fraction,
// optional Z/±hh[:mm]; no zone = UTC) → epoch ms, or null when malformed.
export function parseDateTime(s: string): number | null {
  const m = DATETIME_RE.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const day = new Date(Date.UTC(2000, 0, 1));
  day.setUTCFullYear(y, mo - 1, d);
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return null;
  const frac = m[7] ? Math.floor(Number(`0${m[7]}`) * 1000) : 0;
  let ms = day.getTime() + ((Number(m[4]) * 60 + Number(m[5])) * 60 + Number(m[6] ?? 0)) * 1000 + frac;
  if (m[8] && m[8] !== "Z") {
    const sign = m[9] === "-" ? -1 : 1;
    ms -= sign * (Number(m[10]) * 60 + Number(m[11] ?? 0)) * 60000;
  }
  return ms;
}

const URL_RE =
  /^https?:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?([/?#][^\s]*)?$/i;

/** An http(s) URL with a well-formed host (spec §2.13.3 `url`). */
export function isHttpUrl(txt: string): boolean {
  return URL_RE.test(txt);
}

// phone: E.164-ish check; the stored value is the digits with a leading + when given.
// Readable form of a stored (normalised) phone: "+919000000008" → "+91 90000 00008" for Indian mobile
// numbers; anything else as stored. "" for empty values.
export function formatPhone(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const s = String(value);
  const m = /^\+91(\d{5})(\d{5})$/.exec(s);
  return m ? `+91 ${m[1]} ${m[2]}` : s;
}

export function normalizePhone(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const txt = String(value).replace(/^ +| +$/g, "");
  if (!/^\+?[0-9 ()-]{7,20}$/.test(txt)) return null;
  const digits = txt.replace(/[^0-9]/g, "");
  if (digits.length < 7) return null;
  return (txt.startsWith("+") ? "+" : "") + digits;
}

/** A valid `YYYY-MM-DD` calendar date as a UTC Date, else null. */
export function parseIsoDate(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const da = Number(m[3]);
  if (mo < 1 || mo > 12 || da < 1 || da > 31) return null;
  const d = new Date(Date.UTC(y, mo - 1, da));
  if (d.getUTCFullYear() !== y || d.getUTCMonth() !== mo - 1 || d.getUTCDate() !== da) return null;
  return d;
}

// isRequired: required, or required_if holding.
export function isRequired(field: FormField, scope: unknown, ev?: FormEval): boolean {
  let required = field.required === true;
  if (field.required_if !== undefined && field.required_if !== null) {
    required = required || truthy((ev ?? browserEv).value(field.required_if, scope));
  }
  return required;
}

// initialValues: default/prefill for every non-display field, prefill
// winning over default (the read-only resolution, applied to every field so
// the form can start pre-populated before the user touches it).
export function initialValues(def: FormDefinition, root: FormRoot): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const section of def.sections ?? []) {
    for (const field of section.fields ?? []) {
      if (field.type === "display" || field.type === "panel") continue;
      let value: unknown;
      if (field.prefill) {
        const resolved = resolvePath(root, field.prefill);
        if (resolved !== undefined && resolved !== null) value = resolved;
      }
      if (value === undefined && Object.prototype.hasOwnProperty.call(field, "default")) {
        value = field.default;
      }
      if (value === undefined && field.type === "group") {
        value = [];
      }
      if (value !== undefined) {
        values[field.key] = value;
      }
    }
  }
  return values;
}

// visibleFields: the set of top-level field keys currently visible, given
// the condition root `{...root, form: values}` (plus per-row scope for
// group rows, which validateForm/FormRenderer handle separately).
export function visibleFields(
  def: FormDefinition,
  values: Record<string, unknown>,
  root: FormRoot,
): Set<string> {
  const { scope } = formScope(def, values, root);
  const result = new Set<string>();
  for (const section of def.sections ?? []) {
    if (!browserPasses(section.visible_if, scope)) continue;
    for (const field of section.fields ?? []) {
      if (browserPasses(field.visible_if, scope)) {
        result.add(field.key);
      }
    }
  }
  return result;
}

// formScope: read-only (static + read_only_if) and computed values
// overlaid onto the input, the condition root built from that input, and the
// top-level keys read_only_if made read-only.
export function formScope(
  def: FormDefinition,
  values: Record<string, unknown>,
  root: FormRoot,
): { input: Record<string, unknown>; scope: Record<string, unknown>; readOnly: Set<string> } {
  const base = (root ?? {}) as Record<string, unknown>;
  const allFields = (def.sections ?? []).flatMap((s) => s.fields ?? []);
  const { input, readOnly } = overlayFields(allFields, values ?? {}, base, "form");
  return { input, scope: { ...base, form: input }, readOnly };
}

/**
 * The inputs a verification field's call is made with: `rules.inputs` rendered over the overlaid scope (spec
 * §2.13.6). The browser remembers them when it verifies; the service re-renders them from the submitted values and
 * compares (deep equality) with the logged call's inputs.
 */
export function verificationInputs(field: FormField, scope: Record<string, unknown>): unknown {
  return renderInputs(fieldRules(field).inputs ?? {}, scope);
}

// Whether a field is read-only right now (read_only, read_only_if, computed).
export function isReadOnly(field: FormField, scope: unknown): boolean {
  if (field.read_only || field.type === "computed") return true;
  return field.read_only_if !== undefined && field.read_only_if !== null && browserEv.passes(field.read_only_if, scope, false);
}

// errorIsShown: whether FormRenderer currently renders the control for an
// error-map path ("amount", or "lines.0.qty" for a group row cell). Errors
// on paths that aren't shown (hidden fields, rows the user removed, keys the
// form doesn't have) need to be surfaced some other way (FormDrawer's
// banner).
export function errorIsShown(
  def: FormDefinition,
  values: Record<string, unknown>,
  root: FormRoot,
  path: string,
): boolean {
  const parts = path.split(".");
  const visible = visibleFields(def, values, root);
  if (!visible.has(parts[0])) return false;
  const field = (def.sections ?? []).flatMap((s) => s.fields ?? []).find((f) => f.key === parts[0]);
  if (!field || field.type === "display" || field.type === "panel" || field.hidden) return false;
  if (parts.length === 1) return true;
  if (field.type !== "group" || parts.length !== 3) return false;
  const rows = Array.isArray(values[parts[0]]) ? (values[parts[0]] as unknown[]) : [];
  const idx = Number(parts[1]);
  if (!Number.isInteger(idx) || idx < 0 || idx >= rows.length) return false;
  const sub = (field.fields ?? []).find((f) => f.key === parts[2]);
  if (!sub || sub.type === "display" || sub.type === "panel" || sub.hidden) return false;
  const { scope } = formScope(def, values, root);
  const rawRow = (rows[idx] ?? {}) as Record<string, unknown>;
  const item = overlayFields(field.fields ?? [], rawRow, scope, "item").input;
  return browserPasses(sub.visible_if, { ...scope, item });
}

// runInitialValues: initial values for a form over an existing run. For the
// keys of run-local fields the run context wins (read from
// run.context[settings.store_at] when the form stores there; bound fields come
// from the row, spec §2.13.7); initialValues(def, root) (prefill/default) only
// fills the gaps.
export function runInitialValues(def: FormDefinition, root: FormRoot): Record<string, unknown> {
  const context = (root.run?.context ?? {}) as Record<string, unknown>;
  const storeAt = def.settings?.store_at;
  const nested = storeAt ? context[storeAt] : context;
  const base = (nested && typeof nested === "object" && !Array.isArray(nested) ? nested : {}) as Record<string, unknown>;
  const values: Record<string, unknown> = {};
  for (const section of def.sections ?? []) {
    for (const field of section.fields ?? []) {
      if (field.type === "display" || field.type === "panel" || field.column !== undefined) continue;
      if (Object.prototype.hasOwnProperty.call(base, field.key)) {
        values[field.key] = base[field.key];
      }
    }
  }
  const defaults = initialValues(def, root);
  for (const key of Object.keys(defaults)) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) {
      values[key] = defaults[key];
    }
  }
  return values;
}
