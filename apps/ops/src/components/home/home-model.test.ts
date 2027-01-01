import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { SlaRunDTO } from "@wb/types";
import { cappedCount, dueLine, runName, dueSoonest, firstName, showsDue } from "./home-model.ts";

describe("[ops-ui] home rules", () => {
  test("a full page is shown as capped", () => {
    assert.equal(cappedCount(7, false), "7");
    assert.equal(cappedCount(200, true), "200+");
    assert.equal(cappedCount(0, false), "0");
  });
  test("due lines read naturally on both sides of now", () => {
    assert.equal(dueLine(-185), "3 h late");
    assert.equal(dueLine(-40), "40 min late");
    assert.equal(dueLine(0), "due now");
    assert.equal(dueLine(40), "due in 40 min");
    assert.equal(dueLine(130), "due in 2 h");
    assert.equal(dueLine(60 * 24 * 3 + 5), "due in 3 d");
  });
  test("the unit steps are at 60 minutes and 48 hours, rounded down", () => {
    assert.equal(dueLine(59), "due in 59 min");
    assert.equal(dueLine(60), "due in 1 h");
    assert.equal(dueLine(60 * 48 - 1), "due in 47 h");
    assert.equal(dueLine(60 * 48), "due in 2 d");
    assert.equal(dueLine(-59), "59 min late");
    assert.equal(dueLine(-60), "1 h late");
    assert.equal(dueLine(-60 * 50), "2 d late");
  });
  test("overdue comes first, most late first, then at risk soonest first", () => {
    const r = (id: string, m: number) => ({ runId: id, remainingMinutes: m }) as SlaRunDTO;
    assert.deepEqual(dueSoonest([r("a", -10), r("b", -300)], [r("c", 50), r("d", 5)], 3).map((x) => x.runId), ["b", "a", "d"]);
  });
  test("dueSoonest does not change its inputs and cuts to the limit", () => {
    const r = (id: string, m: number) => ({ runId: id, remainingMinutes: m }) as SlaRunDTO;
    const b = [r("a", -10), r("b", -300)];
    dueSoonest(b, [], 1);
    assert.deepEqual(b.map((x) => x.runId), ["a", "b"]);
    assert.deepEqual(dueSoonest(b, [], 1).map((x) => x.runId), ["b"]);
    assert.deepEqual(dueSoonest([], [], 5), []);
  });
  test("names and the due-date switch", () => {
    assert.equal(firstName("Asha Rao"), "Asha");
    assert.equal(firstName("  "), "there");
    assert.equal(firstName(null), "there");
    assert.equal(firstName(undefined), "there");
    assert.equal(firstName("  Asha  Rao "), "Asha");
    assert.equal(showsDue(false), false);
    assert.equal(showsDue(true), true);
  });
  test("reads a span that rounds to zero minutes as due now", () => {
    assert.equal(dueLine(0.4), "due now");
    assert.equal(dueLine(-0.5), "due now");
  });
  test("a run is named by its record title when the server sends one, else workflow and number", () => {
    const run = { workflowName: "Inspection", runNo: 40 };
    assert.equal(runName({ ...run, recordTitle: "Inspection 40" }), "Inspection 40");
    assert.equal(runName(run), "Inspection #40");
    assert.equal(runName({ ...run, recordTitle: null }), "Inspection #40");
    assert.equal(runName({ ...run, recordTitle: "" }), "Inspection #40");
  });
});
