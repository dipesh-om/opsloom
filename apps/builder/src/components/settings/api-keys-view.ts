// Pure rules of the API keys settings page (CE-I5): create-form checks mirroring `CreateApiKeyRequestSchema`, the revoke reason,
// and list presentation. The server re-validates everything; this only keeps a bad request from being sent.
import { API_KEY_MAX_EXPIRY_DAYS, type ApiKeyDTO, type ApiKeyScope, type ApiKeySigningMode } from "@wb/types";

export const SCOPE_LABEL: Record<ApiKeyScope, string> = {
  "leads:write": "Create leads",
  "rows:read": "Read rows",
  "rows:write": "Write rows",
  "payments:ops": "Payment operations",
  "migration:write": "Import (migration window)",
  "config:read": "Read workspace configuration",
  "config:plan": "Plan configuration changes",
  "config:apply": "Apply configuration changes",
  "actor:on_behalf_of": "Name the person a call acts for",
};

export const SIGNING_LABEL: Record<ApiKeySigningMode, string> = {
  off: "Off",
  optional: "Optional",
  required: "Required",
};

export const SIGNING_HELP: Record<ApiKeySigningMode, string> = {
  off: "No signing secret; the key alone authenticates a call.",
  optional: "A signature header is verified when present, and never ignored.",
  required: "Every request must carry a valid HMAC signature.",
};

const NAME_MAX = 80;
const REASON_MAX = 500;

export function createKeyError(v: { name: string; scopes: readonly string[]; expiresInDays: number | null }): string | null {
  const name = v.name.trim();
  if (!name) return "Give the key a name";
  if (name.length > NAME_MAX) return `The name can be at most ${NAME_MAX} characters`;
  if (v.scopes.length === 0) return "Pick at least one scope";
  if (v.expiresInDays === null || v.expiresInDays < 1 || v.expiresInDays > API_KEY_MAX_EXPIRY_DAYS) return `Expiry must be 1 to ${API_KEY_MAX_EXPIRY_DAYS} days`;
  return null;
}

export function parseExpiryDays(text: string): number | null {
  const t = text.trim();
  return /^\d+$/.test(t) ? Number(t) : null;
}

export function revokeReasonError(reason: string): string | null {
  const r = reason.trim();
  if (!r) return "A reason is required";
  if (r.length > REASON_MAX) return `The reason can be at most ${REASON_MAX} characters`;
  return null;
}

/**
 * Only an active key that signs can rotate its signing secret: a revoked or expired one is refused (409), and a key with
 * signing off has no secret to replace (the server would quietly turn signing on instead).
 */
export function canRotate(k: Pick<ApiKeyDTO, "status" | "signing">): boolean {
  return k.status === "active" && k.signing !== "off";
}

const DAY = 86_400_000;

export function expiryNote(k: Pick<ApiKeyDTO, "status" | "expiresAt">, now: number): string {
  if (k.status === "revoked") return "revoked";
  if (k.status === "expired") return "expired";
  const days = Math.ceil((Date.parse(k.expiresAt) - now) / DAY);
  if (days <= 0) return "today";
  return days === 1 ? "tomorrow" : `in ${days} days`;
}

const ORDER: Record<ApiKeyDTO["status"], number> = { active: 0, expired: 1, revoked: 2 };

/** Active keys first, then expired, then revoked; newest first within each. */
export function sortKeys(keys: readonly ApiKeyDTO[]): ApiKeyDTO[] {
  return [...keys].sort((a, b) => ORDER[a.status] - ORDER[b.status] || (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}
