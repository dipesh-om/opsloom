// What the person is told when an upload, a check or an import is refused. The server's sentence is its own and fit to show (it names
// the table right that is missing); anything else gets a plain fallback, never the raw value of whatever was thrown.
import { PlatformHttpError } from "@wb/types";

const MAX = 300;
const FALLBACK = "Something went wrong. Try again.";

export function failureText(e: unknown): string {
  if (!(e instanceof PlatformHttpError) || e.message.trim() === "") return FALLBACK;
  return e.message.length > MAX ? `${e.message.slice(0, MAX)}…` : e.message;
}
