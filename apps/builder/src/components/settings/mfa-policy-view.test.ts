import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { MfaPolicyDTO, RoleDTO } from "@wb/types";
import { PlatformHttpError } from "@wb/types";
import { enrolmentLabel, policyErrorMessage, policyOptions, policyUnchanged, twoStepCell } from "./mfa-policy-view.ts";

const role = (key: string, isSystem: boolean): RoleDTO => ({ key, name: key.toUpperCase(), description: null, permissions: [], isSystem, position: 0 });

describe("[builder-ui] second-factor policy view (SP1-01)", () => {
  test("the options are the three base roles plus the custom roles, once each", () => {
    const keys = policyOptions([role("admin", true), role("requester", false)]).map((o) => o.key);
    assert.deepEqual(keys, ["owner", "admin", "member", "requester"]);
  });
  test("the order of the picked roles does not make a change", () => {
    assert.equal(policyUnchanged(["admin", "owner"], ["owner", "admin"]), true);
    assert.equal(policyUnchanged(["admin"], ["admin", "owner"]), false);
    assert.equal(policyUnchanged(undefined, []), true);
  });
  test("the summary says how many covered members have enrolled, and is empty without a policy", () => {
    const p: MfaPolicyDTO = { requiredRoles: ["admin"], memberCount: 5, enrolledCount: 3, pending: [] };
    assert.equal(enrolmentLabel(p), "3 of 5 members enrolled");
    assert.equal(enrolmentLabel({ ...p, memberCount: 1, enrolledCount: 1 }), "1 of 1 member enrolled");
    assert.equal(enrolmentLabel({ ...p, requiredRoles: [], memberCount: 0, enrolledCount: 0 }), null);
  });
  test("the member column shows yes or no only when the server sent the flag", () => {
    assert.equal(twoStepCell(true), "On");
    assert.equal(twoStepCell(false), "Off");
    assert.equal(twoStepCell(undefined), "–");
  });
  test("a refused save is explained: a session without a code, a lock-out of the caller or the owner", () => {
    const err = (status: number, code: string, details?: unknown) => new PlatformHttpError(status, code as never, "x", details);
    assert.match(policyErrorMessage(err(403, "mfa_required", { reason: "enrol" }))!, /turn on a second factor in account security/i);
    assert.match(policyErrorMessage(err(403, "mfa_required", { reason: "verify" }))!, /sign in again with a code/i);
    assert.match(policyErrorMessage(err(422, "validation_failed", { reason: "would_lock_out_caller" }))!, /you have not set up/i);
    assert.match(policyErrorMessage(err(422, "validation_failed", { reason: "would_lock_out_owner" }))!, /owner/i);
    assert.equal(policyErrorMessage(new Error("boom")), null);
    assert.equal(policyErrorMessage(err(403, "forbidden")), null);
    assert.equal(policyErrorMessage(err(422, "validation_failed", { fields: [{ path: ["settings"], message: "Unknown role: ghost" }] })), "Unknown role: ghost");
  });
});
