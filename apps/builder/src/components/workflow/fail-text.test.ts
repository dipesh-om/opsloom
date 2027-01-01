import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError, type ErrorCode } from "@wb/types";
import { failText, isRefusal } from "./fail-text.ts";

const err = (code: ErrorCode, details?: unknown) => new PlatformHttpError(422, code, "x", details);

describe("[builder-ui] write failure text", () => {
  test("a locked version says how to get an editable one", () => assert.equal(failText(err("workflow_locked")), "Create a new draft to edit"));

  test("refusals name the key that was refused", () => {
    assert.equal(failText(err("unknown_role", { key: "ghost" })), "That role doesn't exist: ghost");
    assert.equal(failText(err("unknown_attribute", { key: "region" })), "That attribute doesn't exist: region");
    assert.equal(failText(err("not_grantable", { key: "manage_roles" })), "You can't grant access you don't hold: manage_roles");
    assert.equal(failText(err("unknown_role")), "That role doesn't exist");
  });

  test("an unknown column names its column id", () => {
    assert.equal(failText(err("unknown_column", { columnId: "c9" })), "That column doesn't exist: c9");
    assert.equal(failText(err("unknown_column")), "That column doesn't exist");
  });

  test("only refusals revert a field", () => {
    assert.equal(isRefusal(err("unknown_role")), true);
    assert.equal(isRefusal(err("not_grantable")), true);
    assert.equal(isRefusal(err("unknown_attribute")), true);
    assert.equal(isRefusal(err("workflow_locked")), false);
    assert.equal(isRefusal(new Error("x")), false);
  });
});
