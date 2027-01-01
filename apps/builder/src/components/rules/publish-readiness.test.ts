import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { minEffectiveFrom, publishReadiness, type ReadinessInput } from "./publish-readiness.ts";

const base: ReadinessInput = {
  hasDraft: true,
  archived: false,
  draftSaved: true,
  canRunTests: true,
  problems: [],
  testsCount: 2,
  testsRun: { passed: 2, failed: 0 },
  effectiveFrom: "2026-10-05",
  minEffectiveFrom: "2026-10-02",
  publisherMustDiffer: false,
  lastEditorId: "u1",
  currentUserId: "u1",
};
const item = (r: ReturnType<typeof publishReadiness>, id: string) => r.items.find((i) => i.id === id);

describe("[rules] publish readiness", () => {
  test("everything in order is ready", () => {
    const r = publishReadiness(base);
    assert.equal(r.ready, true);
    assert.ok(r.items.every((i) => i.status === "ok"));
  });

  test("the last editor under publisherMustDiffer sees 'another publisher must publish'", () => {
    const r = publishReadiness({ ...base, publisherMustDiffer: true });
    assert.equal(r.ready, false);
    assert.equal(item(r, "four_eyes")?.status, "fail");
    assert.match(item(r, "four_eyes")?.detail ?? "", /another publisher must publish/i);
    assert.equal(publishReadiness({ ...base, publisherMustDiffer: true, currentUserId: "u2" }).ready, true);
    assert.equal(publishReadiness({ ...base, publisherMustDiffer: null }).ready, true);
  });

  test("effective date below the minimum, or malformed, blocks", () => {
    assert.equal(item(publishReadiness({ ...base, effectiveFrom: "2026-10-01" }), "effective_date")?.status, "fail");
    assert.equal(item(publishReadiness({ ...base, effectiveFrom: "" }), "effective_date")?.status, "fail");
    assert.equal(item(publishReadiness({ ...base, effectiveFrom: "2026-02-30" }), "effective_date")?.status, "fail");
    assert.equal(item(publishReadiness({ ...base, effectiveFrom: "2026-10-02" }), "effective_date")?.status, "ok");
    assert.equal(item(publishReadiness({ ...base, minEffectiveFrom: null, effectiveFrom: "2020-01-01" }), "effective_date")?.status, "ok");
  });

  test("errors block, warnings do not; tests must exist and pass", () => {
    const err = { level: "error", code: "x", message: "m" } as const;
    assert.equal(item(publishReadiness({ ...base, problems: [err] }), "problems")?.status, "fail");
    assert.equal(item(publishReadiness({ ...base, problems: [{ ...err, level: "warning" }] }), "problems")?.status, "ok");
    assert.equal(item(publishReadiness({ ...base, testsCount: 0, testsRun: null }), "tests")?.status, "fail");
    assert.equal(item(publishReadiness({ ...base, testsRun: null }), "tests")?.status, "todo");
    assert.equal(publishReadiness({ ...base, testsRun: null }).ready, false);
    assert.equal(item(publishReadiness({ ...base, testsRun: { passed: 1, failed: 1 } }), "tests")?.status, "fail");
  });

  test("an unsaved draft blocks (the server uses the last saved one)", () => {
    const r = publishReadiness({ ...base, draftSaved: false });
    assert.equal(item(r, "saved")?.status, "todo");
    assert.equal(r.ready, false);
    assert.equal(item(publishReadiness(base), "saved")?.status, "ok");
  });

  test("without manage_rules an unrun test set is a hint, not a block; a failed run or no tests still blocks", () => {
    const r = publishReadiness({ ...base, canRunTests: false, testsRun: null });
    assert.equal(r.ready, true);
    assert.match(item(r, "tests")?.detail ?? "", /server runs the tests/);
    assert.equal(publishReadiness({ ...base, canRunTests: false, testsRun: null, testsCount: 0 }).ready, false);
    assert.equal(publishReadiness({ ...base, canRunTests: false, testsRun: { passed: 0, failed: 1 } }).ready, false);
    assert.equal(publishReadiness({ ...base, canRunTests: true, testsRun: null }).ready, false);
  });

  test("no draft or archived blocks; malformed problems do not throw", () => {
    assert.equal(publishReadiness({ ...base, hasDraft: false }).ready, false);
    assert.equal(publishReadiness({ ...base, archived: true }).ready, false);
    assert.doesNotThrow(() => publishReadiness({ ...base, problems: null as never, testsCount: NaN }));
  });

  test("minEffectiveFrom mirrors the server", () => {
    assert.equal(minEffectiveFrom([], "2026-10-02"), null);
    assert.equal(minEffectiveFrom([{ status: "published", effectiveFrom: "2026-09-01" }], "2026-10-02"), "2026-10-02");
    assert.equal(minEffectiveFrom([{ status: "published", effectiveFrom: "2026-11-01" }, { status: "retired", effectiveFrom: "2027-01-01" }], "2026-10-02"), "2026-11-01");
    assert.equal(minEffectiveFrom([{ status: "retired", effectiveFrom: "2027-01-01" }], "2026-10-02"), null);
    assert.equal(minEffectiveFrom([{ status: "published", effectiveFrom: null }] as never, "2026-10-02"), "2026-10-02");
  });
});
