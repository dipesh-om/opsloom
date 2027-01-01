// Pure helpers for the form runtime (actions, verification, API-sourced options, server errors). No React, so they
// run under `node --test`.
import type { UseFormReturn } from "react-hook-form";
import type { PlatformHttpError } from "@wb/core/platform/client";
import { pickMapped } from "../logic/templates.ts";
import { renderCallInputs, sourcedInputs, sourcedOptions, type SourcedOption } from "../logic/options-source.ts";
import { formScope, isReadOnly, verificationInputs } from "../logic/evaluate.ts";
import type { FormAction, FormDefinition, FormErrors, FormField, FormRoot, VerificationValue } from "../logic/types.ts";
import type { FormValues } from "./types.ts";

/** API-sourced options are cached this long per (workspace, operation, inputs) (spec §2.13.5: 5 minutes). */
export const OPTIONS_CACHE_MS = 300_000;
/** Typed search text reaches `search_input` after this pause. */
export const SEARCH_DEBOUNCE_MS = 300;
/** `on_change` form actions fire after this pause (spec §2.13.6). */
export const ACTION_DEBOUNCE_MS = 400;
/** Shown on a verification field whose inputs changed after it was verified. */
export const VERIFICATION_CHANGED = "Details changed after verification. Verify again";
/** Shown on a link field that was cleared because a field its `link_filter` reads changed. */
export const LINK_FILTER_CHANGED = "Cleared because a field this choice depends on changed. Pick again";

/** The React Query key of an options_source list. */
export function sourcedOptionsKey(workspaceId: string, operation: string, inputs: Record<string, unknown>) {
  return ["options", workspaceId, operation, inputs] as const;
}

const TOKEN = /\{\{\s*([A-Za-z0-9_.$]+)\s*\}\}/g;

/** Top-level form keys a template (string / object / array) references through `{{form.<key>…}}`. */
export function referencedFormKeys(templates: unknown, slot: "form" | "item" = "form"): string[] {
  const out = new Set<string>();
  const walk = (t: unknown) => {
    if (typeof t === "string") {
      for (const m of t.matchAll(TOKEN)) {
        const parts = m[1].replace(/^\$\./, "").split(".");
        if (parts[0] === slot && parts[1]) out.add(parts[1]);
      }
    } else if (Array.isArray(t)) t.forEach(walk);
    else if (t && typeof t === "object") Object.values(t as Record<string, unknown>).forEach(walk);
  };
  walk(templates);
  return [...out];
}

/** The watched keys of an `on_change` action (else []). */
export function onChangeKeys(action: FormAction): string[] {
  return "on_change" in action.trigger ? action.trigger.on_change : [];
}
export const isOnLoad = (action: FormAction) => "on_load" in action.trigger && action.trigger.on_load === true;
export const isButton = (action: FormAction) => "button" in action.trigger && action.trigger.button === true;

export function topFields(def: FormDefinition): FormField[] {
  return (def.sections ?? []).flatMap((s) => s.fields ?? []);
}

/**
 * The values an action's `map` ({<form key>: "$.path"}) sets from an operation output, minus keys that aren't
 * top-level editable fields right now (unknown, display/computed/group/verification, read-only or read_only_if).
 * `state` is the current form values and condition root (read_only_if is evaluated on them).
 */
export function mappedValues(
  def: FormDefinition,
  output: unknown,
  action: Pick<FormAction, "map">,
  state: { values?: Record<string, unknown>; root?: FormRoot } = {},
): Record<string, unknown> {
  const picked = pickMapped(output, action.map);
  const { scope } = formScope(def, state.values ?? {}, state.root ?? {});
  const byKey = new Map(topFields(def).map((f) => [f.key, f]));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(picked)) {
    const field = byKey.get(key);
    if (!field) continue;
    if (["display", "computed", "group", "verification", "panel"].includes(field.type)) continue;
    if (isReadOnly(field, scope)) continue;
    out[key] = value;
  }
  return out;
}

/** A verified value (`{call_id, ok: true, at?}`), else null. */
export function asVerified(v: unknown): VerificationValue | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  return o.ok === true && typeof o.call_id === "string" ? { call_id: o.call_id, ok: true, at: typeof o.at === "string" ? o.at : undefined } : null;
}

/**
 * Verification bookkeeping for one field: `snapshot` is the JSON of the verificationInputs the current verified value
 * was made with. A verified value seen for the first time is remembered; when the rendered inputs differ from the
 * snapshot the value must be cleared (the service would reject it: "Values changed after verification").
 */
export function verificationCheck(
  field: FormField,
  value: unknown,
  scope: Record<string, unknown>,
  snapshot: string | undefined,
): { snapshot: string | undefined; clear: boolean } {
  if (!asVerified(value)) return { snapshot: undefined, clear: false };
  const current = JSON.stringify(verificationInputs(field, scope));
  if (snapshot === undefined) return { snapshot: current, clear: false };
  if (snapshot === current) return { snapshot, clear: false };
  return { snapshot: undefined, clear: true };
}

/**
 * Puts a submit's server errors on the form: a PlatformHttpError with code `invalid_form` and `details.errors`
 * ({path: message}). Returns the errors applied, or null when `err` is something else (the caller shows it). The
 * caller can use errorIsShown to find paths no rendered field shows (hidden fields, removed rows).
 */
export function applyServerErrors(form: Pick<UseFormReturn<FormValues>, "setError">, err: unknown): FormErrors | null {
  // Duck-typed so an error from another copy of the client class still counts.
  const e = err as Partial<Pick<PlatformHttpError, "code" | "details">> | null;
  if (!e || typeof e !== "object" || e.code !== "invalid_form") return null;
  const details = e.details as { errors?: unknown } | null | undefined;
  const errors = details && typeof details === "object" ? details.errors : undefined;
  if (!errors || typeof errors !== "object" || Array.isArray(errors)) return null;
  const out: FormErrors = {};
  let first = true;
  for (const [path, message] of Object.entries(errors as Record<string, unknown>)) {
    if (typeof message !== "string") continue;
    out[path] = message;
    form.setError(path as never, { type: "server", message }, { shouldFocus: first });
    first = false;
  }
  return out;
}

/** "10:42" style time for status lines. */
export function clockTime(iso: string | number | Date): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export function formatMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

// Shared with the server (logic/options-source.ts); re-exported so the browser imports stay as they were.
export { renderCallInputs, sourcedInputs, sourcedOptions, type SourcedOption };
