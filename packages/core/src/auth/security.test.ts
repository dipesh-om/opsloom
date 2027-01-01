import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  confirmTwoFactor,
  disableTwoFactor,
  enableTwoFactor,
  formatSetupKey,
  recoveryCodesFile,
  regenerateRecoveryCodes,
  secretOfTotpUri,
  securityFlowReducer,
  securityMessage,
  type SecurityClient,
  type SecurityFlow,
} from "./security.ts";

type Answer = { data?: unknown; error?: { message?: string; status?: number; code?: string } | null; throws?: boolean };
function client(answers: Record<string, Answer> = {}) {
  const calls: [string, unknown][] = [];
  const call = (name: string) => async (input: unknown) => {
    calls.push([name, input]);
    const a = answers[name] ?? {};
    if (a.throws) throw new Error("offline");
    return { data: a.data ?? {}, error: a.error ?? null };
  };
  const c = { twoFactor: { enable: call("enable"), disable: call("disable"), generateBackupCodes: call("generate"), verifyTotp: call("verify") } } as unknown as SecurityClient;
  return { c, calls };
}

describe("[security] account second factor actions (SP1-01)", () => {
  test("enable posts the password and returns the setup key and the recovery codes", async () => {
    const { c, calls } = client({ enable: { data: { totpURI: "otpauth://totp/App:a%40b.c?secret=JBSWY3DPEHPK3PXP&issuer=App", backupCodes: ["aaaaa-11111", "bbbbb-22222"] } } });
    const r = await enableTwoFactor(c, { password: "pw" });
    assert.deepEqual(calls, [["enable", { password: "pw" }]]);
    assert.equal(r.secret, "JBSWY3DPEHPK3PXP");
    assert.deepEqual(r.backupCodes, ["aaaaa-11111", "bbbbb-22222"]);
    assert.ok(r.totpURI?.startsWith("otpauth://totp/"));
  });

  test("a wrong password is said plainly and never echoed", async () => {
    const { c } = client({ enable: { error: { message: "Invalid password", status: 400, code: "INVALID_PASSWORD" } } });
    assert.deepEqual(await enableTwoFactor(c, { password: "secret-pw" }), { error: "That password is not right." });
  });

  test("mfa_required (an enrolled user on a session made without a code) asks for a new sign-in with a code", async () => {
    const { c } = client({ disable: { error: { message: "mfa_required", status: 403 } } });
    const r = await disableTwoFactor(c, { password: "pw" });
    assert.equal(r.needsCode, true);
    assert.match(r.error ?? "", /sign in again with your code/i);
  });

  test("mfa_required_by_policy (403, by message or code) says a workspace requires it and reloads the status", async () => {
    for (const error of [{ message: "mfa_required_by_policy", status: 403 }, { message: "Forbidden", status: 403, code: "mfa_required_by_policy" }]) {
      const { c } = client({ disable: { error } });
      const r = await disableTwoFactor(c, { password: "pw" });
      assert.match(r.error ?? "", /requires two-step verification/i);
      assert.equal(r.refresh, true);
      assert.equal(r.needsCode, undefined);
    }
  });

  test("an answer without a setup key is the generic error, never a half-open enrolment", async () => {
    const { c } = client({ enable: { data: {} } });
    assert.deepEqual(await enableTwoFactor(c, { password: "pw" }), { error: "Something went wrong. Try again." });
  });

  test("confirm posts the code only, spaces stripped; a wrong or reused code is explained", async () => {
    const ok = client();
    assert.deepEqual(await confirmTwoFactor(ok.c, { code: " 123 456 " }), {});
    assert.deepEqual(ok.calls, [["verify", { code: "123456" }]]);
    assert.equal((await confirmTwoFactor(client({ verify: { error: { message: "Invalid code", code: "INVALID_CODE" } } }).c, { code: "1" })).error, "That code is not right. Check it and try again.");
    assert.equal((await confirmTwoFactor(client({ verify: { error: { message: "totp_reused", status: 401 } } }).c, { code: "1" })).error, "That code was already used. Wait for the next code and try again.");
  });

  test("regenerate returns a new set; disable posts the password", async () => {
    const r = client({ generate: { data: { backupCodes: ["x-1"] } } });
    assert.deepEqual(await regenerateRecoveryCodes(r.c, { password: "pw" }), { backupCodes: ["x-1"] });
    assert.deepEqual(r.calls, [["generate", { password: "pw" }]]);
    const d = client();
    assert.deepEqual(await disableTwoFactor(d.c, { password: "pw" }), {});
    assert.deepEqual(d.calls, [["disable", { password: "pw" }]]);
  });

  test("a network failure is the generic message", async () => {
    assert.deepEqual(await disableTwoFactor(client({ disable: { throws: true } }).c, { password: "pw" }), { error: "Something went wrong. Try again." });
  });

  test("already on / already off (a stale page) are said plainly and ask for a status reload", async () => {
    assert.deepEqual(securityMessage({ code: "TOTP_ALREADY_ENABLED", message: "TOTP is already enabled", status: 400 }), { error: "Two-step verification is already on for this account.", refresh: true });
    assert.deepEqual(securityMessage({ code: "TOTP_NOT_ENABLED", message: "TOTP not enabled", status: 400 }), { error: "Two-step verification is already off for this account.", refresh: true });
    const r = await enableTwoFactor(client({ enable: { error: { code: "TOTP_ALREADY_ENABLED", status: 400 } } }).c, { password: "pw" });
    assert.equal(r.refresh, true);
    assert.equal((await disableTwoFactor(client({ disable: { error: { code: "TOTP_NOT_ENABLED", status: 400 } } }).c, { password: "pw" })).refresh, true);
    assert.equal((await regenerateRecoveryCodes(client({ generate: { error: { code: "TOTP_NOT_ENABLED", status: 400 } } }).c, { password: "pw" })).refresh, true);
  });

  test("securityMessage: rate limit and unknown text", () => {
    assert.equal(securityMessage({ status: 429 }).error, "Too many attempts. Wait a minute and try again.");
    assert.equal(securityMessage({ message: "boom with <b>html</b>" }).error, "Something went wrong. Try again.");
  });
});

describe("[security] setup key and recovery code file", () => {
  test("secretOfTotpUri reads the secret parameter, or null", () => {
    assert.equal(secretOfTotpUri("otpauth://totp/X?secret=ABCD&issuer=Y"), "ABCD");
    assert.equal(secretOfTotpUri("otpauth://totp/X?issuer=Y"), null);
    assert.equal(secretOfTotpUri("not a uri"), null);
  });
  test("formatSetupKey groups by four", () => {
    assert.equal(formatSetupKey("JBSWY3DPEHPK3PXP"), "JBSW Y3DP EHPK 3PXP");
  });
  test("the download lists the codes with a one-line note and no account data", () => {
    const t = recoveryCodesFile(["a-1", "b-2"], "Opsloom");
    assert.match(t, /Opsloom/);
    assert.match(t, /^a-1$/m);
    assert.doesNotMatch(t, /@/);
  });
});

describe("[security] enrolment flow keeps recovery codes in memory only until they are acknowledged", () => {
  const idle: SecurityFlow = { step: "idle" };
  test("enrol: password -> confirm (codes held, factor still off) -> codes shown -> acknowledged clears them", () => {
    let s = securityFlowReducer(idle, { type: "start_enrol" });
    assert.equal(s.step, "enrol_password");
    s = securityFlowReducer(s, { type: "enrol_started", totpURI: "otpauth://x?secret=AB", secret: "AB", backupCodes: ["c1", "c2"] });
    assert.equal(s.step, "enrol_confirm");
    s = securityFlowReducer(s, { type: "confirmed" });
    assert.deepEqual(s, { step: "codes", codes: ["c1", "c2"], reason: "enrolled" });
    s = securityFlowReducer(s, { type: "acknowledged" });
    assert.deepEqual(s, idle);
  });
  test("cancelling before the code is confirmed drops the held codes", () => {
    let s = securityFlowReducer(idle, { type: "start_enrol" });
    s = securityFlowReducer(s, { type: "enrol_started", totpURI: "u", secret: "AB", backupCodes: ["c1"] });
    s = securityFlowReducer(s, { type: "cancel" });
    assert.deepEqual(s, idle);
    assert.equal(JSON.stringify(s).includes("c1"), false);
  });
  test("regenerate shows the new set once; disable returns to idle", () => {
    let s = securityFlowReducer(idle, { type: "start_regenerate" });
    assert.equal(s.step, "regenerate_password");
    s = securityFlowReducer(s, { type: "regenerated", codes: ["n1"] });
    assert.deepEqual(s, { step: "codes", codes: ["n1"], reason: "regenerated" });
    s = securityFlowReducer(s, { type: "acknowledged" });
    s = securityFlowReducer(s, { type: "start_disable" });
    assert.equal(s.step, "disable_confirm");
    assert.deepEqual(securityFlowReducer(s, { type: "disabled" }), idle);
  });
  test("a step cannot be skipped: confirmed outside the confirm step changes nothing", () => {
    assert.deepEqual(securityFlowReducer(idle, { type: "confirmed" }), idle);
    assert.deepEqual(securityFlowReducer(idle, { type: "acknowledged" }), idle);
  });
});
