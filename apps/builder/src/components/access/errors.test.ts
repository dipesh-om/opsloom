import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/types";
import { accessErrorText } from "./errors.ts";
import { SupersededError } from "./edit-queue.ts";

describe("[builder-ui] access error text", () => {
  test("not_grantable and scope_not_compilable show the server's message", () => {
    assert.equal(accessErrorText(new PlatformHttpError(403, "not_grantable", `You can't change access for "clerk": you hold that role.`)), `You can't change access for "clerk": you hold that role.`);
    assert.equal(accessErrorText(new PlatformHttpError(422, "scope_not_compilable", "Orders: row.x is unknown")), "Orders: row.x is unknown");
  });
  test("other errors use the catalog title; empty messages fall back", () => {
    assert.equal(accessErrorText(new PlatformHttpError(404, "not_found", "nope")), "Not found, or you don't have access");
    assert.equal(accessErrorText(new PlatformHttpError(403, "not_grantable", "")), "You can't grant access you don't hold");
    assert.equal(accessErrorText(new Error("x")), "Something went wrong");
  });
  test("a superseded edit shows its own message", () => {
    assert.equal(accessErrorText(new SupersededError()), "An earlier change was refused, so this one was not saved");
    assert.equal(accessErrorText(new SupersededError("Gone")), "Gone");
  });
});
