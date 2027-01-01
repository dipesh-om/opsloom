import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { inviteTokenOf } from "./invite-token.ts";
import {
  changePassword,
  requestPasswordReset,
  resetPassword,
  sendMagicLink,
  signInWithPassword,
  secondFactorMessage,
  signUpWithPassword,
  verifyBackupCode,
  verifyTotp,
  type AuthActionsClient,
} from "./actions.ts";

type Call = [string, unknown];
function fakeClient(opts: { error?: { message?: string }; signUpToken?: string | null; throws?: boolean } = {}) {
  const calls: Call[] = [];
  const answer = (name: string) => async (input: unknown) => {
    calls.push([name, input]);
    if (opts.throws) throw new Error("offline");
    return opts.error ? { data: null, error: opts.error } : { data: name === "signUp.email" ? { token: opts.signUpToken ?? null } : {}, error: null };
  };
  const client = {
    signIn: { email: answer("signIn.email"), magicLink: answer("signIn.magicLink") },
    signUp: { email: answer("signUp.email") },
    requestPasswordReset: answer("requestPasswordReset"),
    resetPassword: answer("resetPassword"),
    changePassword: answer("changePassword"),
  } as unknown as AuthActionsClient;
  return { client, calls };
}

describe("[security] forms call the right authClient methods", () => {
  test("password sign-in -> signIn.email", async () => {
    const { client, calls } = fakeClient();
    assert.deepEqual(await signInWithPassword(client, { email: "a@b.c", password: "pw" }), { error: undefined });
    assert.deepEqual(calls, [["signIn.email", { email: "a@b.c", password: "pw" }]]);
  });

  test("magic link -> signIn.magicLink with the callback URL", async () => {
    const { client, calls } = fakeClient();
    await sendMagicLink(client, { email: "a@b.c", callbackURL: "http://x/auth/callback?next=%2F" });
    assert.deepEqual(calls, [["signIn.magicLink", { email: "a@b.c", callbackURL: "http://x/auth/callback?next=%2F" }]]);
  });

  test("sign-up -> signUp.email with name; signedIn only when a token comes back", async () => {
    const input = { name: "Al", email: "a@b.c", password: "longenough1", callbackURL: "http://x/auth/callback" };
    const mail = fakeClient({ signUpToken: null });
    assert.equal((await signUpWithPassword(mail.client, input)).signedIn, false);
    assert.deepEqual(mail.calls, [["signUp.email", input]]);
    assert.equal((await signUpWithPassword(fakeClient({ signUpToken: "t" }).client, input)).signedIn, true);
  });

  test("sign-up sends the invite token as x-invite-token (sign-up is by invitation only)", async () => {
    const { client, calls } = fakeClient({ signUpToken: "t" });
    await signUpWithPassword(client, { name: "Al", email: "a@b.c", password: "longenough1", callbackURL: "http://x/cb", inviteToken: "ab".repeat(32) });
    assert.deepEqual(calls, [
      ["signUp.email", { name: "Al", email: "a@b.c", password: "longenough1", callbackURL: "http://x/cb", fetchOptions: { headers: { "x-invite-token": "ab".repeat(32) } } }],
    ]);
  });

  test("only an /invite/<64 hex> next opens the sign-up card", () => {
    const tok = "0f".repeat(32);
    assert.equal(inviteTokenOf(`/invite/${tok}`), tok);
    assert.equal(inviteTokenOf(`http://127.0.0.1:3001/invite/${tok.toUpperCase()}?x=1`), tok);
    for (const n of [null, undefined, "", "/", "/w/acme", "/invite/short", `/invite/${tok}/extra`, `/x/invite/${tok}`]) assert.equal(inviteTokenOf(n), null);
  });

  test("reset request -> requestPasswordReset with redirectTo", async () => {
    const { client, calls } = fakeClient();
    await requestPasswordReset(client, { email: "a@b.c", redirectTo: "http://x/auth/update-password" });
    assert.deepEqual(calls, [["requestPasswordReset", { email: "a@b.c", redirectTo: "http://x/auth/update-password" }]]);
  });

  test("update password: token -> resetPassword; signed in -> changePassword revoking other sessions", async () => {
    const a = fakeClient();
    await resetPassword(a.client, { newPassword: "newpassword1", token: "tok" });
    assert.deepEqual(a.calls, [["resetPassword", { newPassword: "newpassword1", token: "tok" }]]);
    const b = fakeClient();
    await changePassword(b.client, { newPassword: "newpassword1", currentPassword: "old" });
    assert.deepEqual(b.calls, [["changePassword", { newPassword: "newpassword1", currentPassword: "old", revokeOtherSessions: true }]]);
  });

  test("error mapping: the server message, a fallback, or the thrown message", async () => {
    assert.deepEqual(await signInWithPassword(fakeClient({ error: { message: "Invalid email or password" } }).client, { email: "a", password: "b" }), {
      error: "Invalid email or password",
    });
    assert.deepEqual(await signInWithPassword(fakeClient({ error: {} }).client, { email: "a", password: "b" }), { error: "Something went wrong. Try again." });
    assert.deepEqual(await signInWithPassword(fakeClient({ throws: true }).client, { email: "a", password: "b" }), { error: "offline" });
  });
});

describe("[security] second factor at sign-in (SP1-01)", () => {
  const twoFactorClient = (answer: { data?: unknown; error?: { message?: string; status?: number } | null; throws?: boolean }) => {
    const calls: Call[] = [];
    const call = (name: string) => async (input: unknown) => {
      calls.push([name, input]);
      if (answer.throws) throw new Error("offline");
      return { data: answer.data ?? null, error: answer.error ?? null };
    };
    const client = { signIn: { email: call("signIn.email") }, twoFactor: { verifyTotp: call("verifyTotp"), verifyBackupCode: call("verifyBackupCode") } } as unknown as AuthActionsClient;
    return { client, calls };
  };

  test("a password sign-in that answers twoFactorRedirect asks for the second factor (no error)", async () => {
    const { client } = twoFactorClient({ data: { twoFactorRedirect: true } });
    assert.deepEqual(await signInWithPassword(client, { email: "a@b.c", password: "pw" }), { error: undefined, needsSecondFactor: true });
  });

  test("a plain sign-in does not ask for it", async () => {
    const { client } = twoFactorClient({ data: { token: "t" } });
    assert.deepEqual(await signInWithPassword(client, { email: "a@b.c", password: "pw" }), { error: undefined });
  });

  test("verifyTotp posts the code only (no trust-device flag) and strips spaces", async () => {
    const { client, calls } = twoFactorClient({});
    assert.deepEqual(await verifyTotp(client, { code: " 123 456 " }), {});
    assert.deepEqual(calls, [["verifyTotp", { code: "123456" }]]);
  });

  test("verifyBackupCode posts the code as typed (trimmed)", async () => {
    const { client, calls } = twoFactorClient({});
    await verifyBackupCode(client, { code: "  abcde-12345 " });
    assert.deepEqual(calls, [["verifyBackupCode", { code: "abcde-12345" }]]);
  });

  test("a reused TOTP code says so, plainly", async () => {
    const { client } = twoFactorClient({ error: { message: "totp_reused", status: 401 } });
    assert.deepEqual(await verifyTotp(client, { code: "123456" }), { error: "That code was already used. Wait for the next code and try again." });
  });

  test("a reused recovery code says so, plainly", async () => {
    const { client } = twoFactorClient({ error: { message: "backup_code_reused", status: 401 } });
    assert.deepEqual(await verifyBackupCode(client, { code: "abcde-12345" }), { error: "That recovery code was already used. Use another one." });
  });

  test("the message map: wrong code, rate limit, expired challenge (back to the password step), unknown text, no text", () => {
    assert.equal(secondFactorMessage({ message: "Invalid code", status: 401 }).error, "That code is not right. Check it and try again.");
    assert.equal(secondFactorMessage({ message: "Invalid backup code", status: 401 }).error, "That recovery code is not right.");
    assert.equal(secondFactorMessage({ status: 429 }).error, "Too many attempts. Wait a minute and try again.");
    assert.deepEqual(secondFactorMessage({ message: "Invalid two factor cookie", status: 401 }), { error: "Your sign-in took too long. Enter your password again.", restart: true });
    assert.equal(secondFactorMessage({ message: "something odd" }).error, "Something went wrong. Try again.");
    assert.equal(secondFactorMessage({}).error, "Something went wrong. Try again.");
    assert.deepEqual(secondFactorMessage({ code: "INVALID_TWO_FACTOR_COOKIE", message: "x" }), { error: "Your sign-in took too long. Enter your password again.", restart: true });
    assert.deepEqual(secondFactorMessage({ code: "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", message: "Too many attempts. Please request a new code.", status: 400 }), { error: "Too many tries. Enter your password again.", restart: true });
    assert.equal(secondFactorMessage({ code: "INVALID_CODE", message: "localised text" }).error, "That code is not right. Check it and try again.");
    assert.equal(secondFactorMessage({ code: "INVALID_BACKUP_CODE", message: "localised text" }).error, "That recovery code is not right.");
    assert.equal(secondFactorMessage({ code: "ACCOUNT_TEMPORARILY_LOCKED", status: 429 }).error, "Too many wrong codes. Try again in about 15 minutes.");
  });

  test("a network failure is the generic message, never the raw error", async () => {
    const { client } = twoFactorClient({ throws: true });
    assert.deepEqual(await verifyTotp(client, { code: "123456" }), { error: "Something went wrong. Try again." });
  });

  test("a code never reaches an error message", async () => {
    const { client } = twoFactorClient({ error: { message: "Invalid code 123456", status: 401 } });
    const r = await verifyTotp(client, { code: "123456" });
    assert.ok(!JSON.stringify(r).includes("123456"));
  });
});
