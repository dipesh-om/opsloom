import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createCopyCache } from "./fetch-copy.ts";
import { createSaveChannel } from "./save-queue.ts";
import { grantOf, nextGrant } from "./workflow-access-form.ts";

describe("[builder-ui] server copy per fetch", () => {
  test("the same object until the data or its fetch time changes", () => {
    const copy = createCopyCache<{ n: number }>();
    const grants: never[] = [];
    const a = copy(grants, 1, () => ({ n: 1 }));
    assert.equal(copy(grants, 1, () => ({ n: 2 })), a);
    assert.notEqual(copy(grants, 2, () => ({ n: 3 })), a, "a refetch that returned the same data is a new copy");
    assert.notEqual(copy([], 2, () => ({ n: 4 })), a);
  });

  test("A11 another admin undid the saved grant before the reload; the reload returns the same data: the next toggle does not re-grant it", async () => {
    const grants: never[] = []; // react-query keeps this very object when the reload equals the old data
    const copy = createCopyCache<ReturnType<typeof grantOf>>();
    const S0 = copy(grants, 1, () => grantOf(grants, "clerk"));
    const channel = createSaveChannel<typeof S0>(async () => {}, { delayMs: 0 });
    channel.push(nextGrant(channel, S0, "canDesign", true), S0);
    await channel.idle(); // saved; then the other admin revoked it, and the reload (fetch 2) returns the same grants
    const S0b = copy(grants, 2, () => grantOf(grants, "clerk"));
    assert.equal(nextGrant(channel, S0b, "canPublish", true).canDesign, false, "the revoked right stays revoked");
    assert.equal(nextGrant(channel, S0, "canPublish", true).canDesign, true, "a handler from before the reload still builds on the save that just landed");
  });

  test("control: reusing the old object for the reloaded data (what the identity check saw before) shows the saved grant that was undone", async () => {
    const grants: never[] = [];
    const S0 = grantOf(grants, "clerk");
    const channel = createSaveChannel<typeof S0>(async () => {}, { delayMs: 0 });
    channel.push(nextGrant(channel, S0, "canDesign", true), S0);
    await channel.idle();
    assert.equal(nextGrant(channel, S0, "canPublish", true).canDesign, true, "this is the re-grant the per-fetch copy prevents");
  });
});
