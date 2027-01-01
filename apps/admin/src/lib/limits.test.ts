import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fillTone, isWorkspaceId, kindPrefix, overrideRows, scopeLabel } from "./limits.ts";

describe("[platform-admin] limits helpers", () => {
  test("only a full workspace id is sent to the server", () => {
    assert.equal(isWorkspaceId("0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b"), true);
    assert.equal(isWorkspaceId(" 0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b "), true);
    assert.equal(isWorkspaceId("0190a1b2"), false);
    assert.equal(isWorkspaceId(""), false);
  });
  test("fill tone: empty is danger, low warns, the rest is fine, no fill is neutral", () => {
    assert.equal(fillTone(0), "danger");
    assert.equal(fillTone(10), "danger");
    assert.equal(fillTone(30), "warning");
    assert.equal(fillTone(80), "success");
    assert.equal(fillTone(null), "neutral");
  });
  test("scope labels", () => {
    assert.equal(scopeLabel("workspace"), "Per workspace");
    assert.equal(scopeLabel("user"), "Per signed-in user");
    assert.equal(scopeLabel("api_key"), "Per API key");
  });
  test("overrides are listed by key; none gives an empty list", () => {
    assert.deepEqual(overrideRows({ "wb_jobs/sync": 4, default: 3 }), [{ key: "default", value: 3 }, { key: "wb_jobs/sync", value: 4 }]);
    assert.deepEqual(overrideRows({}), []);
  });

  test("route, inflow and integration labels get a prefix; the others already read as what they are", () => {
    assert.equal(kindPrefix("route"), "Route ");
    assert.equal(kindPrefix("inflow"), "Inflow ");
    assert.equal(kindPrefix("integration"), "Integration ");
    for (const k of ["workspace", "user", "api_key", "host_verify"] as const) assert.equal(kindPrefix(k), "");
  });
});
