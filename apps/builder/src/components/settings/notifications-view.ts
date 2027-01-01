// Pure rules of the Settings > Notifications page (SP1-06): template tokens and draft checks mirroring the server's
// `extractVariables`, the per-role defaults checks, and delivery presentation. The server re-validates everything.
import { isSecurityPurpose, TEMPLATE_VARIABLE_RE, type DeliveryStatus, type NotificationPreference, type TemplateChannel } from "@wb/types";
import type { StatusTone } from "@wb/ui/blocks/status-badge";

export const CHANNEL_LABEL: Record<TemplateChannel, string> = { sms: "SMS", whatsapp: "WhatsApp", email: "Email" };

export const DELIVERY_LABEL: Record<DeliveryStatus, string> = {
  queued: "Queued",
  sending: "Sending",
  retrying: "Retrying",
  sent: "Sent",
  failed: "Failed",
  dead: "Gave up",
  skipped: "Skipped",
};

export const DELIVERY_TONE: Record<DeliveryStatus, StatusTone> = {
  queued: "neutral",
  sending: "info",
  retrying: "warning",
  sent: "success",
  failed: "danger",
  dead: "danger",
  skipped: "neutral",
};

/** A delivery still on its way (worth polling): it has not reached a final status. */
export const isOpenDelivery = (s: DeliveryStatus): boolean => s === "queued" || s === "sending" || s === "retrying";

const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;
const TOKEN_HELP = "Use a lowercase name: letters, digits and underscores, starting with a letter.";

/** The distinct `{{name}}` placeholders of the subject then the body, first-seen order (well-formed ones only). */
export function extractTokens(subject: string | null | undefined, body: string): string[] {
  const names: string[] = [];
  for (const text of [subject ?? "", body]) for (const m of text.matchAll(PLACEHOLDER)) if (TEMPLATE_VARIABLE_RE.test(m[1]!) && !names.includes(m[1]!)) names.push(m[1]!);
  return names;
}

export function tokenError(name: string): string | null {
  if (!name) return "Enter a token name.";
  return TEMPLATE_VARIABLE_RE.test(name) ? null : TOKEN_HELP;
}

/** Replaces the selection `[start, end)` of `text` with `{{name}}`; `caret` is just after it. */
export function insertToken(text: string, start: number, end: number, name: string): { text: string; caret: number } {
  const token = `{{${name}}}`;
  return { text: text.slice(0, start) + token + text.slice(end), caret: start + token.length };
}

/** Sample values for a preview: what was typed, else a visible `sample_<name>`. */
export function previewValues(tokens: readonly string[], typed: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(tokens.map((t) => [t, typed[t] || `sample_${t}`]));
}

/** The first problem with a draft, or null. Same rules as the server (email needs a subject, the others send none). */
export function draftError(channel: TemplateChannel, subject: string, body: string): string | null {
  if (channel === "email" && !subject.trim()) return "An email needs a subject.";
  if (channel !== "email" && subject.trim()) return "SMS and WhatsApp messages have no subject.";
  if (!body.trim()) return "Write the message body.";
  for (const text of [subject, body]) {
    const bad = [...text.matchAll(PLACEHOLDER)].find((m) => !TEMPLATE_VARIABLE_RE.test(m[1]!));
    if (bad) return `{{${bad[1]}}} is not a valid placeholder. ${TOKEN_HELP}`;
    if (/\{\{\{|\}\}\}/.test(text) || /\{\{|\}\}/.test(text.replace(PLACEHOLDER, ""))) return "A {{ or }} is not part of a valid {{name}} placeholder.";
  }
  return null;
}

export const ruleKey = (p: Pick<NotificationPreference, "roleKey" | "purpose" | "channel">): string => `${p.roleKey}|${p.purpose}|${p.channel}`;

/** Why a new default rule for `purpose` cannot be added, or null. */
export function addPurposeError(purpose: string, _existing: readonly NotificationPreference[]): string | null {
  if (!purpose) return "Enter a purpose.";
  if (!/^[a-z][a-z0-9_.]{0,39}$/.test(purpose)) return "Use lowercase letters, digits, dots and underscores, starting with a letter (40 characters at most).";
  if (isSecurityPurpose(purpose)) return "Security messages (codes, sign-in, password reset) are always sent and cannot be switched off.";
  return null;
}

/**
 * Whether the editor holds changes a save would store. Compared with the open draft, or (no draft) with the latest version,
 * so a published template that was not touched is not "dirty" and cannot spawn a draft or an identical new version.
 */
export function isEdited(
  from: { subject: string | null; body: string; note?: string | null } | undefined,
  hasDraft: boolean,
  now: { subject: string; body: string; note: string },
): boolean {
  if (!from) return true;
  return now.subject !== (from.subject ?? "") || now.body !== from.body || now.note !== (hasDraft ? (from.note ?? "") : "");
}

/** The reason line of a delivery: a skipped one says who switched it off (no raw code); a failed one keeps the server's code and text. */
export function deliveryReason(d: { status: DeliveryStatus; errorCode: string | null; error: string | null }): string | null {
  if (d.status === "skipped" && d.errorCode === "preference_off") {
    return d.error?.includes("recipient") ? "Not sent: the recipient switched this off." : "Not sent: a role default switches this off.";
  }
  if (!d.error) return null;
  return `${d.errorCode ? `${d.errorCode}: ` : ""}${d.error}`;
}
