import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseRpcError, STALE_MESSAGE } from "./errors.ts";

describe("[platform] rpc error mapping", () => {
  test("PT403 → forbidden with the server message", () => {
    const e = parseRpcError({ code: "PT403", message: "Only owners can do that.", hint: "role_required" });
    assert.equal(e.kind, "forbidden");
    assert.equal(e.message, "Only owners can do that.");
    assert.equal(e.hint, "role_required");
    assert.equal(e.stale, false);
  });

  test("PT409 version_conflict → stale with the reload copy", () => {
    const e = parseRpcError({ code: "PT409", message: "Someone else edited this record.", hint: "version_conflict" });
    assert.equal(e.kind, "conflict");
    assert.equal(e.stale, true);
    assert.equal(e.message, STALE_MESSAGE);
  });

  test("other PT409 keeps its message", () => {
    const e = parseRpcError({ code: "PT409", message: "This run is completed.", hint: "run_closed" });
    assert.equal(e.stale, false);
    assert.equal(e.message, "This run is completed.");
  });

  test("PT422 invalid_form → fieldErrors", () => {
    const e = parseRpcError({ code: "PT422", message: "Invalid form", hint: "invalid_form", details: '{"amount":"Required","n":1}' });
    assert.equal(e.kind, "invalid");
    assert.deepEqual(e.fieldErrors, { amount: "Required" });
    assert.equal(e.message, "Fix the highlighted fields.");
  });

  test("PT422 without invalid_form has no fieldErrors", () => {
    const e = parseRpcError({ code: "PT422", message: "Guard failed", hint: "guard_failed", details: "{}" });
    assert.equal(e.fieldErrors, null);
    assert.equal(e.message, "Guard failed");
  });

  test("missing RPC → unavailable", () => {
    const e = parseRpcError({ code: "PGRST202", message: "Could not find the function public.get_invitation" });
    assert.equal(e.kind, "unavailable");
  });

  test("null / strings / network errors", () => {
    assert.equal(parseRpcError(null).kind, "unknown");
    assert.equal(parseRpcError("boom").message, "boom");
    assert.equal(parseRpcError(new TypeError("Failed to fetch")).kind, "unavailable");
    assert.equal(parseRpcError({ status: 429, message: "slow down" }).kind, "rate_limited");
  });
});
