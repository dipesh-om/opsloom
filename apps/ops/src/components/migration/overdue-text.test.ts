import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { countAnnouncement, focusAfterRemoval, heldRunLabel, optionLabel, recordHint, restartLabel, restartOutcome, shortId } from "./overdue-text.ts";

describe("overdue text", () => {
  it("labels unresolved options and held runs distinctly", () => {
    assert.equal(optionLabel("Workflow", "11111111-2222", "Triage"), "Triage");
    assert.notEqual(optionLabel("Table", "aaaaaaaa-1", undefined), optionLabel("Table", "bbbbbbbb-1", undefined));
    assert.equal(optionLabel("Table", "aaaaaaaa-1", undefined), "Table aaaaaaaa");
    assert.notEqual(heldRunLabel("aaaaaaaa-1"), heldRunLabel("bbbbbbbb-1"));
  });
  it("tells rows with the same workflow apart", () => {
    assert.notEqual(restartLabel("Triage", "row-0001-x", "review"), restartLabel("Triage", "row-0002-x", "review"));
    assert.equal(recordHint("abcdef0123"), "record abcdef01");
    assert.equal(shortId("abc"), "abc");
  });
  it("maps a failed restart to a fixed message", () => {
    assert.equal(restartOutcome({ status: 409, message: "raw" }).kind, "already");
    assert.match(restartOutcome({ status: 409 }).message, /Already restarted/);
    assert.equal(restartOutcome({ status: 403, message: "raw" }).kind, "denied");
    for (const e of [{ status: 500, message: "pg boom" }, new Error("pg boom"), undefined]) {
      const o = restartOutcome(e);
      assert.equal(o.kind, "failed");
      assert.doesNotMatch(o.message, /boom/);
    }
  });
  it("picks the focus target after a removal", () => {
    assert.equal(focusAfterRemoval(["a", "b", "c"], "a"), "b");
    assert.equal(focusAfterRemoval(["a", "b", "c"], "b"), "c");
    assert.equal(focusAfterRemoval(["a", "b", "c"], "c"), "b");
    assert.equal(focusAfterRemoval(["a"], "a"), null);
    assert.equal(focusAfterRemoval(["a"], "x"), null);
  });
  it("announces the count", () => {
    assert.equal(countAnnouncement(0, false), "No runs overdue");
    assert.equal(countAnnouncement(1, false), "1 run overdue");
    assert.equal(countAnnouncement(3, false), "3 runs overdue");
    assert.equal(countAnnouncement(50, true), "50 runs overdue, more to load");
  });
});
