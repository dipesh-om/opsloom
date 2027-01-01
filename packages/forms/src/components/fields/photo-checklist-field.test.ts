import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PhotoChecklistOptionsSchema, type PhotoChecklistValue } from "@wb/types";
import type { FormDefinition, FormField } from "../../logic/types.ts";
import { createFormBlockers, UPLOADING_MESSAGE } from "../form-blockers.ts";
import { compareView, loadCompare, uploadGate } from "../photo-checklist/checklist-model.ts";
import { formResolver } from "../resolver.ts";

const options = PhotoChecklistOptionsSchema.parse({
  groups: [
    { id: "front", title: "Front", verdict: true, shots: [{ id: "bumper", label: "Front bumper" }, { id: "plate", label: "Plate" }] },
    { id: "rear", title: "Rear", shots: [{ id: "tail", label: "Tail" }] },
  ],
});
const photo = (n: string) => ({ path: `ws/t/r/${n}.jpg`, name: `${n}.jpg`, size: 10, mime: "image/jpeg" });
const complete: PhotoChecklistValue = {
  shots: { bumper: { photos: [photo("a")] }, plate: { photos: [photo("b")] }, tail: { photos: [photo("c")] } },
  groups: { front: { verdict: "ok" } },
} as PhotoChecklistValue;

const field = { key: "photos", type: "photo_checklist", column: "photos", label: "Photos", required: true, rules: { checklist: options } } as unknown as FormField;
const definition: FormDefinition = {
  schema_version: 3,
  settings: { store_at: null, submit_label: "Submit", layout: "single" },
  sections: [{ id: "s1", title: "", description: null, columns: 1, visible_if: null, fields: [field] }],
  actions: [],
} as unknown as FormDefinition;

describe("[forms] photo checklist field", () => {
  test("field disables submit while photos upload", async () => {
    const blockers = createFormBlockers();
    const resolve = formResolver(definition, {}, { blockers });
    const values = { photos: complete };
    const run = () => resolve(values, undefined, {} as never);
    assert.deepEqual((await run()).errors, {}, "a complete checklist submits");

    blockers.set("photos", UPLOADING_MESSAGE);
    const blocked = await run();
    assert.equal((blocked.errors as { photos?: { message?: string } }).photos?.message, UPLOADING_MESSAGE);
    assert.deepEqual(blockers.errors(), { photos: UPLOADING_MESSAGE });
    assert.equal(blockers.blocked(), true);

    blockers.set("photos", null);
    assert.deepEqual((await run()).errors, {}, "uploads done: submit works again");
    assert.equal(blockers.blocked(), false);
  });

  test("field shows shortfall lines until complete", () => {
    const partial = { shots: { bumper: { photos: [photo("a")] } } } as PhotoChecklistValue;
    const gate = uploadGate(options, partial, 0, true);
    assert.ok(gate.shortfalls.length >= 2, "one line per missing shot or verdict");
    assert.ok(gate.invalid, "an incomplete required checklist is not valid yet");
    const done = uploadGate(options, complete, 0);
    assert.deepEqual(done.shortfalls, []);
    assert.equal(done.invalid, undefined);
    assert.equal(done.uploading, false);
    assert.equal(uploadGate(options, complete, 2).uploading, true);
  });

  test("compare shows the earlier photos per shot read-only", () => {
    const view = compareView(options, complete);
    assert.ok(view);
    const front = view.find((g) => g.id === "front");
    assert.equal(front?.verdict, "ok");
    assert.deepEqual(front?.shots.map((s) => [s.id, s.photos.length]), [["bumper", 1], ["plate", 1]]);
    assert.equal(view.find((g) => g.id === "rear")?.shots[0]?.photos[0]?.path, photo("c").path);
  });

  test("compare shows nothing when the earlier value is hidden", async () => {
    assert.equal(compareView(options, null), null);
    assert.equal(compareView(options, { shots: {} } as PhotoChecklistValue), null);
    const args = { statusColumn: "status", steps: ["intake"], column: "photos" };
    assert.equal(await loadCompare(async () => null, args), null, "no value");
    assert.equal(await loadCompare(undefined, args), null, "host has no compare read");
    assert.equal(
      await loadCompare(async () => {
        throw new Error("forbidden");
      }, args),
      null,
      "a refused read is never an error",
    );
    assert.deepEqual(await loadCompare(async (...a) => (a[2] === "photos" ? complete : null), args), complete);
  });
});
