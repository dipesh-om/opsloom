// Copy for the access screens: the codes whose server message says what to do (which role, which table) show it.
import { SupersededError } from "./edit-queue.ts";
import { asPlatformError, describeError } from "../../lib/errors.ts";

const SERVER_MESSAGE = new Set(["not_grantable", "scope_not_compilable"]);

export function accessErrorText(e: unknown): string {
  if (e instanceof SupersededError) return e.message;
  const err = asPlatformError(e);
  const message = (e as { message?: unknown } | null)?.message;
  if (err && SERVER_MESSAGE.has(err.code) && typeof message === "string" && message.trim()) return message;
  return describeError(e).title;
}
