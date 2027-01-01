// Form definition shapes, schema_version 3 (spec §2.13). The definition itself is frozen in @wb/types;
// this file re-exports it and adds the typed rules and value shapes the logic works with.
import type { FormField, FunctionRef, JsonLogic, PanelSource, PhotoCompare, PhotoChecklistOptions } from "@wb/types";

export { FORM_KEY_RE } from "@wb/types";
export type {
  FieldType,
  FormAction,
  FormDefinition,
  FormErrors,
  FormField,
  FormRoot,
  FormSection,
  FunctionRef,
  JsonLogic,
} from "@wb/types";

export type FormLayout = "single" | "steps" | "tabs";

export type FieldOption = { value: string | number; label?: string; /** Retired choice: not offered for new picks. */ archived?: boolean };

/** select/multiselect options fetched from an operation (spec §2.13.5). */
export type OptionsSource = {
  /** "<connector>.<operation>" */
  operation: string;
  /** Input templates rendered against the form root (plus `search` when search_input is set). */
  inputs?: Record<string, unknown>;
  /** JSONPath to the items array in the operation output (default "$"). */
  items_path?: string;
  /** JSONPath (relative to an item) of the option value / label. */
  value_path?: string;
  label_path?: string;
  /** Name of the operation input that receives the typed search text. */
  search_input?: string;
};

/** Dependent options: the list for the current value of a sibling field. */
export type OptionsBy = { field: string; map: Record<string, FieldOption[]> };

/** The value of a verification field. */
export type VerificationValue = { call_id: string; ok: boolean; at?: string };

/** `FormField.rules` per field type (spec §2.13.3). */
export type FieldRules = {
  // text/textarea/email
  min_length?: number;
  max_length?: number;
  pattern?: string;
  pattern_message?: string;
  // number/currency; date/datetime ("today"/"now" or ISO)
  min?: number | string;
  max?: number | string;
  integer?: boolean;
  currency?: string;
  // select/multiselect
  options?: FieldOption[];
  min_items?: number;
  max_items?: number;
  display?: "dropdown" | "radio" | "chips";
  options_by?: OptionsBy;
  options_source?: OptionsSource;
  // link: JSONLogic over the target row; `form.<field>` reads another field of this form (CE-O7 G1)
  link_filter?: JsonLogic;
  // phone
  default_country?: string;
  // computed: exactly one of expression (JSONLogic over the form root) or function (a pinned Function)
  expression?: JsonLogic;
  function?: FunctionRef;
  // verification
  operation?: string;
  inputs?: Record<string, unknown>;
  map?: Record<string, string>;
  button_label?: string;
  max_age_minutes?: number;
  // checkbox
  must_be_true?: boolean;
  // file
  max_files?: number;
  accept?: string[];
  max_size_mb?: number;
  // member; link (multiple is run-local only)
  roles?: string[];
  multiple?: boolean;
  // link: target table key
  table?: string;
  // group
  min_rows?: number;
  max_rows?: number;
  // display: exactly one of a template ("{{path}}") or a root path
  text?: string;
  path?: string;
  // panel (value-less): what it shows, and which columns of it
  source?: PanelSource;
  columns?: string[];
  refresh?: boolean;
  // photo_checklist: an earlier step's checklist shown for comparison
  compare?: PhotoCompare;
  /** Set by resolveDefinition from the bound column's options.checklist; a stored definition cannot carry it. */
  checklist?: PhotoChecklistOptions;
};

/** A field's rules, typed (`FormField.rules` is an open record in @wb/types). */
export function fieldRules(field: Pick<FormField, "rules">): FieldRules {
  return (field.rules ?? {}) as FieldRules;
}
