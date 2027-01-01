import type { Control } from "react-hook-form";
import type { FormErrors, FormField } from "../logic/types.ts";

/**
 * Form values: `{ [fieldKey]: JSON value }` (group fields hold arrays of row objects). Typed loosely on purpose:
 * a recursive Json type makes React Hook Form's path types infinitely deep. `Record<string, Json>` is
 * assignable to it.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type FormValues = Record<string, any>;

/** A member option for member fields. `role` is the base role; `roles` the effective role keys (T1+). */
export type MemberOption = {
  user_id: string;
  name: string;
  role: string;
  roles?: string[];
  email?: string | null;
  avatar_url?: string | null;
};

/** Props every field widget receives. */
export type FieldWidgetProps = {
  field: FormField;
  value: unknown;
  onChange: (value: unknown) => void;
  onBlur?: () => void;
  error?: string;
  required: boolean;
  mode: "edit" | "read";
  workspaceId: string;
  members: MemberOption[];
  /** The field's value/error path (e.g. "vendor_ref" or "lines.0.qty"); also its RHF name. */
  path: string;
  /** The full flat error map (container widgets look up per-row/per-cell errors). */
  errors: FormErrors;
  /** The condition/template scope this field sees: {...root, form: values} (+ `item` = the group row inside a group). */
  scope: unknown;
  /** Id of the widget's primary control, for <label htmlFor>. */
  id: string;
  /** Id of the help or error text under the field, for aria-describedby (undefined when there is none). */
  describedBy?: string;
  /** Id of the field's label, for group widgets that cannot take <label htmlFor>. */
  labelledBy?: string;
  /** The RHF control (group rows register their cells through it). */
  control: Control<FormValues>;
};
