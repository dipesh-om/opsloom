import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PhotoChecklistValue } from "@wb/types";
import { checklistDirty, sameChecklist } from "./dirty.ts";

const ref = { mime: "image/jpeg", name: "a.jpg", path: "t/r/c/a.jpg", size: 5 };

describe("[forms] photo checklist dirty", () => {
  test("the same checklist with keys in another order is not different", () => {
    const draft = { shots: { bumper: { photos: [{ path: ref.path, name: ref.name, size: ref.size, mime: ref.mime }] }, roof: { photos: [], na: true } } } as unknown as PhotoChecklistValue;
    const fromServer = { shots: { roof: { na: true, photos: [] }, bumper: { photos: [{ mime: ref.mime, name: ref.name, path: ref.path, size: ref.size }] } } } as unknown as PhotoChecklistValue;
    assert.equal(sameChecklist(draft, fromServer), true);
    assert.equal(checklistDirty(draft, fromServer), false);
  });

  test("a different photo list or order of photos is different; null equals null", () => {
    const a = { shots: { s: { photos: [ref, { ...ref, path: "x" }] } } } as unknown as PhotoChecklistValue;
    const b = { shots: { s: { photos: [{ ...ref, path: "x" }, ref] } } } as unknown as PhotoChecklistValue;
    assert.equal(sameChecklist(a, b), false);
    assert.equal(sameChecklist(null, null), true);
    assert.equal(sameChecklist(null, a), false);
    assert.equal(sameChecklist(undefined, null), true);
  });

  test("a host-supplied dirty flag wins over the comparison (record page save cycle)", () => {
    const draft = { shots: { s: { photos: [ref], remark: "only a remark the server drops" } } } as unknown as PhotoChecklistValue;
    assert.equal(checklistDirty(draft, null), true);
    assert.equal(checklistDirty(draft, null, false), false, "the save settled clean");
    assert.equal(checklistDirty(null, null, true), true);
  });
});
