// Text for a refused request: the catalog title plus the first issue lines and the retry-after, all as clean text.
// The server's own message is never shown.
import { asPlatformError, describeError } from "../../lib/errors.ts";
import { cleanText } from "../connections/config-form.ts";

/** The detail lines of a refusal: the first five type issues (`path: message`) and, when rate limited, the wait. */
export function refusalLines(e: unknown): string[] {
  const d = describeError(e);
  const lines = (d.issues ?? []).slice(0, 5).map((i) => cleanText(i.path ? `${i.path}: ${i.message}` : i.message, 200));
  const err = asPlatformError(e);
  const details = err?.details;
  if (err?.code === "rate_limited" && typeof details === "object" && details !== null) {
    const s = (details as { retryAfterSeconds?: unknown }).retryAfterSeconds;
    if (typeof s === "number" && Number.isFinite(s) && s >= 0) lines.push(`Try again in ${Math.ceil(s)} s`);
  }
  return lines.filter((l) => l !== "");
}

/** One line: the title, then the detail lines. */
export function refusalText(e: unknown): string {
  return [describeError(e).title, ...refusalLines(e)].join(". ");
}
