// Pure helpers of the Payments page (SP1-02): the same checks the server runs on install, so a form is refused before it is sent.
import { PAYMENT_KEY_ID_RE, type PaymentEnvironment, type PaymentEventOutcome, type PaymentProvider } from "@wb/types";

export const PROVIDER_LABEL: Record<PaymentProvider, string> = { razorpay: "Razorpay", cashfree: "Cashfree" };
export const ENVIRONMENT_LABEL: Record<PaymentEnvironment, string> = { sandbox: "Sandbox", live: "Live" };
export const KEY_ID_HINT: Record<PaymentProvider, string> = { razorpay: "The key id, starting rzp_test_ or rzp_live_", cashfree: "The client id (app id)" };
export const SECRET_LABEL: Record<PaymentProvider, string> = { razorpay: "Key secret", cashfree: "Client secret" };
export const OUTCOME_LABEL: Record<PaymentEventOutcome, string> = {
  applied: "Applied",
  stale: "Stale",
  unmatched: "Unmatched",
  terminal_mismatch: "Terminal mismatch",
  underpaid: "Underpaid",
  recorded: "Recorded",
  pending: "Pending verification",
  ledger_failed: "Ledger refused",
};
/** The overlap the server keeps for a replaced Cashfree client secret and a rotated Razorpay webhook secret. */
export const OVERLAP_MINUTES = 30;

export interface InstallForm {
  provider: PaymentProvider;
  environment: PaymentEnvironment;
  name: string;
  keyId: string;
  secret: string;
}

export type InstallFieldErrors = Partial<Record<"name" | "keyId" | "secret", string>>;

/** Every problem with an install form, by field. The secret is never trimmed (spaces can belong to it). */
export function installFieldErrors(f: InstallForm): InstallFieldErrors {
  const out: InstallFieldErrors = {};
  if (!f.name.trim()) out.name = "Give the connector a name";
  const keyId = f.keyId.trim();
  if (!keyId) out.keyId = "Enter the key id";
  else if (keyId.length > 128) out.keyId = "The key id is at most 128 characters";
  else if (!PAYMENT_KEY_ID_RE.test(keyId)) out.keyId = "The key id may only contain letters, digits, _ and -";
  else if (f.provider === "razorpay") {
    const prefix = f.environment === "live" ? "rzp_live_" : "rzp_test_";
    if (!keyId.startsWith(prefix) || keyId.length <= prefix.length) out.keyId = `A ${f.environment} Razorpay key id starts with ${prefix}`;
  }
  if (!f.secret) out.secret = "Enter the secret";
  return out;
}

/** The first problem with an install form, or null. */
export function installError(f: InstallForm): string | null {
  const e = installFieldErrors(f);
  return e.name ?? e.keyId ?? e.secret ?? null;
}

export function replaceSecretError(secret: string): string | null {
  return secret ? null : "Enter the new secret";
}

/** Live connectors are the workspace owner's (the server enforces it): everyone else sees them read-only and cannot pick Live. */
export const canManageLive = (role: string): boolean => role === "owner";
