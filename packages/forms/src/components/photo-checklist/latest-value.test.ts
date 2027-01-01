import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PhotoChecklistValue, PhotoRef } from "@wb/types";
import { addPhoto } from "./draft.ts";
import { createLatestValue } from "./latest-value.ts";

const ref = (n: number): PhotoRef => ({ path: `p${n}.jpg`, name: `p${n}.jpg`, size: 1, mime: "image/jpeg" });

describe("[forms] photo checklist latest value", () => {
  test("two uploads finishing before the parent re-renders both land, even when a render shows the stale prop", () => {
    const start = null as PhotoChecklistValue | null;
    const latest = createLatestValue<PhotoChecklistValue | null>(start);

    // photo 1 finishes
    latest.emit(addPhoto(latest.current(), "bumper", ref(1)));
    // a render happens that still shows the old prop (the queue's SyncLane re-render)
    latest.sync(start);
    // photo 2 finishes
    latest.emit(addPhoto(latest.current(), "bumper", ref(2)));
    assert.deepEqual(latest.current()?.shots.bumper.photos.map((p) => p.path), ["p1.jpg", "p2.jpg"]);
  });

  test("a new prop value from the parent replaces the latest value", () => {
    const latest = createLatestValue<PhotoChecklistValue | null>(null);
    const fromParent = addPhoto(null, "bumper", ref(9));
    latest.sync(fromParent);
    assert.equal(latest.current(), fromParent);
  });
});
