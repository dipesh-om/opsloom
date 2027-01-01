/**
 * Account security (SP1-01 UI PR 2): the second-factor calls the settings page makes, over a minimal slice of the Better Auth
 * client (injected, so they are unit-tested without a browser), plus the pure flow state of enrol / regenerate / disable.
 * Every action resolves a user-facing `error`, never throws, and never echoes a password or a code.
 * Recovery codes exist only in this flow's state (memory): not in a URL, storage, a log or a query cache.
 */

type Err = { message?: string; status?: number; code?: string };
type Result<T = unknown> = Promise<{ data?: T | null; error?: Err | null }>;

export type SecurityClient = {
  twoFactor: {
    enable(input: { password: string }): Result<{ method?: string; totpURI?: string; backupCodes?: string[] }>;
    disable(input: { password: string }): Result;
    generateBackupCodes(input: { password: string }): Result<{ backupCodes?: string[] }>;
    verifyTotp(input: { code: string }): Result;
  };
};

const FALLBACK = "Something went wrong. Try again.";

export type SecurityActionError = {
  error: string;
  /** The session was not opened with a code: the person must sign in again with it. */
  needsCode?: boolean;
  /** The page was out of date (the factor is already on / off): reload the status. */
  refresh?: boolean;
};

/** Better Auth's answers mapped to plain words: by `code` first, English text only as a fallback. Anything else is the generic line. */
export function securityMessage(error: Err): SecurityActionError {
  const m = (error.message ?? "").trim().toLowerCase();
  const code = error.code ?? "";
  if (m === "mfa_required") {
    return { error: "This session was not opened with a code. Sign out, then sign in again with your code to change these settings.", needsCode: true };
  }
  if (code === "mfa_required_by_policy" || m === "mfa_required_by_policy") {
    return { error: "A workspace you belong to requires two-step verification, so it cannot be turned off.", refresh: true };
  }
  if (m === "totp_reused") return { error: "That code was already used. Wait for the next code and try again." };
  if (code === "TOTP_ALREADY_ENABLED") return { error: "Two-step verification is already on for this account.", refresh: true };
  if (code === "TOTP_NOT_ENABLED") return { error: "Two-step verification is already off for this account.", refresh: true };
  if (code === "INVALID_PASSWORD" || m === "invalid password") return { error: "That password is not right." };
  if (code === "ACCOUNT_TEMPORARILY_LOCKED" || error.status === 429) return { error: "Too many attempts. Wait a minute and try again." };
  if (code === "INVALID_CODE" || m === "invalid code") return { error: "That code is not right. Check it and try again." };
  return { error: FALLBACK };
}

async function run<T>(call: () => Result<T>): Promise<{ data?: T | null } | SecurityActionError> {
  try {
    const { data, error } = await call();
    return error ? securityMessage(error) : { data };
  } catch {
    return { error: FALLBACK };
  }
}

/** The setup key (base32 secret) inside an `otpauth://` URI, or null. */
export function secretOfTotpUri(uri: string): string | null {
  try {
    return new URL(uri).searchParams.get("secret") || null;
  } catch {
    return null;
  }
}

/** `JBSWY3DPEHPK3PXP` → `JBSW Y3DP EHPK 3PXP` (easier to read and type). */
export const formatSetupKey = (secret: string): string => secret.replace(/\s+/g, "").replace(/(.{4})(?=.)/g, "$1 ");

/** The text of the "download" file: a note and the codes, nothing about the account. */
export function recoveryCodesFile(codes: string[], appName: string): string {
  return [`${appName} recovery codes`, "Each code works once. Keep them somewhere safe and private.", "", ...codes, ""].join("\n");
}

export type EnableResult = { totpURI?: string; secret?: string; backupCodes?: string[]; error?: string; needsCode?: boolean; refresh?: boolean };

/** Step one of enrolling: the password makes the setup key and the recovery codes. The factor is not on until a code is confirmed. */
export async function enableTwoFactor(client: SecurityClient, input: { password: string }): Promise<EnableResult> {
  const r = await run(() => client.twoFactor.enable({ password: input.password }));
  if ("error" in r) return r;
  const totpURI = r.data?.totpURI;
  const secret = totpURI ? secretOfTotpUri(totpURI) : null;
  const backupCodes = r.data?.backupCodes;
  if (!totpURI || !secret || !Array.isArray(backupCodes)) return { error: FALLBACK };
  return { totpURI, secret, backupCodes };
}

/** Step two: a code from the app switches the factor on (the server opens the `aal2` session made by this verification). */
export async function confirmTwoFactor(client: SecurityClient, input: { code: string }): Promise<{ error?: string }> {
  const r = await run(() => client.twoFactor.verifyTotp({ code: input.code.replace(/\s+/g, "") }));
  return "error" in r ? { error: r.error } : {};
}

export async function regenerateRecoveryCodes(client: SecurityClient, input: { password: string }): Promise<{ backupCodes?: string[]; error?: string; needsCode?: boolean; refresh?: boolean }> {
  const r = await run(() => client.twoFactor.generateBackupCodes({ password: input.password }));
  if ("error" in r) return r;
  const backupCodes = r.data?.backupCodes;
  return Array.isArray(backupCodes) ? { backupCodes } : { error: FALLBACK };
}

/** The server replaces this session and ends the others; the browser keeps the cookie of the answer (Set-Cookie). */
export async function disableTwoFactor(client: SecurityClient, input: { password: string }): Promise<{ error?: string; needsCode?: boolean; refresh?: boolean }> {
  const r = await run(() => client.twoFactor.disable({ password: input.password }));
  return "error" in r ? r : {};
}

export type SecurityFlow =
  | { step: "idle" }
  | { step: "enrol_password" }
  | { step: "enrol_confirm"; totpURI: string; secret: string; codes: string[] }
  | { step: "codes"; codes: string[]; reason: "enrolled" | "regenerated" }
  | { step: "regenerate_password" }
  | { step: "disable_confirm" };

export type SecurityFlowAction =
  | { type: "start_enrol" }
  | { type: "enrol_started"; totpURI: string; secret: string; backupCodes: string[] }
  | { type: "confirmed" }
  | { type: "start_regenerate" }
  | { type: "regenerated"; codes: string[] }
  | { type: "start_disable" }
  | { type: "disabled" }
  | { type: "acknowledged" }
  | { type: "cancel" };

/**
 * Enrol: password → confirm (codes held, factor still off) → codes shown once → acknowledged (gone). Cancel before the
 * confirm drops the held codes. A step cannot be skipped: an action outside its step changes nothing.
 */
export function securityFlowReducer(state: SecurityFlow, action: SecurityFlowAction): SecurityFlow {
  switch (action.type) {
    case "start_enrol":
      return state.step === "idle" ? { step: "enrol_password" } : state;
    case "enrol_started":
      return state.step === "enrol_password" ? { step: "enrol_confirm", totpURI: action.totpURI, secret: action.secret, codes: action.backupCodes } : state;
    case "confirmed":
      return state.step === "enrol_confirm" ? { step: "codes", codes: state.codes, reason: "enrolled" } : state;
    case "start_regenerate":
      return state.step === "idle" ? { step: "regenerate_password" } : state;
    case "regenerated":
      return state.step === "regenerate_password" ? { step: "codes", codes: action.codes, reason: "regenerated" } : state;
    case "start_disable":
      return state.step === "idle" ? { step: "disable_confirm" } : state;
    case "disabled":
      return state.step === "disable_confirm" ? { step: "idle" } : state;
    case "acknowledged":
      return state.step === "codes" ? { step: "idle" } : state;
    case "cancel":
      return state.step === "codes" ? state : { step: "idle" };
  }
}
