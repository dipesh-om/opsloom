import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TransitionDTO, WorkflowAccess } from "@wb/types";
import { createSaveChannel } from "./save-queue.ts";
import { grantOf, NO_ACCESS, nextGrant, readsAsWorkflow, transitionAudience, withRight } from "./workflow-access-form.ts";

const g = (roleKey: string, over: Partial<WorkflowAccess> = {}): WorkflowAccess => ({ workflowId: "wf", roleKey, canStart: true, startCondition: null, canViewRuns: false, canDesign: false, canPublish: false, ...over });
const t = (key: string, over: Partial<TransitionDTO> = {}) => ({ key, name: key, allowedRoles: [], readAs: "actor", ...over }) as unknown as TransitionDTO;

describe("[builder-ui] workflow access form", () => {
  test("a role without a grant has no rights; a grant becomes the PUT body without workflowId and roleKey", () => {
    assert.deepEqual(grantOf([], "clerk"), NO_ACCESS);
    assert.deepEqual(grantOf([g("clerk", { canViewRuns: true })], "clerk"), { canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false });
  });

  test("changing one right keeps the others, including a start condition (JSON preserved as is)", () => {
    const condition = { "==": [{ var: "row.n" }, 1] };
    const base = grantOf([g("clerk", { startCondition: condition })], "clerk");
    assert.deepEqual(withRight(base, "canStart", false).startCondition, condition);
    assert.deepEqual(withRight(base, "canPublish", true), { ...base, canPublish: true });
    assert.equal(base.canPublish, false, "the input is not mutated");
  });

  test("transitions that read as workflow are listed; actor-reading ones are not", () =>
    assert.deepEqual(readsAsWorkflow([t("a"), t("b", { readAs: "workflow" })]).map((x) => x.key), ["b"]));

  test("audience summary of a transition", () => {
    assert.equal(transitionAudience(t("a")), "Anyone in the workspace");
    assert.equal(transitionAudience(t("a", { allowedRoles: ["clerk", "mgr"] })), "clerk, mgr");
    assert.equal(transitionAudience(t("a", { allowedRoles: ["clerk"], condition: { "==": [1, 1] } as never })), "clerk, with a condition");
  });

  test("a right toggled right after the previous save landed keeps the previous one while the render holds the older server grant", async () => {
    const server = grantOf([], "clerk");
    const channel = createSaveChannel<typeof server>(async () => {}, { delayMs: 0 });
    channel.push(nextGrant(channel, server, "canViewRuns", true), server);
    await channel.idle();
    const next = nextGrant(channel, server, "canDesign", true);
    assert.deepEqual({ r: next.canViewRuns, d: next.canDesign }, { r: true, d: true }, "the first toggle is not lost");
  });

  test("two toggles before the first save lands both count", () => {
    const server = grantOf([], "clerk");
    const channel = createSaveChannel<typeof server>(() => new Promise<void>(() => {}), { delayMs: 0 });
    channel.push(nextGrant(channel, server, "canViewRuns", true), server);
    const next = nextGrant(channel, server, "canPublish", true);
    assert.deepEqual({ r: next.canViewRuns, p: next.canPublish }, { r: true, p: true });
  });

  test("a failed save while a newer toggle waits (the card discards on error) does not bring back a right another admin revoked", async () => {
    const S0 = grantOf([], "clerk");
    let n = 0;
    let fail: (e: unknown) => void = () => {};
    const channel: ReturnType<typeof createSaveChannel<typeof S0>> = createSaveChannel<typeof S0>(
      () => (++n === 1 ? Promise.resolve() : new Promise<void>((_, rej) => (fail = rej))),
      { delayMs: 0, onError: () => channel.discard() },
    );
    channel.push(nextGrant(channel, S0, "canDesign", true), S0);
    await channel.idle();
    const S1 = { ...S0, canDesign: false }; // revoked by someone else, shown after the refetch
    channel.push(nextGrant(channel, S1, "canViewRuns", true), S1);
    channel.push(nextGrant(channel, S1, "canStart", false), S1);
    await new Promise((r) => setTimeout(r, 5));
    fail(new Error("network"));
    await channel.idle();
    assert.equal(nextGrant(channel, S1, "canPublish", false).canDesign, false, "the next PUT must not re-grant the revoked right");
  });
});
