import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/types";
import { deleteRefusal, moduleDeleteWarning } from "./used-by.ts";

describe("[builder-ui] what a delete confirmation and refusal name", () => {
  test("a column in use names the forms, workflows and rules that use it", () => {
    const e = new PlatformHttpError(409, "column_in_use", "in use", {
      usedBy: [{ kind: "form", id: "1", name: "Intake" }, { kind: "calc", id: "2", name: "Total" }, { kind: "binding", id: "3", name: "Approve" }],
    });
    assert.equal(deleteRefusal(e), "Still used by: form Intake, calculation Total, workflow Approve. Remove those first.");
  });

  test("a column read by reports names the reports", () => {
    const e = new PlatformHttpError(409, "in_use_by_report", "in use", { reports: [{ id: "1", key: "a", name: "Spend" }, { id: "2", key: "b", name: "Aging" }] });
    assert.equal(deleteRefusal(e), "Still read by reports: Spend, Aging. Change or delete them first.");
  });

  test("any other error has no special text", () => {
    assert.equal(deleteRefusal(new Error("x")), null);
    assert.equal(deleteRefusal(new PlatformHttpError(409, "column_in_use", "in use", {})), null);
  });

  test("a module with tables says what blocks the delete; one with none just says it can't be undone", () => {
    assert.equal(moduleDeleteWarning([{ name: "Vendors" }, { name: "Orders" }]), "It still has 2 tables (Vendors, Orders). Delete or move them first: a module can only be deleted when it is empty.");
    assert.equal(moduleDeleteWarning([{ name: "Vendors" }]), "It still has 1 table (Vendors). Delete or move it first: a module can only be deleted when it is empty.");
    assert.equal(moduleDeleteWarning([]), "This can't be undone.");
  });
});
