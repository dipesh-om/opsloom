import { asPlatformError, describeError, ERROR_TITLES } from "../../lib/errors.ts";

const REFUSALS = new Set(["unknown_role", "unknown_attribute", "not_grantable"]);
/** Refused like a refusal (nothing to retry), but a field is not reverted by `isRefusal`: the lock grid and grants revert on any failure. */
const NAMED = new Set([...REFUSALS, "unknown_column"]);

/** A refused value (a role, attribute or permission the caller can't use): the field goes back to its saved value. */
export function isRefusal(e: unknown): boolean {
  const code = asPlatformError(e)?.code;
  return code !== undefined && REFUSALS.has(code);
}

const detailKey = (details: unknown): string | undefined => {
  if (typeof details !== "object" || details === null) return undefined;
  const d = details as Record<string, unknown>;
  const k = d.key ?? d.role ?? d.attribute ?? d.permission ?? d.columnId;
  return typeof k === "string" && k !== "" ? k : undefined;
};

/** The message for a failed graph write: a locked version says how to get an editable one; a refusal names its key. */
export function failText(e: unknown): string {
  const err = asPlatformError(e);
  if (err?.code === "workflow_locked") return "Create a new draft to edit";
  if (err && NAMED.has(err.code)) {
    const key = detailKey(err.details);
    return key ? `${ERROR_TITLES[err.code]}: ${key}` : ERROR_TITLES[err.code];
  }
  return describeError(e).title;
}
