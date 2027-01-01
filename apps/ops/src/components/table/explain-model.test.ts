import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RuleIssue } from "@wb/types";
import { cellIssues, isRightAligned, issuesBlock } from "./explain-model.ts";

const issue = (i: Partial<RuleIssue>): RuleIssue => ({ kind: "calc", key: "invoice_due", code: "computing", message: "m", at: "t", ...i }) as RuleIssue;

describe("[rules] ops grid rule markers", () => {
  test("a cell's issues: its own calc's and the checks that read the column", () => {
    const issues = [
      issue({ kind: "calc", key: "invoice_due", code: "computing" }),
      issue({ kind: "calc", key: "other", code: "division_by_zero" }),
      issue({ kind: "check", key: "km_ok", code: "check_failed", severity: "warn", columns: ["km", "invoice_due"] }),
      issue({ kind: "check", key: "x", code: "check_failed", severity: "block" }),
    ];
    assert.deepEqual(cellIssues({ ruleIssues: issues }, "invoice_due").map((i) => i.key), ["invoice_due", "km_ok"]);
    assert.deepEqual(cellIssues({ ruleIssues: undefined } as never, "invoice_due"), []);
    assert.equal(issuesBlock(cellIssues({ ruleIssues: issues }, "invoice_due")), false);
    assert.equal(issuesBlock([issue({ kind: "calc", code: "locked_stale" })]), false);
    assert.equal(issuesBlock([issue({ kind: "calc", code: "division_by_zero" })]), true);
    assert.equal(issuesBlock([issue({ kind: "check", code: "check_failed", severity: "block" })]), true);
  });

  test("numeric column types right-align", () => {
    assert.ok(isRightAligned("number") && isRightAligned("currency") && isRightAligned("auto_number"));
    assert.ok(!isRightAligned("text"));
  });
});
