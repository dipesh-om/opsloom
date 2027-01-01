import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import type { ReportDefinition } from "../../lib/reports-dto.ts";
import { heldReports, holdReport, openingDefinition, saveKind, saveStateText } from "./held.ts";

const def = (table: string) => ({ source: { kind: "table", table }, filters: [], dimensions: [], measures: [] }) as unknown as ReportDefinition;

describe("[builder-ui] report designer held draft", () => {
  beforeEach(() => heldReports.clear());

  test("an edited draft is held and restored onto the version it came from", () => {
    const saved = def("a");
    const draft = def("b");
    holdReport("r1", saved, draft);
    assert.equal(openingDefinition(heldReports.get("r1"), def("a")), draft);
  });

  test("key order does not drop a draft (jsonb reorders keys)", () => {
    const draft = def("b");
    holdReport("r1", { filters: [], source: { table: "a", kind: "table" }, dimensions: [], measures: [] } as unknown as ReportDefinition, draft);
    assert.equal(openingDefinition(heldReports.get("r1"), def("a")), draft);
  });

  test("a draft is dropped when the server's definition moved on", () => {
    holdReport("r1", def("a"), def("b"));
    const server = def("c");
    assert.equal(openingDefinition(heldReports.get("r1"), server), server);
  });

  test("saving releases the held draft", () => {
    const saved = def("a");
    holdReport("r1", saved, def("b"));
    holdReport("r1", saved, saved);
    assert.equal(heldReports.has("r1"), false);
  });

  test("save state text names the blocking problem, then unsaved, then saved", () => {
    assert.match(saveStateText({ saving: false, dirty: true, problems: [{ message: "Pick a source" }, { message: "x" }] }), /^Not saved: 2 problems$/);
    assert.equal(saveStateText({ saving: false, dirty: true, problems: [] }), "Unsaved changes");
    assert.equal(saveStateText({ saving: false, dirty: false, problems: [] }), "Saved");
    assert.equal(saveStateText({ saving: true, dirty: true, problems: [] }), "Saving…");
  });

  test("the pill's kind follows the same order as its text: saving, then problems, then dirty", () => {
    const p = [{ message: "x" }];
    assert.equal(saveKind({ saving: true, dirty: true, problems: p }), "saving");
    assert.equal(saveKind({ saving: false, dirty: true, problems: p }), "error");
    assert.equal(saveKind({ saving: false, dirty: true, problems: [] }), "unsaved");
    assert.equal(saveKind({ saving: false, dirty: false, problems: [] }), "saved");
  });
});
