// Zod schema of a form definition, schema_version 3 (spec §2.13.2–2.13.4). A strict shape plus the structural
// rules that need no database or table: keys, types, widths, columns, layout, group/display/computed/verification
// shapes, options, unique, actions and JSONLogic operators. Column bindings, operations, functions and link targets
// are checked at publish (checkDefinition).
import { z } from "zod";
import { COLUMN_KEY_RE, FieldTypeEnum, FunctionRefSchema, JsonLogicSchema, PanelSourceSchema, PhotoCompareSchema } from "@wb/types";
import type { FieldType, FormAction, FormField, JsonLogic } from "@wb/types";
import { LOGIC_OPERATORS, SCOPE_LOGIC_OPERATORS } from "./logic.ts";
import { unknownLogicOpsWithRules, usesNewOps } from "./rule-eval.ts";
import { isSupportedLinkFilter, linkFilterRefs } from "./link-filter.ts";
import { isJsonPath } from "./templates.ts";
import type { FieldOption, FieldRules } from "./types.ts";

/** Field keys (spec §2.13.4): unique within their container. */
export const FIELD_KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;
const OPERATION_RE = /^[a-z][a-z0-9_]{1,40}\.[a-z][a-z0-9_]{1,40}$/;
/** Field types that support `unique` (spec §2.13.9). */
export const UNIQUE_TYPES = new Set<FieldType>(["text", "email", "phone", "url", "number", "currency", "date", "datetime", "select"]);
const RUN_LOCAL_TYPES = new Set<FieldType>(["group", "display", "verification", "panel"]);
const KNOWN_OPS = new Set<string>(LOGIC_OPERATORS); // the superset allowlist of @wb/logic

/** Operators a JSONLogic rule uses that the evaluator doesn't support (`allowed`: the allowlist, default the forms one). */
export function unknownLogicOps(rule: unknown, allowed: ReadonlySet<string> = KNOWN_OPS): string[] {
  const out = new Set<string>();
  const walk = (r: unknown) => {
    if (Array.isArray(r)) {
      r.forEach(walk);
      return;
    }
    if (r === null || typeof r !== "object") return;
    const keys = Object.keys(r as object);
    if (keys.length !== 1) return;
    if (!allowed.has(keys[0])) out.add(keys[0]);
    walk((r as Record<string, unknown>)[keys[0]]);
  };
  walk(rule);
  return [...out];
}

const SCOPE_OPS = new Set<string>(SCOPE_LOGIC_OPERATORS);

/** Operators of an access condition (evaluated by json-logic-js at request time) that are outside the old allowlist. */
export function unknownScopeOps(rule: unknown): string[] {
  return unknownLogicOps(rule, SCOPE_OPS);
}

const logic: z.ZodType<JsonLogic> = JsonLogicSchema.superRefine((rule, ctx) => {
  // An expression that calls a rule (or uses a new operator) is checked against the new dialect; every other one as before.
  const bad = usesNewOps(rule) ? unknownLogicOpsWithRules(rule) : unknownLogicOps(rule);
  if (bad.length > 0) ctx.addIssue({ code: "custom", message: `Unknown operator "${bad[0]}"` });
});

const fieldKey = z.string().regex(FIELD_KEY_RE, { message: "Use lowercase letters, digits and _ (start with a letter)" });
const jsonPath = z.string().refine((p) => isJsonPath(p), { message: "Invalid JSONPath" });
const operationRef = z.string().regex(OPERATION_RE, { message: "Use <connector>.<operation>" });
const count = z.number().int().nonnegative();
const pattern = z.string().refine(
  (p) => {
    try {
      new RegExp(p);
      return true;
    } catch {
      return false;
    }
  },
  { message: "Invalid pattern" },
);

export const fieldOptionSchema: z.ZodType<FieldOption> = z.strictObject({
  value: z.union([z.string(), z.number()]),
  label: z.string().optional(),
  archived: z.boolean().optional(),
});

// FunctionRefSchema (@wb/types) is a plain object; stored definitions reject unknown keys instead of dropping them.
const functionRef = z.strictObject(FunctionRefSchema.shape);

export const optionsSourceSchema = z.strictObject({
  operation: operationRef,
  inputs: z.record(z.string(), z.unknown()).optional(),
  items_path: jsonPath.optional(),
  value_path: jsonPath.optional(),
  label_path: jsonPath.optional(),
  search_input: z.string().min(1).optional(),
});

export const optionsBySchema = z.strictObject({
  field: fieldKey,
  map: z.record(z.string(), z.array(fieldOptionSchema)),
});

export const fieldRulesSchema: z.ZodType<FieldRules> = z.strictObject({
  min_length: count.optional(),
  max_length: count.optional(),
  pattern: pattern.optional(),
  pattern_message: z.string().optional(),
  min: z.union([z.number(), z.string()]).optional(),
  max: z.union([z.number(), z.string()]).optional(),
  integer: z.boolean().optional(),
  currency: z.string().optional(),
  options: z.array(fieldOptionSchema).optional(),
  min_items: count.optional(),
  max_items: count.optional(),
  display: z.enum(["dropdown", "radio", "chips"]).optional(),
  options_by: optionsBySchema.optional(),
  options_source: optionsSourceSchema.optional(),
  link_filter: logic.optional(),
  default_country: z.string().optional(),
  expression: logic.optional(),
  function: functionRef.optional(),
  operation: operationRef.optional(),
  inputs: z.record(z.string(), z.unknown()).optional(),
  map: z.record(z.string(), jsonPath).optional(),
  button_label: z.string().optional(),
  max_age_minutes: z.number().int().positive().max(999999).optional(),
  must_be_true: z.boolean().optional(),
  max_files: z.number().int().positive().optional(),
  accept: z.array(z.string()).optional(),
  max_size_mb: z.number().positive().optional(),
  roles: z.array(z.string()).optional(),
  multiple: z.boolean().optional(),
  table: z.string().min(1).optional(),
  min_rows: count.optional(),
  max_rows: count.optional(),
  text: z.string().optional(),
  path: z.string().min(1).optional(),
  source: PanelSourceSchema.optional(),
  columns: z.array(z.string().min(1)).optional(),
  refresh: z.boolean().optional(),
  compare: PhotoCompareSchema.optional(),
});

/**
 * A field as stored. `type` may be omitted on a column-bound field (spec §2.13.2 example): the column fixes it and
 * resolveDefinition fills it in.
 */
export type ParsedFormField = Omit<FormField, "type" | "rules" | "fields"> & {
  type?: FieldType;
  rules?: FieldRules;
  fields?: ParsedFormField[];
};

type Issue = (message: string, path?: (string | number)[]) => void;

// Rules that depend on the field alone; container rules (nesting, top-level unique, duplicates) are in checkFields.
function checkField(f: ParsedFormField, issue: Issue) {
  const rules = f.rules ?? {};
  const has = (v: unknown) => v !== undefined && v !== null;
  if (f.type === undefined && f.column === undefined) issue("type is required unless the field binds a column", ["type"]);
  if (f.type !== undefined && f.column !== undefined && RUN_LOCAL_TYPES.has(f.type)) {
    issue(`a ${f.type} field can't bind a column`, ["column"]);
  }
  if (f.type === "group" && f.fields === undefined) issue("group requires fields", ["fields"]);
  if (f.type !== "group" && f.fields !== undefined) issue("fields is only for group", ["fields"]);
  if ((f.type === "select" || f.type === "multiselect") && f.column === undefined) {
    if (!rules.options_source && !rules.options_by && !(rules.options && rules.options.length > 0)) {
      issue(`options required for ${f.type}`, ["rules", "options"]);
    }
  }
  if (rules.link_filter !== undefined && f.type !== undefined && f.type !== "link") issue("link_filter is only for link fields", ["rules", "link_filter"]);
  if (rules.link_filter !== undefined && usesNewOps(rules.link_filter)) issue("link_filter can't call rules or params", ["rules", "link_filter"]);
  if (rules.link_filter !== undefined && !usesNewOps(rules.link_filter) && !isSupportedLinkFilter(rules.link_filter)) {
    issue("link_filter supports an and / or of ==, != and in, comparing a column of the linked table with a value or a form field", ["rules", "link_filter"]);
  }
  if (rules.link_filter !== undefined && linkFilterRefs(rules.link_filter).formFields.includes(f.key)) {
    issue("link_filter can't read its own field", ["rules", "link_filter"]);
  }
  if (rules.options_by && rules.options_by.field === f.key) issue("options_by can't depend on itself", ["rules", "options_by"]);
  if (f.type === "computed" && has(rules.expression) === has(rules.function)) {
    issue("computed requires exactly one of rules.expression or rules.function", ["rules"]);
  }
  if (f.type === "display" && has(rules.text) === has(rules.path)) {
    issue("display requires exactly one of rules.text or rules.path", ["rules"]);
  }
  if (f.type === "photo_checklist" && f.column === undefined) issue("photo_checklist must bind a photo_checklist column", ["column"]);
  if (f.type === "panel" && !rules.source) issue("panel requires rules.source", ["rules", "source"]);
  if (f.type !== "panel" && (rules.source !== undefined || rules.columns !== undefined || rules.refresh !== undefined)) {
    issue("source, columns and refresh are only for panel", ["rules"]);
  }
  if (f.type !== "photo_checklist" && rules.compare !== undefined) issue("compare is only for photo_checklist", ["rules", "compare"]);
  if (f.type === "verification" && !rules.operation) issue("verification requires rules.operation", ["rules", "operation"]);
  if (f.type === "link" && f.column === undefined && !rules.table) issue("link requires rules.table", ["rules", "table"]);
}

export const formFieldSchema: z.ZodType<ParsedFormField> = z
  .strictObject({
    key: fieldKey,
    type: FieldTypeEnum.optional(),
    column: z.string().regex(COLUMN_KEY_RE, { message: "Not a column key" }).optional(),
    label: z.string().optional(),
    help: z.string().optional(),
    placeholder: z.string().optional(),
    width: z.enum(["full", "half", "third"]).optional(),
    required: z.boolean().optional(),
    required_if: logic.optional(),
    visible_if: logic.optional(),
    read_only: z.boolean().optional(),
    read_only_if: logic.optional(),
    hidden: z.boolean().optional(),
    unique: z.boolean().optional(),
    // Track R Task 58: set by the server when the form is saved (a computed field whose rule reads a column hidden from some role).
    serverOnly: z.boolean().optional(),
    default: z.unknown().optional(),
    prefill: z.string().min(1).optional(),
    rules: fieldRulesSchema.optional(),
    fields: z.lazy(() => z.array(formFieldSchema)).optional(),
  })
  .superRefine((f, ctx) => checkField(f, (message, path = []) => ctx.addIssue({ code: "custom", message, path })));

export const formSectionSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().default(""),
  description: z.string().nullable().default(null),
  columns: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(1),
  visible_if: logic.nullable().default(null),
  // optional and not defaulted: parsing a stored definition adds no key
  collapsed: z.boolean().optional(),
  fields: z.array(formFieldSchema),
});

export const formActionSchema = z.strictObject({
  id: z.string().min(1),
  label: z.string().optional(),
  operation: operationRef,
  // Exactly one trigger: each variant is strict, so {} and mixed triggers are rejected.
  trigger: z.union([
    z.strictObject({ on_change: z.array(fieldKey).min(1) }),
    z.strictObject({ on_load: z.literal(true) }),
    z.strictObject({ button: z.literal(true) }),
  ]),
  when: logic.optional(),
  inputs: z.record(z.string(), z.unknown()).default({}),
  map: z.record(z.string(), jsonPath).default({}),
  on_error: z.enum(["message", "ignore"]).default("message"),
}) satisfies z.ZodType<FormAction>;

// Keys unique per container; groups only at the top level; `unique` only on top-level fields of supported types.
function checkFields(fields: ParsedFormField[], ctx: z.RefinementCtx, path: (string | number)[], seen: Set<string>, topLevel: boolean) {
  fields.forEach((f, i) => {
    const at = [...path, i];
    if (seen.has(f.key)) ctx.addIssue({ code: "custom", message: `duplicate key "${f.key}"`, path: [...at, "key"] });
    seen.add(f.key);
    if (!topLevel) {
      if (f.type === "group") ctx.addIssue({ code: "custom", message: "nested group not allowed", path: at });
      if (f.type === "panel") ctx.addIssue({ code: "custom", message: "panel is not allowed inside a group", path: at });
      if (f.column !== undefined) ctx.addIssue({ code: "custom", message: "group fields are run-local", path: [...at, "column"] });
    }
    if (f.unique) {
      if (!topLevel) ctx.addIssue({ code: "custom", message: "unique is only for top-level fields", path: [...at, "unique"] });
      else if (f.type !== undefined && !UNIQUE_TYPES.has(f.type)) {
        ctx.addIssue({ code: "custom", message: `unique is not supported for ${f.type}`, path: [...at, "unique"] });
      }
    }
    if (f.type === "group" && f.fields) checkFields(f.fields, ctx, [...at, "fields"], new Set(), false);
  });
}

export const formDefinitionSchema = z
  .strictObject({
    schema_version: z.literal(3),
    settings: z
      .strictObject({
        store_at: z.string().min(1).nullable().default(null),
        submit_label: z.string().min(1).default("Submit"),
        layout: z.enum(["single", "steps", "tabs"]).default("single"),
        // Track R Task 57: the field whose date picks the rule versions (default today); when to save an edit form (default "submit").
        as_of_field: fieldKey.nullable().optional(),
        save: z.enum(["submit", "change"]).optional(),
      })
      .default({ store_at: null, submit_label: "Submit", layout: "single" }),
    sections: z.array(formSectionSchema),
    actions: z.array(formActionSchema).default([]),
  })
  .superRefine((def, ctx) => {
    const keys = new Set<string>();
    const sectionIds = new Set<string>();
    def.sections.forEach((sec, si) => {
      if (sectionIds.has(sec.id)) ctx.addIssue({ code: "custom", message: `duplicate id "${sec.id}"`, path: ["sections", si, "id"] });
      sectionIds.add(sec.id);
      checkFields(sec.fields, ctx, ["sections", si, "fields"], keys, true);
    });
    const actionIds = new Set<string>();
    def.actions.forEach((a, ai) => {
      if (actionIds.has(a.id)) ctx.addIssue({ code: "custom", message: `duplicate id "${a.id}"`, path: ["actions", ai, "id"] });
      actionIds.add(a.id);
    });
  });

/** What a builder may send: settings, section presentation and action defaults may be omitted. */
export type FormDefinitionInput = z.input<typeof formDefinitionSchema>;
/** A parsed definition: every default filled; bound fields may still omit `type` until resolveDefinition. */
export type ParsedFormDefinition = z.output<typeof formDefinitionSchema>;
