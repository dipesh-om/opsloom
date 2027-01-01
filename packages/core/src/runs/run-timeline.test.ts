import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RunHistoryEntryDTO } from "@wb/types";
import { timelineItems, titleCase } from "./run-timeline.ts";

const entry = (over: Partial<RunHistoryEntryDTO>): RunHistoryEntryDTO => ({
  id: "e", kind: "transition", fromState: null, toState: null, transitionKey: null, actorKind: "user", actorId: null,
  note: null, input: null, changes: null, steps: null, createdAt: "2026-09-30T10:00:00Z", ...over,
});

describe("[ops-ui] run timeline items", () => {
  test("titleCase turns keys into titles", () => {
    assert.equal(titleCase("submit"), "Submit");
    assert.equal(titleCase("send_for_review"), "Send for review");
    assert.equal(titleCase(""), "");
    // what the run page's own helper did before it was shared: camelCase, dots and upper case
    assert.equal(titleCase("sendToReview"), "Send to review");
    assert.equal(titleCase("a.b"), "A b");
    assert.equal(titleCase("APPROVE"), "Approve");
  });

  test("start, submit, approve in time order with target states", () => {
    const items = timelineItems([
      entry({ id: "3", transitionKey: "approve", toState: { key: "approved", name: "Approved" }, createdAt: "2026-09-30T10:03:00Z" }),
      entry({ id: "1", kind: "start", toState: { key: "draft", name: "Draft" }, createdAt: "2026-09-30T10:01:00Z" }),
      entry({ id: "2", transitionKey: "submit", toState: { key: "review", name: "Review" }, createdAt: "2026-09-30T10:02:00Z" }),
    ]);
    assert.deepEqual(items.map((i) => i.title), ["Start", "Submit", "Approve"]);
    assert.deepEqual(items.map((i) => i.toState), ["Draft", "Review", "Approved"]);
  });

  test("only the post-action stage steps become results", () => {
    const [item] = timelineItems([
      entry({
        steps: [
          { stage: "checks", key: "amount_ok", status: "passed", durationMs: 1 },
          { stage: "post_actions", key: "notify_vendor", status: "queued", durationMs: 1 },
          { stage: "post_actions", status: "failed", message: "boom", durationMs: 1 },
        ],
      }),
    ]);
    assert.deepEqual(item!.results, [
      { label: "notify_vendor", status: "queued", message: undefined },
      { label: "Post actions", status: "failed", message: "boom" },
    ]);
  });

  test("other kinds get readable titles; a transition without a key is Transition", () => {
    const items = timelineItems([
      entry({ id: "a", kind: "cancel", createdAt: "2026-09-30T10:01:00Z" }),
      entry({ id: "b", kind: "timer", createdAt: "2026-09-30T10:02:00Z" }),
      entry({ id: "c", createdAt: "2026-09-30T10:03:00Z" }),
    ]);
    assert.deepEqual(items.map((i) => i.title), ["Cancelled", "Timer", "Transition"]);
  });

  test("an offered transition shows its name, an unoffered one its key in words", () => {
    const names = new Map([["send_for_review", "Send it for review"]]);
    const items = timelineItems(
      [entry({ id: "a", transitionKey: "send_for_review" }), entry({ id: "b", transitionKey: "approve_request", createdAt: "2026-09-30T10:05:00Z" })],
      names,
    );
    assert.deepEqual(items.map((i) => i.title), ["Send it for review", "Approve request"]);
  });
});
