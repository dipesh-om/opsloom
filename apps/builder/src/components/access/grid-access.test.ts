import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EffectiveAccess } from "@wb/types";
import { withExplicitColumns } from "./grid-access.ts";

const access = { actions: ["read"], columns: { a: "read", b: "edit" }, transitions: {}, startable: [], canManage: false } as unknown as EffectiveAccess;

describe("[builder-ui] preview grid access", () => {
  it("gives every table column an explicit level; a missing key is hidden", () => {
    const out = withExplicitColumns(access, [{ key: "a", id: "1" }, { key: "b", id: "2" }, { key: "c", id: "3" }]);
    assert.deepEqual(out.columns, { a: "read", b: "edit", c: "hidden" });
  });
  it("a column named like an Object.prototype member is hidden, not inherited", () => {
    const out = withExplicitColumns(access, [{ key: "constructor", id: "9" }, { key: "__proto__", id: "8" }, { key: "toString", id: "7" }]);
    assert.equal(Object.getOwnPropertyDescriptor(out.columns, "constructor")?.value, "hidden");
    assert.equal(Object.getOwnPropertyDescriptor(out.columns, "__proto__")?.value, "hidden");
    assert.equal(out.columns.toString, "hidden");
  });
  it("falls back to the column id like the Columns list does", () => {
    assert.equal(withExplicitColumns(access, [{ key: "x", id: "a" }]).columns.x, "read");
  });
});
