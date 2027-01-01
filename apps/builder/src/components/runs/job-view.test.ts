import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RunJobConnectorCallSchema } from "@wb/types";
import type { z } from "zod";
import { connectorLine, jobOrigin, replayHint } from "./job-view.ts";

type Call = z.infer<typeof RunJobConnectorCallSchema>;
const call = (o: Partial<Call>): Call => ({ operation: "pay", outcome: "ok", httpStatus: 200, errorClass: null, calls: 1, failedCalls: 0, durationMs: 120, callId: "c", ...o });

describe("[builder-ui] run debugger: jobs", () => {
  test("a job says which move, state or event fired it", () => {
    assert.equal(jobOrigin({ transitionKey: "approve", stateKey: null, emitOn: "transition" }), "After move approve");
    assert.equal(jobOrigin({ transitionKey: null, stateKey: "review", emitOn: "state_enter" }), "On entering review");
    assert.equal(jobOrigin({ transitionKey: null, stateKey: "review", emitOn: "state_exit" }), "On leaving review");
    assert.equal(jobOrigin({ transitionKey: null, stateKey: null, emitOn: "run_failed" }), "When the run failed");
    assert.equal(jobOrigin({ transitionKey: null, stateKey: null, emitOn: null }), null);
  });
  test("a connector outcome reads as one line of facts, no payloads", () => {
    assert.equal(connectorLine(call({})), "pay: ok (HTTP 200), 1 call, 120 ms");
    assert.equal(connectorLine(call({ outcome: "failed", httpStatus: 502, errorClass: "http_502", calls: 3, failedCalls: 3, durationMs: null })), "pay: failed (http_502), 3 calls, 3 failed");
    assert.equal(connectorLine(call({ outcome: "failed", httpStatus: null, errorClass: "no_response", calls: 1, failedCalls: 1 })), "pay: failed (no_response), 1 call, 1 failed, 120 ms");
  });
  test("a past move can be replayed as a dry run whatever state the run is in now, as long as its entry is known", () => {
    assert.equal(replayHint("h1"), null);
    assert.equal(replayHint(null), "This move has no record to replay.");
  });
});
