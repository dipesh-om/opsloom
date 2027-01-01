import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RunSummaryDTO, TableWorkflowDTO } from "@wb/types";
import { canStart } from "./start-policy.ts";

const binding = (over: Partial<TableWorkflowDTO> = {}) => ({ workflowId: "wf1", startPolicy: "manual", restartPolicy: "never", ...over }) as unknown as TableWorkflowDTO;
const run = (status: RunSummaryDTO["status"]) => ({ id: "r1", status }) as unknown as RunSummaryDTO;

describe("[ops-ui] canStart", () => {
  const cases: Array<[string, Parameters<typeof canStart>, boolean]> = [
    ["no binding", [undefined, null, null, undefined], false],
    ["manual start, no state", [binding(), null, null, undefined], true],
    ["manual start, empty state", [binding(), null, "", undefined], true],
    ["auto start, no state", [binding({ startPolicy: "auto" } as never), null, null, undefined], false],
    ["running run blocks", [binding({ restartPolicy: "when_final" }), run("running"), "review", undefined], false],
    ["workflow not in startable", [binding(), null, null, ["other"]], false],
    ["workflow in startable", [binding(), null, null, ["wf1"]], true],
    ["restart never, completed run", [binding(), run("completed"), "done", undefined], false],
    ["restart when_final, completed run", [binding({ restartPolicy: "when_final" }), run("completed"), "done", undefined], true],
    ["restart when_final, failed run", [binding({ restartPolicy: "when_final" }), run("failed"), "x", undefined], false],
    ["restart when_final, cancelled run", [binding({ restartPolicy: "when_final" }), run("cancelled"), "x", undefined], false],
    ["restart when_final, state but no run", [binding({ restartPolicy: "when_final" }), null, "done", undefined], false],
    ["restart when_final, completed but not startable", [binding({ restartPolicy: "when_final" }), run("completed"), "done", ["other"]], false],
  ];
  for (const [name, args, want] of cases) test(name, () => assert.equal(canStart(...args), want));
});
