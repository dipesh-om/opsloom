import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { isViewAsGridKey, purgeViewAsCaches } from "./view-as-cache.ts";

describe("[builder-ui] view-as cache purge", () => {
  it("matches rows, facets and groups keys that carry viewAs, for any subject", () => {
    assert.equal(isViewAsGridKey(["table", "t1", "rows", { limit: "100", viewAs: "role:a" }]), true);
    assert.equal(isViewAsGridKey(["table", "t1", "rows", { viewAs: "user:u1" }]), true);
    assert.equal(isViewAsGridKey(["table", "t1", "facets", "col", { viewAs: "role:b" }]), true);
    assert.equal(isViewAsGridKey(["table", "t1", "groups", "col", { viewAs: "role:b" }]), true);
  });
  it("does not match the grid's own keys (no viewAs) or other queries", () => {
    assert.equal(isViewAsGridKey(["table", "t1", "rows", { limit: "100" }]), false);
    assert.equal(isViewAsGridKey(["table", "t1", "rows"]), false);
    assert.equal(isViewAsGridKey(["table", "t1", "facets", "c", { viewAs: "" }]), false);
    assert.equal(isViewAsGridKey(["table", "t1"]), false);
    assert.equal(isViewAsGridKey(["table", "t1", "my-access"]), false);
    assert.equal(isViewAsGridKey(["table", "t1", "row", "r1", { viewAs: "role:a" }]), false);
    assert.equal(isViewAsGridKey(["explain", "t1", "role:a", null]), false);
  });
  it("limits to one table when given", () => {
    const k = ["table", "t1", "rows", { viewAs: "role:a" }];
    assert.equal(isViewAsGridKey(k, "t1"), true);
    assert.equal(isViewAsGridKey(k, "t2"), false);
  });
  it("removes only the view-as queries from a client", () => {
    const qc = new QueryClient();
    qc.setQueryData(["table", "t1", "rows", { viewAs: "role:a" }], 1);
    qc.setQueryData(["table", "t1", "rows", { limit: "100" }], 2);
    qc.setQueryData(["table", "t2", "rows", { viewAs: "role:a" }], 3);
    purgeViewAsCaches(qc, "t1");
    assert.equal(qc.getQueryData(["table", "t1", "rows", { viewAs: "role:a" }]), undefined);
    assert.equal(qc.getQueryData(["table", "t1", "rows", { limit: "100" }]), 2);
    assert.equal(qc.getQueryData(["table", "t2", "rows", { viewAs: "role:a" }]), 3);
  });
});
