import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { canManageLive, installError, installFieldErrors, KEY_ID_HINT, OUTCOME_LABEL, replaceSecretError } from "./payments-view.ts";

const ok = { provider: "razorpay", environment: "sandbox", name: "Main", keyId: "rzp_test_AbCd1234", secret: "s3cret" } as const;

describe("[builder-ui] payments installError", () => {
  test("accepts a complete form", () => assert.equal(installError(ok), null));
  test("needs a name, a key id and a secret", () => {
    assert.match(installError({ ...ok, name: "  " })!, /name/i);
    assert.match(installError({ ...ok, keyId: "" })!, /key id/i);
    assert.match(installError({ ...ok, secret: "" })!, /secret/i);
  });
  test("refuses a key id with characters the server refuses", () => {
    assert.match(installError({ ...ok, keyId: "rzp test" })!, /letters, digits/);
    assert.match(installError({ ...ok, keyId: "a".repeat(129) })!, /128/);
  });
  test("a Razorpay key id must match its environment", () => {
    assert.match(installError({ ...ok, environment: "live" })!, /rzp_live_/);
    assert.equal(installError({ ...ok, environment: "live", keyId: "rzp_live_Zz99" }), null);
    assert.match(installError({ ...ok, keyId: "rzp_test_" })!, /rzp_test_/);
  });
  test("Cashfree has no key prefix rule", () => assert.equal(installError({ ...ok, provider: "cashfree", keyId: "TEST10abc" }), null));
});

describe("[builder-ui] payments installFieldErrors", () => {
  test("reports every field at once", () => {
    assert.deepEqual(Object.keys(installFieldErrors({ ...ok, name: "", keyId: "bad id", secret: "" })).sort(), ["keyId", "name", "secret"]);
    assert.deepEqual(installFieldErrors(ok), {});
  });
});

describe("[builder-ui] payments replaceSecretError", () => {
  test("needs a non-empty secret", () => {
    assert.match(replaceSecretError("")!, /secret/i);
    assert.equal(replaceSecretError("x"), null);
  });
});

describe("[builder-ui] payments labels", () => {
  test("every outcome has a label and every provider a key hint", () => {
    assert.equal(Object.keys(OUTCOME_LABEL).length, 8);
    assert.ok(KEY_ID_HINT.razorpay && KEY_ID_HINT.cashfree);
  });
});

describe("[builder-ui] payments live access", () => {
  test("only the owner manages live connectors", () => {
    assert.equal(canManageLive("owner"), true);
    for (const r of ["admin", "member", "viewer"]) assert.equal(canManageLive(r), false);
  });
});
