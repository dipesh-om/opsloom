// React Hook Form ⇄ the shared validator. The resolver runs validateForm without server checks (only the clock and the
// workspace time zone), so the browser applies the same rules as the server. Field names in RHF are the validator's
// error paths ("amount", "lines.0.qty"), which are also the value paths.
import type { FieldError, FieldErrors, Resolver } from "react-hook-form";
import { validateForm, todayIn } from "../logic/validate.ts";
import { ruleSourceFromVersions, type CarriedRules } from "../logic/rule-eval.ts";
import type { FormDefinition, FormErrors, FormRoot } from "../logic/types.ts";
import type { FormBlockers } from "./form-blockers.ts";
import type { FormValues } from "./types.ts";

type ErrorNode = Record<string, unknown>;

function isLeaf(node: unknown): node is FieldError {
  return !!node && typeof node === "object" && typeof (node as FieldError).message === "string" && "type" in (node as object);
}

/**
 * `{"lines": "Add at least 2 rows", "lines.0.qty": "Required"}` → RHF's nested FieldErrors. A container path
 * that has both its own message and child errors keeps its message under `root` (RHF's field-array convention).
 */
export function toFieldErrors(flat: FormErrors, type = "validate"): FieldErrors<FormValues> {
  const out: ErrorNode = {};
  // Parents before children, so a parent message can move under `root` when children arrive.
  const keys = Object.keys(flat).sort((a, b) => a.split(".").length - b.split(".").length);
  for (const path of keys) {
    const parts = path.split(".");
    let node: ErrorNode = out;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      const next = node[seg];
      if (isLeaf(next)) {
        node[seg] = { root: next };
      } else if (!next || typeof next !== "object") {
        node[seg] = {};
      }
      node = node[seg] as ErrorNode;
    }
    const last = parts[parts.length - 1];
    const leaf: FieldError = { type, message: flat[path] };
    const existing = node[last];
    if (existing && typeof existing === "object" && !isLeaf(existing)) (existing as ErrorNode).root = leaf;
    else node[last] = leaf;
  }
  return out as FieldErrors<FormValues>;
}

/** RHF's nested errors → the validator's flat `{path: message}` map (inverse of toFieldErrors). */
export function flattenFieldErrors(errors: unknown, prefix = "", out: FormErrors = {}): FormErrors {
  if (!errors || typeof errors !== "object") return out;
  for (const [key, node] of Object.entries(errors as Record<string, unknown>)) {
    if (key === "ref" || key === "types") continue;
    if (key === "root") {
      if (isLeaf(node) && prefix) out[prefix] = node.message as string;
      continue;
    }
    const path = prefix ? `${prefix}.${key}` : key;
    if (isLeaf(node)) {
      out[path] = node.message as string;
    } else if (node && typeof node === "object") {
      flattenFieldErrors(node, path, out);
    }
  }
  return out;
}

export type ClientCheckOptions = {
  /** IANA zone `today` is taken in: the workspace's `settings.timezone` (default "UTC"), as on the server. */
  timeZone?: string;
  /** The clock (default: the real one); read on every validation. */
  now?: () => Date;
  /**
   * The rule versions the published form carries (`FormVersionDTO.rules`). With them a rule-calling expression evaluates in the browser
   * (as of today); without them it stays unknown (lenient). The server decides either way.
   */
  rules?: CarriedRules;
  /** What fields hold back from a submit (photos uploading); their messages are added to the errors. */
  blockers?: FormBlockers;
};

/** Browser-side errors of a whole form: validateForm with no server-check hooks. */
export async function clientErrors(
  definition: FormDefinition,
  values: Record<string, unknown>,
  root: FormRoot,
  opts: ClientCheckOptions = {},
): Promise<FormErrors> {
  const now = opts.now?.();
  // With `as_of_field` the server picks the rule versions by the field's date; the browser only knows today, so it stays lenient.
  const rules = opts.rules && opts.rules.length > 0 && !definition.settings?.as_of_field ? opts.rules : undefined;
  const ruleOptions = rules ? { lenient: true, rules: ruleSourceFromVersions(rules), asOf: todayIn(now ?? new Date(), opts.timeZone) } : { lenient: true };
  return (await validateForm(definition, values ?? {}, root ?? {}, { timeZone: opts.timeZone, now }, ruleOptions)).errors;
}

/** An RHF resolver for a resolved definition, validating with the shared validator. */
export function formResolver(definition: FormDefinition, root: FormRoot, opts: ClientCheckOptions = {}): Resolver<FormValues> {
  return async (values) => {
    const errors = { ...(await clientErrors(definition, values ?? {}, root, opts)), ...opts.blockers?.errors() };
    if (Object.keys(errors).length === 0) return { values, errors: {} };
    return { values: {}, errors: toFieldErrors(errors) };
  };
}
