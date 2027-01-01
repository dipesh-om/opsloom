import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { InflowRunDetailDTO, InflowRunStatus } from "@wb/types";
import { pollRun } from "./poll-run.ts";

const detail = (status: InflowRunStatus): InflowRunDetailDTO => ({ run: { id: "r1", status } as never, errors: [] });
const instant = () => Promise.resolve();

describe("[inflow] waiting for a check to finish", () => {
  test("asks again until the run reaches a final status, and returns that answer", async () => {
    const answers = [detail("queued"), detail("running"), detail("succeeded")];
    let calls = 0;
    const out = await pollRun(async () => answers[calls++]!, { sleep: instant, current: () => true });
    assert.equal(calls, 3);
    assert.equal(out?.run.status, "succeeded");
  });

  test("a run that fails or is cancelled is final too", async () => {
    for (const s of ["failed", "partial", "cancelled"] as const) assert.equal((await pollRun(async () => detail(s), { sleep: instant, current: () => true }))?.run.status, s);
  });

  test("stops without an answer when the person has moved on (cancelled, reset, closed)", async () => {
    let calls = 0;
    let live = true;
    const out = await pollRun(async () => ((calls += 1), (live = false), detail("running")), { sleep: instant, current: () => live });
    assert.equal(out, null);
    assert.equal(calls, 1);
  });

  test("gives up after the longest wait it was given, with the last answer it saw", async () => {
    let slept = 0;
    const out = await pollRun(async () => detail("running"), { sleep: (ms) => ((slept += ms), Promise.resolve()), current: () => true, everyMs: 1000, maxMs: 5000 });
    assert.equal(out?.run.status, "running");
    assert.equal(slept, 5000);
  });

  test("one failed request is tolerated, a run of failures is thrown to the caller, who shows it", async () => {
    let calls = 0;
    const blip = async () => (++calls === 1 ? Promise.reject(new Error("blip")) : detail("succeeded"));
    assert.equal((await pollRun(blip, { sleep: instant, current: () => true }))?.run.status, "succeeded");
    await assert.rejects(pollRun(async () => Promise.reject(new Error("offline")), { sleep: instant, current: () => true }), /offline/);
  });
});
