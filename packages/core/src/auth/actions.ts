/**
 * The auth calls the forms make, over a minimal slice of the Better Auth client (injected, so they are unit-tested
 * without a browser). Every action resolves `{ error }` with a user-facing message, never throws.
 */

type Result<T = unknown> = Promise<{ data?: T | null; error?: { message?: string; status?: number } | null }>;

export type AuthActionsClient = {
  signIn: {
    email(input: { email: string; password: string }): Result;
    magicLink(input: { email: string; callbackURL?: string }): Result;
  };
  signUp: {
    email(input: {
      name: string;
      email: string;
      password: string;
      callbackURL?: string;
      fetchOptions?: { headers: Record<string, string> };
    }): Result<{ token?: string | null }>;
  };
  /** The `twoFactorClient` plugin (SP1-01): present on the browser client, absent on clients that never sign in with a code. */
  twoFactor?: {
    verifyTotp(input: { code: string }): Result;
    verifyBackupCode(input: { code: string }): Result;
  };
  requestPasswordReset(input: { email: string; redirectTo?: string }): Result;
  resetPassword(input: { newPassword: string; token: string }): Result;
  changePassword(input: { newPassword: string; currentPassword: string; revokeOtherSessions?: boolean }): Result;
};

export type ActionResult = { error?: string };

const FALLBACK = "Something went wrong. Try again.";

async function run(call: () => Result): Promise<ActionResult & { data?: unknown }> {
  try {
    const { data, error } = await call();
    if (error) return { error: error.message || FALLBACK };
    return { data };
  } catch (e) {
    return { error: e instanceof Error && e.message ? e.message : FALLBACK };
  }
}

/**
 * `needsSecondFactor` is set when the account has a second factor on: the server answers `twoFactorRedirect` and opens no
 * session until a code is verified (`verifyTotp` / `verifyBackupCode`).
 */
export function signInWithPassword(client: AuthActionsClient, input: { email: string; password: string }): Promise<ActionResult & { needsSecondFactor?: boolean }> {
  return run(() => client.signIn.email(input)).then(({ error, data }) =>
    (data as { twoFactorRedirect?: boolean } | null | undefined)?.twoFactorRedirect === true ? { error, needsSecondFactor: true } : { error },
  );
}

export type SecondFactorResult = ActionResult & { /** The challenge is gone (cookie expired): start again from the password. */ restart?: boolean };

/**
 * What to tell a person whose code was refused. Only the server's known answers are mapped; anything else is the generic
 * line, so neither a raw error nor the code they typed is ever shown or logged.
 * `totp_reused` / `backup_code_reused` are the one-use rule (docs/reference/features/mfa.md).
 */
export function secondFactorMessage(error: { message?: string; status?: number; code?: string }): SecondFactorResult {
  const m = (error.message ?? "").trim().toLowerCase();
  if (m === "totp_reused") return { error: "That code was already used. Wait for the next code and try again." };
  if (m === "backup_code_reused") return { error: "That recovery code was already used. Use another one." };
  // Match on the stable error code first; the English text is only a fallback for older responses.
  const code = error.code ?? "";
  if (code === "INVALID_TWO_FACTOR_COOKIE" || m === "invalid two factor cookie") {
    return { error: "Your sign-in took too long. Enter your password again.", restart: true };
  }
  // The 6th wrong try expires the challenge on the server: only the password step can start a new one.
  if (code === "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE") return { error: "Too many tries. Enter your password again.", restart: true };
  // The server locks the second factor per user after 10 wrong codes in a row, for 15 minutes (the 429 below is the per-IP limit).
  if (code === "ACCOUNT_TEMPORARILY_LOCKED") return { error: "Too many wrong codes. Try again in about 15 minutes." };
  if (error.status === 429) return { error: "Too many attempts. Wait a minute and try again." };
  if (code === "INVALID_CODE" || m === "invalid code") return { error: "That code is not right. Check it and try again." };
  if (code === "INVALID_BACKUP_CODE" || m === "invalid backup code") return { error: "That recovery code is not right." };
  return { error: FALLBACK };
}

async function verify(call: () => Result): Promise<SecondFactorResult> {
  try {
    const { error } = await call();
    return error ? secondFactorMessage(error) : {};
  } catch {
    return { error: FALLBACK };
  }
}

/** Step two of a sign-in with an authenticator app code (6 digits; spaces are ignored). */
export function verifyTotp(client: AuthActionsClient, input: { code: string }): Promise<SecondFactorResult> {
  const twoFactor = client.twoFactor;
  if (!twoFactor) return Promise.resolve({ error: FALLBACK });
  return verify(() => twoFactor.verifyTotp({ code: input.code.replace(/\s+/g, "") }));
}

/** Step two with a recovery code (each works once). */
export function verifyBackupCode(client: AuthActionsClient, input: { code: string }): Promise<SecondFactorResult> {
  const twoFactor = client.twoFactor;
  if (!twoFactor) return Promise.resolve({ error: FALLBACK });
  return verify(() => twoFactor.verifyBackupCode({ code: input.code.trim() }));
}

export function sendMagicLink(client: AuthActionsClient, input: { email: string; callbackURL: string }): Promise<ActionResult> {
  return run(() => client.signIn.magicLink(input)).then(({ error }) => ({ error }));
}

/**
 * Sign-up is by invitation only: the invite token (from the `/invite/<token>` link) travels in `x-invite-token`, and the
 * server refuses a sign-up without a pending invitation for that address. `signedIn` is true when the sign-up opened a
 * session (no email verification required); otherwise a mail was sent.
 */
export async function signUpWithPassword(
  client: AuthActionsClient,
  input: { name: string; email: string; password: string; callbackURL: string; inviteToken?: string | null },
): Promise<ActionResult & { signedIn?: boolean }> {
  const { inviteToken, ...body } = input;
  const { data, error } = await run(() =>
    client.signUp.email(inviteToken ? { ...body, fetchOptions: { headers: { "x-invite-token": inviteToken } } } : body),
  );
  if (error) return { error };
  return { signedIn: !!(data as { token?: string | null } | null | undefined)?.token };
}

export function requestPasswordReset(client: AuthActionsClient, input: { email: string; redirectTo: string }): Promise<ActionResult> {
  return run(() => client.requestPasswordReset(input)).then(({ error }) => ({ error }));
}

export function resetPassword(client: AuthActionsClient, input: { newPassword: string; token: string }): Promise<ActionResult> {
  return run(() => client.resetPassword(input)).then(({ error }) => ({ error }));
}

export function changePassword(client: AuthActionsClient, input: { newPassword: string; currentPassword: string }): Promise<ActionResult> {
  return run(() => client.changePassword({ ...input, revokeOtherSessions: true })).then(({ error }) => ({ error }));
}
