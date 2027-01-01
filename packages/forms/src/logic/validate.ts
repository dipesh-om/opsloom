// validateForm: the one form validator (spec §2.13.8), used by the browser (React Hook Form resolver, no server
// checks) and the platform service (authoritative, with server checks injected). Pure: no I/O; the clock and the
// workspace time zone come in through ServerChecks, and `today` is computed with Intl.
//
// Order: overlays (read-only prefill → default, read_only_if, computed) → visible sections → visible fields (skip
// display; computed values from the overlay; read-only values from prefill/default, input ignored; required; type
// check and coercion; per-type rules; server checks; group rows with `item` in scope) → unknown keys dropped.
import { validateLocation, validatePhotoChecklist, type FileRef, type JsonLogic } from "@wb/types";
import { unsafePattern } from "./check.ts";
import { resolveLinkFilter } from "./link-filter.ts";
import { looseEq } from "./logic.ts";
import { makeFormEval } from "./rule-eval.ts";
import type { FormEval, FormRuleOptions } from "./rule-eval.ts";
import {
  fieldOptions,
  isHttpUrl,
  isMissingValue,
  isRequired,
  linkIds,
  normalizePhone,
  overlayFields,
  verificationInputs,
  parseDateTime,
  parseIsoDate,
} from "./evaluate.ts";
import { fieldRules } from "./types.ts";
import type { FormDefinition, FormErrors, FormField, FormRoot, VerificationValue } from "./types.ts";

/**
 * What the caller injects. The clock is used by both sides; the hooks are the service's server checks (spec §2.13.8)
 * and are absent in the browser. Hook-dependent checks run only when the hook exists; without it the value's shape is
 * still checked (uuids for member/link, `{call_id, ok: true}` for verification, file refs within the file rules).
 */
export interface ServerChecks {
  /** The clock for `today` and `now` rules (default `new Date()`). */
  now?: Date;
  /** IANA time zone `today` is taken in: the workspace's `settings.timezone` (default "UTC"). */
  timeZone?: string;
  /**
   * Out parameter: receives the keys of the top-level fields that were read-only at submit time (`read_only`, or
   * `read_only_if` holding), so a caller can stop `planFormWrites` (edit mode) from writing their prefill/default.
   */
  readOnlyOut?: Set<string>;
  // Server-check hooks (Track O Task 4). Each runs only for a visible, editable field whose value passed the shape check.
  /** rules.function of a computed field; null → no value. */
  computeFunction?(field: FormField, scope: Record<string, unknown>): Promise<unknown>;
  /** The ids that are active members with a role overlapping `roles`. */
  member?(ids: string[], roles: string[] | undefined): Promise<Set<string>>;
  /**
   * The ids of rows of `tableId` the submitter can view. When the field has `rules.link_filter`, `filter` is that condition with
   * the form references already replaced by this submission's values (JSONLogic over the target row's columns): only rows
   * that match it may be returned. A service that can't apply a filter must refuse (throw) rather than ignore it.
   * `at` (only with a filter) names the field and its path: a service may let an id its own stored copy already holds in that
   * top-level field (`path === field.key`) skip the filter, so an unchanged link survives an edit. A group sub-field gets no such exemption.
   */
  link?(tableId: string, ids: string[], filter?: JsonLogic, at?: { field: FormField; path: string }): Promise<Set<string>>;
  /** An error message, null (the refs are fine as submitted), or the refs to keep instead (size and type as stored). */
  file?(refs: FileRef[], field: FormField): Promise<string | FileRef[] | null>;
  verification?(
    field: FormField,
    value: VerificationValue,
    renderedInputs: unknown,
  ): Promise<{ ok: true; value: VerificationValue } | { ok: false; message: string }>;
  /**
   * One value of a select/multiselect with `rules.options_source`: is it one the source offers, and what is its label (the snapshot kept beside the value)?
   * Called once per value (a multiselect checks each), with the field's error path. A rejection is "Couldn't check this value".
   */
  option?(field: FormField, value: string | number, scope: Record<string, unknown>, path: string): Promise<{ ok: true; label: string } | { ok: false; message: string }>;
  /**
   * True when `value` is a retired (`archived`) choice of the field's static options that the stored row does not already hold, so a
   * NEWLY chosen retired choice is refused (an unchanged one stays valid). Called once per value; the answer comes from the server's own stored row.
   */
  retired?(field: FormField, value: string | number, scope: Record<string, unknown>, path: string): boolean;
  /** "Already used by …" or null. */
  unique?(field: FormField, path: string, value: unknown): Promise<string | null>;
}

/** The cleaned values (by field key; group rows by sub-field key) and the errors by field path. */
export type FormValidation = {
  values: Record<string, unknown>;
  errors: FormErrors;
  /** Labels of API-sourced options that passed the `option` check, by error path (a multiselect: in value order). Absent when none. */
  optionLabels?: Record<string, string | string[]>;
};

type Clock = { today: string; nowMs: number };
type Ctx = { clock: Clock; checks: ServerChecks; errors: FormErrors; ev: FormEval; labels: Record<string, string | string[]> };
type Checked = { value: unknown } | { error: string };

/** Most group rows the server checks when the group has no max_rows. */
const MAX_HOOK_ROWS = 500;
const CHECK_FAILED = "Couldn't check this value";
/** The form-level error when a rule a form calls could not run: it names no rule, input or value. */
export const RULE_FAILED = "A rule used by this form could not be checked";
/** The longest text a `pattern` runs on (UTF-16 units). Longer input is "Too long" without matching: a regex on unbounded input is a denial-of-service. */
export const MAX_PATTERN_INPUT_LENGTH = 2000;

/** A hook failure with its own field message (e.g. "Couldn't compute this value"); any other rejection is "Couldn't check this value". */
export class CheckFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckFailure";
  }
}

/** Runs a hook; a rejected promise is the field error, never a throw. */
async function guarded<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, message: e instanceof CheckFailure ? e.message : CHECK_FAILED };
  }
}

/**
 * overlayFields plus the computeFunction hook: each visible computed field with rules.function is computed in
 * definition order against the overlay so far (earlier computed values, function or expression, are in its scope), and
 * later computed fields see its value. A null/undefined result is no value; a failing hook is a field error.
 */
async function overlayWithFunctions(
  fields: FormField[],
  input: Record<string, unknown>,
  base: Record<string, unknown>,
  slot: "form" | "item",
  pathOf: (key: string) => string,
  ctx: Ctx,
  sectionRule: Map<FormField, unknown> = new Map(),
): Promise<ReturnType<typeof overlayFields>> {
  const hook = ctx.checks.computeFunction;
  const resolved: Record<string, unknown> = {};
  let ov = overlayFields(fields, input, base, slot, {}, ctx.ev);
  if (!hook) return ov;
  for (const f of fields) {
    if (f.type !== "computed" || fieldRules(f).function === undefined) continue;
    const scope = { ...base, [slot]: ov.input };
    if (sectionRule.has(f) && !ctx.ev.passes(sectionRule.get(f), scope)) continue;
    if (!ctx.ev.passes(f.visible_if, scope)) continue;
    const r = await guarded(() => hook.call(ctx.checks, f, scope));
    if (!r.ok) ctx.errors[pathOf(f.key)] = r.message;
    else if (r.value !== undefined && r.value !== null) resolved[f.key] = r.value;
    ov = overlayFields(fields, input, base, slot, resolved, ctx.ev);
  }
  return ov;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** ASCII decimal digits only (JavaScript's \d is ASCII), no exponent or hex; like v2's numeric strings. */
const NUMERIC_RE = /^-?\d+(\.\d+)?$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function dateParts(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year").padStart(4, "0")}-${get("month")}-${get("day")}`;
}

/** The calendar date (`YYYY-MM-DD`) of `now` in `timeZone`; an unknown zone counts as UTC. */
export function todayIn(now: Date, timeZone: string = "UTC"): string {
  try {
    return dateParts(now, timeZone);
  } catch {
    return dateParts(now, "UTC");
  }
}

// A pattern that doesn't compile, or that the publish guard calls unsafe (backtracking traps), counts as no pattern:
// publish refuses both, and old data must neither lock a form nor hang the service. Callers cap the input first.
function safeMatch(txt: string, pattern: string): boolean {
  if (unsafePattern(pattern) !== null) return true;
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch {
    return true;
  }
  return re.test(txt);
}

function checkText(field: FormField, value: unknown): Checked {
  const rules = fieldRules(field);
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return { error: "Invalid format" };
  const txt = String(value);
  const len = [...txt].length; // code points, like v2's char_length
  if (rules.min_length !== undefined && len < rules.min_length) return { error: "Too short" };
  if (rules.max_length !== undefined && len > rules.max_length) return { error: "Too long" };
  if (field.type === "email" && !EMAIL_RE.test(txt)) return { error: "Invalid email" };
  if (rules.pattern !== undefined && txt.length > MAX_PATTERN_INPUT_LENGTH) return { error: "Too long" };
  if (rules.pattern !== undefined && !safeMatch(txt, rules.pattern)) return { error: rules.pattern_message ?? "Invalid format" };
  return { value: txt };
}

function checkNumber(field: FormField, value: unknown): Checked {
  const rules = fieldRules(field);
  let num: number | null = null;
  if (typeof value === "number") num = Number.isFinite(value) ? value : null;
  else if (typeof value === "string" && NUMERIC_RE.test(value.trim())) num = Number(value.trim());
  if (num === null || (rules.integer && !Number.isInteger(num))) return { error: "Must be a number" };
  if (rules.min !== undefined && num < Number(rules.min)) return { error: `Must be at least ${String(rules.min)}` };
  if (rules.max !== undefined && num > Number(rules.max)) return { error: `Must be at most ${String(rules.max)}` };
  return { value: num };
}

function checkDate(field: FormField, value: unknown, clock: Clock): Checked {
  const rules = fieldRules(field);
  if (typeof value !== "string" || parseIsoDate(value) === null) return { error: "Invalid date" };
  // A bound is "today" (in the workspace time zone) or an ISO date; anything else is ignored.
  const bound = (r: unknown) => (r === "today" ? clock.today : typeof r === "string" && parseIsoDate(r) ? r : null);
  const min = bound(rules.min);
  if (min !== null && value < min) return { error: `Must be at least ${min}` };
  const max = bound(rules.max);
  if (max !== null && value > max) return { error: `Must be at most ${max}` };
  return { value };
}

function checkDateTime(field: FormField, value: unknown, clock: Clock): Checked {
  const rules = fieldRules(field);
  const txt = typeof value === "string" ? value.replace(/^ +| +$/g, "") : "";
  const ts = typeof value === "string" ? parseDateTime(txt) : null; // no zone means UTC
  if (ts === null) return { error: "Invalid date and time" };
  if (rules.min !== undefined) {
    const b = rules.min === "now" ? clock.nowMs : parseDateTime(String(rules.min));
    if (b !== null && ts < b) return { error: rules.min === "now" ? "Can't be in the past" : `Must be at least ${String(rules.min)}` };
  }
  if (rules.max !== undefined) {
    const b = rules.max === "now" ? clock.nowMs : parseDateTime(String(rules.max));
    if (b !== null && ts > b) return { error: rules.max === "now" ? "Can't be in the future" : `Must be at most ${String(rules.max)}` };
  }
  return { value: txt };
}

function checkChoice(field: FormField, value: unknown, scope: unknown): Checked {
  const rules = fieldRules(field);
  const pick = { error: "Pick one of the options" };
  // API-sourced options: the list is external, so only the type is checked (spec §2.13.5).
  // The option's own value is kept (a submitted 1 for the option "1" is stored as "1", as a select column expects).
  const options = rules.options_source ? [] : fieldOptions(rules, scope);
  const match = (v: unknown): { ok: boolean; value?: unknown } => {
    if (rules.options_source) return typeof v === "string" || typeof v === "number" ? { ok: true, value: v } : { ok: false };
    const o = options.find((opt) => looseEq(opt.value, v));
    return o ? { ok: true, value: o.value } : { ok: false };
  };
  if (field.type === "select") {
    const m = match(value);
    return m.ok ? { value: m.value } : pick;
  }
  if (!Array.isArray(value)) return pick;
  if (rules.min_items !== undefined && value.length < rules.min_items) return { error: `Pick at least ${rules.min_items}` };
  if (rules.max_items !== undefined && value.length > rules.max_items) return { error: `Pick at most ${rules.max_items}` };
  const out: unknown[] = [];
  for (const v of value) {
    const m = match(v);
    if (!m.ok) return pick;
    out.push(m.value);
  }
  return { value: out };
}

function fileRef(v: unknown): FileRef | null {
  if (!isPlainObject(v)) return null;
  const { path, name, size, mime } = v;
  if (typeof path !== "string" || path === "" || typeof name !== "string" || typeof mime !== "string") return null;
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return null;
  return { path, name, size, mime };
}

function checkFiles(field: FormField, value: unknown): Checked {
  const rules = fieldRules(field);
  const notFound = { error: "File not found" };
  if (!Array.isArray(value)) return notFound;
  const maxFiles = rules.max_files ?? 1;
  if (value.length > maxFiles) return { error: `At most ${maxFiles} files` };
  const refs: FileRef[] = [];
  for (const v of value) {
    const ref = fileRef(v);
    if (ref === null) return notFound;
    if (rules.max_size_mb !== undefined && ref.size / 1048576 > rules.max_size_mb) return { error: "File is too large" };
    if (rules.accept && rules.accept.length > 0 && !rules.accept.some((pre) => ref.mime.startsWith(pre))) {
      return { error: "File type not allowed" };
    }
    refs.push(ref);
  }
  return { value: refs };
}

function checkIds(field: FormField, value: unknown): Checked {
  const rules = fieldRules(field);
  if (field.type === "member") {
    const multiple = rules.multiple === true;
    const ids = linkIds(value, multiple);
    return ids === null ? { error: "Not a member of this workspace" } : { value: multiple ? ids : ids[0] };
  }
  // link: `multiple` is run-local only (link columns hold one row id this phase). A row's read shape is a LinkRef
  // ({id, title}), so an edit form prefilled from the row submits one: it counts as its id.
  const multiple = rules.multiple === true && field.column === undefined;
  if (!multiple && Array.isArray(value) && value.length > 1) return { error: "Pick one record" };
  const ids = linkIds(Array.isArray(value) ? value.map(linkRefId) : linkRefId(value), multiple);
  return ids === null ? { error: "Record not found in this workspace" } : { value: multiple ? ids : ids[0] };
}

function linkRefId(v: unknown): unknown {
  return isPlainObject(v) && typeof v.id === "string" ? v.id : v;
}

function checkVerification(value: unknown): Checked {
  if (!isPlainObject(value) || value.ok !== true || typeof value.call_id !== "string" || !UUID_RE.test(value.call_id)) {
    return { error: "Verification failed. Verify again" };
  }
  return { value: { call_id: value.call_id, ok: true } };
}

/** Type check, coercion and per-type rules of a present value (spec §2.13.3). */
function checkValue(field: FormField, value: unknown, scope: unknown, clock: Clock): Checked {
  switch (field.type) {
    case "text":
    case "textarea":
    case "email":
      return checkText(field, value);
    case "phone": {
      const phone = normalizePhone(value);
      return phone === null ? { error: "Invalid phone number" } : { value: phone };
    }
    case "url": {
      const txt = typeof value === "string" ? value.replace(/^ +| +$/g, "") : "";
      if (typeof value !== "string" || !isHttpUrl(txt)) return { error: "Invalid URL" };
      const max = fieldRules(field).max_length;
      return max !== undefined && [...txt].length > max ? { error: "Too long" } : { value: txt };
    }
    case "number":
    case "currency":
      return checkNumber(field, value);
    case "date":
      return checkDate(field, value, clock);
    case "datetime":
      return checkDateTime(field, value, clock);
    case "select":
    case "multiselect":
      return checkChoice(field, value, scope);
    case "checkbox":
      if (typeof value !== "boolean") return { error: "Must be true or false" };
      return fieldRules(field).must_be_true && !value ? { error: "Must be checked" } : { value };
    case "file":
      return checkFiles(field, value);
    case "member":
    case "link":
      return checkIds(field, value);
    case "verification":
      return checkVerification(value);
    case "photo_checklist": {
      // Groups and shots come from the column (resolveDefinition puts them in rules.checklist); required means complete.
      const r = validatePhotoChecklist(fieldRules(field).checklist, value, field.required === true);
      return r.ok ? { value: r.value } : { error: r.message };
    }
    case "location": {
      // the same check as the column (the server runs it again on write); `now` is the form's clock, so a future capture time is refused
      const r = validateLocation(value, field.required === true, new Date(clock.nowMs));
      return r.ok ? { value: r.value } : { error: r.message };
    }
    default:
      return { value };
  }
}

/** The field types checkValue knows; anything else (a bound field whose column vanished, so no type) is dropped. */
const VALUE_TYPES = new Set<string>([
  "text", "textarea", "email", "phone", "url", "number", "currency", "date", "datetime", "select", "multiselect",
  "checkbox", "file", "member", "link", "location", "photo_checklist", "verification",
]);
function knownType(field: FormField): boolean {
  return VALUE_TYPES.has(field.type);
}

/**
 * The cleaned value of one field, or undefined for no key (invisible, display, no computed/read-only value, error).
 * `value` is the overlaid value (read-only and computed values already resolved); `scope` the condition root.
 */
async function fieldValue(
  field: FormField,
  value: unknown,
  readOnly: boolean,
  scope: Record<string, unknown>,
  path: string,
  ctx: Ctx,
): Promise<unknown> {
  if (!ctx.ev.passes(field.visible_if, scope)) return undefined;
  if (field.type === "display" || field.type === "panel") return undefined;
  if (field.type === "group") return groupValue(field, value, scope, path, ctx);
  // No (known) type: never validated, so never saved (the stored definition fails checkDefinition).
  if (field.type !== "computed" && !knownType(field)) return undefined;
  // Computed and read-only values come from the overlay (prefill → default; the expression), never from input.
  if (field.type === "computed" || (readOnly && field.type !== "verification")) return value === null ? undefined : value;
  if (isMissingValue(value)) {
    if (isRequired(field, scope, ctx.ev)) ctx.errors[path] = "Required";
    // An empty visible, editable field is null (an edit form clears the column); hidden fields keep only a value.
    return ctx.errors[path] !== undefined || field.hidden ? undefined : null;
  }
  const checked = checkValue(field, value, scope, ctx.clock);
  if ("error" in checked) {
    ctx.errors[path] = checked.error;
    return undefined;
  }
  return serverChecked(field, checked.value, scope, path, ctx);
}

/** The server-check hooks for a value that passed the shape check; the cleaned value, or undefined after an error. */
async function serverChecked(field: FormField, value: unknown, scope: Record<string, unknown>, path: string, ctx: Ctx): Promise<unknown> {
  const { checks } = ctx;
  const rules = fieldRules(field);
  const fail = (message: string): undefined => {
    ctx.errors[path] = message;
    return undefined;
  };
  let out = value;
  const malformed = () => {
    throw new Error("malformed hook result");
  };
  const ids = Array.isArray(value) ? (value as string[]) : [value as string];
  if (field.type === "member" && checks.member) {
    const r = await guarded(async () => {
      const set = await checks.member!(ids, rules.roles);
      return set instanceof Set ? ids.every((id) => set.has(id)) : malformed();
    });
    if (!r.ok) return fail(r.message);
    if (!r.value) return fail("Not a member of this workspace");
  } else if (field.type === "link" && checks.link) {
    // Fail closed: a link with no resolvable target table is never accepted by a service that checks links.
    if (typeof rules.table !== "string" || rules.table === "") return fail("Record not found in this workspace");
    const r = await guarded(async () => {
      const filter = rules.link_filter === undefined ? undefined : resolveLinkFilter(rules.link_filter, scope.form as Record<string, unknown> | undefined);
      const set = await (filter === undefined ? checks.link!(rules.table as string, ids) : checks.link!(rules.table as string, ids, filter, { field, path }));
      return set instanceof Set ? ids.every((id) => set.has(id)) : malformed();
    });
    if (!r.ok) return fail(r.message);
    if (!r.value) return fail("Record not found in this workspace");
  } else if ((field.type === "select" || field.type === "multiselect") && rules.options_source && checks.option) {
    const labels: string[] = [];
    for (const v of ids as unknown as (string | number)[]) {
      const r = await guarded(async () => {
        const res = await checks.option!(field, v, scope, path);
        if (!isPlainObject(res)) return malformed();
        if (res.ok === true && typeof res.label === "string") return res as { ok: true; label: string };
        if (res.ok === false && typeof res.message === "string") return res as { ok: false; message: string };
        return malformed();
      });
      if (!r.ok) return fail(r.message);
      if (!r.value.ok) return fail(r.value.message);
      labels.push(r.value.label);
    }
    ctx.labels[path] = field.type === "select" ? labels[0]! : labels;
  } else if ((field.type === "select" || field.type === "multiselect") && !rules.options_source && checks.retired) {
    for (const v of ids as unknown as (string | number)[]) {
      const r = await guarded(async () => (typeof checks.retired!(field, v, scope, path) === "boolean" ? checks.retired!(field, v, scope, path) : malformed()));
      if (!r.ok) return fail(r.message);
      if (r.value) return fail("Not one of the available options");
    }
  } else if (field.type === "file" && checks.file) {
    const r = await guarded(async () => {
      const res = await checks.file!(value as FileRef[], field);
      return res === null || typeof res === "string" || Array.isArray(res) ? res : malformed();
    });
    if (!r.ok) return fail(r.message);
    if (typeof r.value === "string") return fail(r.value);
    if (r.value !== null) out = r.value;
  } else if (field.type === "verification" && checks.verification) {
    const inputs = verificationInputs(field, scope);
    const r = await guarded(async () => {
      const res = await checks.verification!(field, value as VerificationValue, inputs);
      if (!isPlainObject(res)) return malformed();
      if (res.ok === true && isPlainObject(res.value) && typeof res.value.call_id === "string") {
        return res as { ok: true; value: VerificationValue };
      }
      if (res.ok === false && typeof res.message === "string") return res as { ok: false; message: string };
      return malformed();
    });
    if (!r.ok) return fail(r.message);
    if (!r.value.ok) return fail(r.value.message);
    out = r.value.value;
  }
  if (field.unique === true && checks.unique) {
    const r = await guarded(async () => {
      const msg = await checks.unique!(field, path, out);
      return msg === null || typeof msg === "string" ? msg : malformed();
    });
    if (!r.ok) return fail(r.message);
    if (r.value !== null) return fail(r.value);
  }
  return out;
}

async function groupValue(field: FormField, value: unknown, scope: Record<string, unknown>, path: string, ctx: Ctx): Promise<unknown[]> {
  const rules = fieldRules(field);
  const rows = Array.isArray(value) ? value : [];
  const n = rows.length;
  if (isRequired(field, scope, ctx.ev) && n === 0) ctx.errors[path] = "Required";
  else if (rules.min_rows !== undefined && n < rules.min_rows) ctx.errors[path] = `Add at least ${rules.min_rows} rows`;
  else if (rules.max_rows !== undefined && n > rules.max_rows) ctx.errors[path] = `At most ${rules.max_rows} rows`;
  const sub = field.fields ?? [];
  const out: unknown[] = [];
  const hooksOn = Object.keys(ctx.checks).some((k) => typeof (ctx.checks as Record<string, unknown>)[k] === "function");
  // Over max_rows no row runs a hook; past MAX_HOOK_ROWS (max_rows unset) the form is refused rather than half-checked.
  const overMax = rules.max_rows !== undefined && n > rules.max_rows;
  const overCap = hooksOn && rules.max_rows === undefined && n > MAX_HOOK_ROWS;
  if (overCap && ctx.errors[path] === undefined) ctx.errors[path] = `At most ${MAX_HOOK_ROWS} rows`;
  const noHooks: Ctx = { ...ctx, checks: { now: ctx.checks.now, timeZone: ctx.checks.timeZone } };
  for (let i = 0; i < n; i++) {
    const raw = isPlainObject(rows[i]) ? (rows[i] as Record<string, unknown>) : {};
    const skip = overMax || overCap;
    const rowCtx = skip ? noHooks : ctx;
    const ov = await overlayWithFunctions(sub, raw, scope, "item", (k) => `${path}.${i}.${k}`, rowCtx);
    const itemScope = { ...scope, item: ov.input };
    const walk = async (c: Ctx) => {
      const cleaned: Record<string, unknown> = {};
      for (const f of sub) {
        const v = await fieldValue(f, ov.input[f.key], f.read_only === true || ov.readOnly.has(f.key), itemScope, `${path}.${i}.${f.key}`, c);
        if (v !== undefined) cleaned[f.key] = v;
      }
      return cleaned;
    };
    let c = rowCtx;
    if (!skip && hooksOn) {
      // Gate: a row with any shape error runs no server checks.
      const probe = { ...noHooks, errors: {} as FormErrors };
      await walk(probe);
      if (Object.keys(probe.errors).length > 0) c = noHooks;
    }
    out.push(await walk(c));
  }
  return out;
}

/**
 * Validates a submission against a resolved definition (resolveDefinition: column binding and access applied).
 * Returns the cleaned values of the visible fields (unknown keys dropped; an empty visible editable field is null)
 * and the errors by path (`amount`, `lines.0.qty`). Never throws for bad input.
 */
export async function validateForm(
  definition: FormDefinition,
  input: Record<string, unknown>,
  root: FormRoot,
  serverChecks: ServerChecks = {},
  /**
   * Rule calls in logic (Track R): the rules a `{rule: [...]}` call reaches and the date they are read as of. Only an expression
   * that uses `rule`, `param` or a new operator takes the new evaluator; every other expression, and a call without this
   * option, behaves as before. A rule that cannot run fails the form closed with the `_form` error (no value is quoted).
   */
  ruleOptions: FormRuleOptions = {},
): Promise<FormValidation> {
  // An invalid clock (a bad Date) counts as the real clock rather than throwing.
  const given = serverChecks?.now;
  const now = given instanceof Date && !Number.isNaN(given.getTime()) ? given : new Date();
  const ctx: Ctx = {
    clock: { today: todayIn(now, serverChecks?.timeZone ?? "UTC"), nowMs: now.getTime() },
    checks: serverChecks ?? {},
    errors: {},
    ev: makeFormEval(ruleOptions ?? {}),
    labels: {},
  };
  const raw = isPlainObject(input) ? input : {};
  const allFields = (definition.sections ?? []).flatMap((s) => s.fields ?? []);
  const base = (root ?? {}) as Record<string, unknown>;
  const sectionRule = new Map<FormField, unknown>();
  for (const sec of definition.sections ?? []) for (const f of sec.fields ?? []) sectionRule.set(f, sec.visible_if);
  const ov = await overlayWithFunctions(allFields, raw, base, "form", (k) => k, ctx, sectionRule);
  const overlaid = ov.input;
  const readOnly = ov.readOnly;
  const scope = { ...base, form: overlaid };
  if (serverChecks?.readOnlyOut) {
    for (const f of allFields) if (f.type !== "verification" && (f.read_only === true || readOnly.has(f.key))) serverChecks.readOnlyOut.add(f.key);
  }
  const values: Record<string, unknown> = {};
  for (const section of definition.sections ?? []) {
    if (!ctx.ev.passes(section.visible_if, scope)) continue;
    for (const field of section.fields ?? []) {
      const v = await fieldValue(field, overlaid[field.key], field.read_only === true || readOnly.has(field.key), scope, field.key, ctx);
      if (v !== undefined) values[field.key] = v;
    }
  }
  // Fail closed: a rule that could not run (unknown, not in force, bad input) means the answer is not trustworthy.
  if (ctx.ev.failed && ctx.errors._form === undefined) ctx.errors._form = RULE_FAILED;
  // a label belongs to a value that was kept: none for a field that ended in an error
  const optionLabels = Object.fromEntries(Object.entries(ctx.labels).filter(([k]) => ctx.errors[k] === undefined));
  return Object.keys(optionLabels).length > 0 ? { values, errors: ctx.errors, optionLabels } : { values, errors: ctx.errors };
}
