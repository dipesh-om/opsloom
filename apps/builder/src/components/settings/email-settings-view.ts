// Settings > Email (A7): the form's draft, the PUT body and the wording. Pure, so it is unit-tested. The password and the
// username are write-only: a draft never starts with either, and a PUT leaves them out unless the user typed or cleared one.
import type { EmailSettings, EmailSettingsPut, EmailSettingsSecurity } from "@wb/types";
import { cleanText } from "../connections/config-form.ts";
import { asPlatformError, describeError } from "../../lib/errors.ts";

export const PORTS = [25, 465, 587, 2525] as const;
export const SECURITY_LABEL: Record<EmailSettingsSecurity, string> = { tls: "TLS (implicit)", starttls: "STARTTLS", "plain-local": "Plain (local development only)" };
const CONTROL = /[\u0000-\u001f\u007f]/;
const PASSWORD_AGAIN = "Enter the password again: the connection changed.";

export type EmailDraft = {
  host: string;
  port: string;
  security: EmailSettingsSecurity;
  from: string;
  /** Typed only when the user is replacing it; empty = keep the stored one. */
  username: string;
  password: string;
  clearUsername: boolean;
  clearPassword: boolean;
};

export type EmailErrors = Partial<Record<"host" | "port" | "security" | "from" | "username" | "password", string>>;

export function draftOf(s: EmailSettings): EmailDraft {
  return { host: s.host ?? "", port: String(s.port ?? 465), security: s.security ?? "tls", from: s.from ?? "", username: "", password: "", clearUsername: false, clearPassword: false };
}

const port = (d: EmailDraft): number => Number(d.port);

export function putBodyOf(d: EmailDraft): EmailSettingsPut {
  const body: EmailSettingsPut = { host: d.host.trim(), port: port(d) as EmailSettingsPut["port"], security: d.security, from: d.from.trim() };
  if (d.clearUsername) body.username = null;
  else if (d.username !== "") body.username = d.username;
  if (d.clearPassword) body.password = null;
  else if (d.password !== "") body.password = d.password;
  return body;
}

export function isUnsaved(stored: EmailSettings, d: EmailDraft): boolean {
  const base = draftOf(stored);
  return d.host.trim().toLowerCase() !== base.host.toLowerCase() || d.port !== base.port || d.security !== base.security || d.from.trim() !== base.from || d.username !== "" || d.password !== "" || d.clearUsername || d.clearPassword;
}

/** What the server would refuse, caught before anything is sent. */
export function validate(stored: EmailSettings, d: EmailDraft): EmailErrors {
  const e: EmailErrors = {};
  if (d.host.trim() === "") e.host = "Enter the mail server's host name.";
  else if (d.host.trim().length > 253) e.host = "That host name is too long.";
  if (!(PORTS as readonly number[]).includes(port(d))) e.port = "Use port 25, 465, 587 or 2525.";
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$|^[^<>]*<[^\s@<>]+@[^\s@<>]+>$/.test(d.from.trim())) e.from = "Enter an email address, like ops@yourcompany.com.";
  if (d.username.length > 256) e.username = "That username is too long.";
  else if (CONTROL.test(d.username)) e.username = "The username can't contain control characters.";
  if (d.password.length > 1024) e.password = "That password is too long.";
  else if (CONTROL.test(d.password)) e.password = "The password can't contain line breaks or control characters.";
  if (d.from.trim().length > 320) e.from = "That address is too long.";
  // keeping the stored password is only allowed while nothing that goes into the connection moves
  const moved = stored.hasPassword && (d.host.trim().toLowerCase() !== (stored.host ?? "").toLowerCase() || port(d) !== stored.port || d.security !== stored.security || d.username !== "" || d.clearUsername);
  if (!e.password && moved && d.password === "" && !d.clearPassword) e.password = PASSWORD_AGAIN;
  return e;
}

const FIELDS = ["host", "port", "security", "from", "username", "password"] as const;
const FIELD_LABEL: Record<(typeof FIELDS)[number], string> = { host: "Host", port: "Port", security: "Security", from: "From", username: "Username", password: "Password" };
const isField = (f: unknown): f is keyof EmailErrors => typeof f === "string" && (FIELDS as readonly string[]).includes(f);

/** The first control with an error, in page order: where focus goes after a refused save. */
export function firstInvalid(errors: EmailErrors): keyof EmailErrors | null {
  return FIELDS.find((f) => errors[f] !== undefined) ?? null;
}

/**
 * A refused save or delete as text for the screen. A 422 shows the server's own sentence (these are written for the form,
 * cleaned of control characters) on the field it names, named by `details.field` or by the first zod issue's path; 429 says
 * how long to wait; 403 locks the form (the caller no longer holds the permission).
 */
export function failureOf(e: unknown): { field?: keyof EmailErrors; message: string; locked?: boolean } {
  const err = asPlatformError(e);
  const details = (err?.details ?? {}) as { field?: unknown; reason?: unknown };
  if (err?.code === "rate_limited") {
    const s = (err.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
    return { message: `Too many changes in a short time. Try again in ${typeof s === "number" && Number.isFinite(s) && s >= 0 ? `${Math.ceil(s)} s` : "a moment"}.` };
  }
  if (err?.status === 403) return { message: "You no longer have permission to change email settings. Reload the page.", locked: true };
  if (err?.code === "validation_failed") {
    if (details.field === "password" && details.reason === "password_required") return { field: "password", message: PASSWORD_AGAIN };
    const text = cleanText((e as { message?: unknown } | null)?.message, 200);
    if (isField(details.field)) return { field: details.field, message: text || describeError(e).title };
    const issue = describeError(e).issues?.find((i) => isField(i.path.split(".")[0]));
    if (issue) {
      const field = issue.path.split(".")[0] as keyof EmailErrors;
      return { field, message: `${FIELD_LABEL[field]}: ${cleanText(issue.message, 200)}` };
    }
  }
  return { message: describeError(e).title };
}

export function sourceLabel(source: EmailSettings["source"]): string {
  if (source === "workspace") return "Sending through this workspace's own mail server.";
  if (source === "deployment") return "Sending through the platform's shared sender.";
  return "No email can be sent: neither this workspace nor the platform has a sender.";
}

export function lastTestLabel(t: EmailSettings["lastTest"]): string {
  if (!t) return "Not tested yet";
  if (t.ok) return "Last test succeeded";
  if (t.errorClass === "auth_failed") return "Last test failed: the server refused the sign-in credentials.";
  if (t.errorClass === "unreachable") return "Last test failed: couldn't reach the server.";
  return "Last test failed: the server rejected the message.";
}
