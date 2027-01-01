import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { workspaceToOffer } from "./not-found-links.ts";

const mine = [{ id: "11111111-aaaa", slug: "acme" }, { id: "22222222-bbbb", slug: null }];

describe("[ops-ui] not-found page: which workspace's tasks to offer", () => {
  it("offers the workspace in the address when the person belongs to it (by slug or by id)", () => {
    assert.equal(workspaceToOffer("/acme/no-such-page", mine), "acme");
    assert.equal(workspaceToOffer("/22222222-bbbb", mine), "22222222-bbbb");
  });
  it("offers nothing for a workspace the person does not belong to: /<unknown>/tasks would be another not-found", () => {
    assert.equal(workspaceToOffer("/no-such-ws", mine), null);
    assert.equal(workspaceToOffer("/no-such-ws/tasks", mine), null);
  });
  it("offers nothing for routes that are not workspaces, or with no workspaces known", () => {
    assert.equal(workspaceToOffer("/login", [{ id: "x", slug: "login" }]), null);
    assert.equal(workspaceToOffer("/acme", []), null);
    assert.equal(workspaceToOffer("/", mine), null);
  });
});
