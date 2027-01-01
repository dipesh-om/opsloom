// Maps platform API and engine errors (engine errors carry PTxxx SQLSTATEs + a machine hint, see
// private.raise_wf) to something the UI can show. Spec §2 "Errors".

export type RpcErrorKind =
  | "unauthorized" // PT401 / no session
  | "forbidden" // PT403
  | "not_found" // PT404
  | "conflict" // PT409
  | "gone" // PT410
  | "invalid" // PT422
  | "rate_limited" // 429
  | "unavailable" // RPC not deployed (PGRST202) or network failure
  | "unknown";

export type ParsedRpcError = {
  kind: RpcErrorKind;
  /** The raw code (PT409, PGRST202, 23505, …) when there is one. */
  code: string | null;
  /** The machine hint from private.raise_wf (e.g. "version_conflict", "invalid_form", "email_mismatch"). */
  hint: string | null;
  /** Short text to show the user. */
  message: string;
  /** Per-field messages for PT422 invalid_form (`{"amount": "Required", "lines.0.qty": "Must be a number"}`). */
  fieldErrors: Record<string, string> | null;
  /** True for a stale write (lock_version mismatch): reload the record and keep the user's input. */
  stale: boolean;
};

type ErrorLike = {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
  status?: number;
  name?: string;
};

export const STALE_MESSAGE = "Someone else changed this record. Reloaded — your input is kept.";

const KIND_BY_CODE: Record<string, RpcErrorKind> = {
  PT401: "unauthorized",
  PT403: "forbidden",
  PT404: "not_found",
  PT409: "conflict",
  PT410: "gone",
  PT422: "invalid",
  PGRST202: "unavailable",
  "42883": "unavailable",
  "42501": "forbidden",
  "23505": "conflict",
  PGRST301: "unauthorized",
};

function parseFieldErrors(details: string | null | undefined): Record<string, string> | null {
  if (!details) return null;
  try {
    const parsed: unknown = JSON.parse(details);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return null;
  }
}

/** Normalises any thrown/returned error into `{ kind, code, hint, message, fieldErrors, stale }`. */
export function parseRpcError(error: unknown): ParsedRpcError {
  if (error === null || error === undefined) {
    return { kind: "unknown", code: null, hint: null, message: "Something went wrong", fieldErrors: null, stale: false };
  }
  if (typeof error === "string") {
    return { kind: "unknown", code: null, hint: null, message: error, fieldErrors: null, stale: false };
  }
  const e = error as ErrorLike;
  const code = e.code ? String(e.code) : null;
  const hint = e.hint ?? null;
  let kind: RpcErrorKind = (code && KIND_BY_CODE[code]) || "unknown";
  if (kind === "unknown" && e.status === 429) kind = "rate_limited";
  if (kind === "unknown" && e.status === 401) kind = "unauthorized";
  if (kind === "unknown" && (e.name === "TypeError" || /failed to fetch|network/i.test(e.message ?? ""))) {
    kind = "unavailable";
  }

  const stale = kind === "conflict" && hint === "version_conflict";
  const fieldErrors = kind === "invalid" && hint === "invalid_form" ? parseFieldErrors(e.details) : null;

  let message = e.message?.trim() || "Something went wrong";
  if (stale) message = STALE_MESSAGE;
  else if (fieldErrors) message = "Fix the highlighted fields.";
  else if (code === "PGRST202" || code === "42883") message = "This feature isn't available yet.";
  else if (kind === "unavailable" && !code) message = "Can't reach the server. Check your connection.";
  else if (code === "42501") message = "You don't have permission to do that.";

  return { kind, code, hint, message, fieldErrors, stale };
}

/** Short user-facing text for an error (the old `errorText`). */
export function errorMessage(error: unknown): string {
  return parseRpcError(error).message;
}
