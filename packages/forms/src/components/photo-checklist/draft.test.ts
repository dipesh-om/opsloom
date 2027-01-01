import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PhotoChecklistValue } from "@wb/types";
import { addPhoto, addPhotoCapped, removePhoto, setNa, setPhotoRemark, setShotRemark, setVerdict, totalPhotos } from "./draft.ts";

const ph = (n: string) => ({ path: `p/${n}`, name: `${n}.jpg`, size: 1, mime: "image/jpeg" });

describe("[ops-ui] photo checklist draft", () => {
  test("addPhoto starts from nothing, appends, and does not mutate", () => {
    const a = addPhoto(null, "front", ph("1"));
    const b = addPhoto(a, "front", ph("2"));
    assert.deepEqual(a.shots.front!.photos.map((p) => p.path), ["p/1"]);
    assert.deepEqual(b.shots.front!.photos.map((p) => p.path), ["p/1", "p/2"]);
  });
  test("a photo cannot be N/A: adding a photo clears N/A, and N/A clears photos", () => {
    const na = setNa(null, "front", true);
    assert.equal(na.shots.front!.na, true);
    const withPhoto = addPhoto(na, "front", ph("1"));
    assert.equal(withPhoto.shots.front!.na, undefined);
    assert.equal(setNa(withPhoto, "front", true).shots.front!.photos.length, 0);
  });
  test("removePhoto drops the shot entry when it becomes empty", () => {
    const v = addPhoto(null, "front", ph("1"));
    assert.deepEqual(removePhoto(v, "front", "p/1").shots, {});
  });
  test("remarks: set, trimmed to the limit by the caller, empty removes", () => {
    let v: PhotoChecklistValue = addPhoto(null, "front", ph("1"));
    v = setPhotoRemark(v, "front", "p/1", "scratch");
    assert.equal(v.shots.front!.photos[0]!.remark, "scratch");
    v = setPhotoRemark(v, "front", "p/1", "");
    assert.equal("remark" in v.shots.front!.photos[0]!, false);
    v = setShotRemark(v, "front", "why");
    assert.equal(v.shots.front!.remark, "why");
    v = setShotRemark(v, "front", "");
    assert.equal(v.shots.front!.remark, undefined);
  });
  test("verdicts set and clear; totalPhotos counts all shots", () => {
    let v = setVerdict(null, "g1", "not_ok");
    assert.equal(v.groups!.g1!.verdict, "not_ok");
    v = setVerdict(v, "g1", null);
    assert.equal(v.groups, undefined);
    v = addPhoto(addPhoto(v, "a", ph("1")), "b", ph("2"));
    assert.equal(totalPhotos(v), 2);
    assert.equal(totalPhotos(null), 0);
  });
  test("addPhotoCapped keeps the shot's cap and never adds a path twice", () => {
    const one = addPhotoCapped(null, "plate", ph("1"), 1);
    assert.deepEqual(one?.shots.plate!.photos.map((p) => p.path), ["p/1"]);
    assert.equal(addPhotoCapped(one, "plate", ph("2"), 1), null); // full: the caller drops the photo
    assert.equal(addPhotoCapped(one, "plate", ph("1"), 1), one); // already there: unchanged
    assert.deepEqual(addPhotoCapped(one, "plate", ph("2"), 2)?.shots.plate!.photos.map((p) => p.path), ["p/1", "p/2"]);
  });
});
