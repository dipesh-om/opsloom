import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PhotoChecklistValue } from "@wb/types";
import type { PendingEntry } from "./pending-store.ts";
import { restoreAction, type RestoreContext } from "./restore-plan.ts";

const ref = (n: string) => ({ path: `p/${n}`, name: `${n}.png`, size: 1, mime: "image/png" });
const entry = (uid: string, key: string, uploaded?: string): PendingEntry => ({
  uid, userId: "u1", workspaceId: "w1", scope: "s1", key, file: new Blob(["x"]), name: `${uid}.png`, type: "image/png", savedAt: 1,
  ...(uploaded ? { ref: ref(uploaded) } : {}),
});
const ctx = (over: Partial<RestoreContext> = {}): RestoreContext => ({
  known: new Set(), saved: new Set(), max: new Map([["plate", 1], ["bumper", 3]]), value: null, queued: () => 0, ...over,
});
const withPlate: PhotoChecklistValue = { shots: { plate: { photos: [ref("1")] } } };

describe("[ops-ui] photo checklist restore plan", () => {
  test("a device copy from an earlier page comes back: uploaded ones into the value, the rest into the queue", () => {
    assert.deepEqual(restoreAction(entry("a", "bumper", "a"), ctx()), { do: "add", ref: ref("a") });
    assert.deepEqual(restoreAction(entry("b", "bumper"), ctx()), { do: "queue" });
  });

  test("a saved, unknown-shot or broken copy is dropped", () => {
    assert.deepEqual(restoreAction(entry("a", "bumper", "a"), ctx({ saved: new Set(["p/a"]) })), { do: "drop" });
    assert.deepEqual(restoreAction(entry("a", "gone"), ctx()), { do: "drop" });
    assert.deepEqual(restoreAction({ ...entry("a", "bumper"), name: "" }, ctx()), { do: "drop" });
  });

  // The e2e "2 of 1 photos": the photo was picked on this page while the restore waited, and its upload landed while the
  // restore's read was in flight, so the read shows no `ref` and the queue no longer holds it. It must be left alone (not
  // queued again, and its device copy kept until the checklist is saved).
  test("a copy this input picked itself is left alone, whatever the read shows", () => {
    const known = new Set(["mine"]);
    assert.deepEqual(restoreAction(entry("mine", "plate"), ctx({ known, value: withPlate })), { do: "skip" });
    assert.deepEqual(restoreAction(entry("mine", "plate", "1"), ctx({ known, value: withPlate })), { do: "skip" });
  });

  test("a copy beyond the shot's cap is dropped, counting the photos in the value and in the queue", () => {
    assert.deepEqual(restoreAction(entry("old", "plate"), ctx({ value: withPlate })), { do: "drop" });
    assert.deepEqual(restoreAction(entry("old", "plate", "2"), ctx({ value: withPlate })), { do: "drop" });
    assert.deepEqual(restoreAction(entry("old", "plate"), ctx({ queued: (s) => (s === "plate" ? 1 : 0) })), { do: "drop" });
    assert.deepEqual(restoreAction(entry("old", "bumper"), ctx({ queued: () => 2 })), { do: "queue" });
  });

  test("an uploaded copy whose photo is already in the value is not counted against the cap", () => {
    assert.deepEqual(restoreAction(entry("x", "plate", "1"), ctx({ value: withPlate })), { do: "add", ref: ref("1") });
  });
});
