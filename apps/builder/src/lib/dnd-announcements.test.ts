import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { dragAnnouncements, listItems } from "./dnd-announcements.ts";

const a = dragAnnouncements(listItems([
  { id: "c1", label: "Customer" },
  { id: "c2", label: "Status" },
  { id: "c3", label: "Amount" },
]));
const item = (id: string) => ({ id });

describe("[builder-ui] drag-and-drop screen reader announcements", () => {
  test("they name rows by label and position, never by id", () => {
    assert.equal(a.onDragStart?.({ active: item("c1") } as never), "Picked up Customer, position 1 of 3.");
    assert.equal(a.onDragOver?.({ active: item("c1"), over: item("c3") } as never), "Customer is over Amount, position 3 of 3.");
    assert.equal(a.onDragEnd?.({ active: item("c1"), over: item("c2") } as never), "Customer moved to position 2 of 3.");
    assert.equal(a.onDragCancel?.({ active: item("c2"), over: null } as never), "Move cancelled; Status stays at position 2 of 3.");
  });

  test("an item over itself is not announced, so the pick-up message is not overwritten", () => {
    assert.equal(a.onDragOver?.({ active: item("c1"), over: item("c1") } as never), undefined);
  });

  test("dropping outside any target says nothing moved", () => {
    assert.equal(a.onDragEnd?.({ active: item("c2"), over: null } as never), "Status dropped; nothing moved.");
    assert.equal(a.onDragOver?.({ active: item("c2"), over: null } as never), "Status is not over a target.");
  });

  test("items without a position (palette, sections) are named only", () => {
    const b = dragAnnouncements((id) => (id === "s1" ? { name: "section Intro" } : id === "t1" ? { name: "Text field" } : null));
    assert.equal(b.onDragStart?.({ active: item("t1") } as never), "Picked up Text field.");
    assert.equal(b.onDragEnd?.({ active: item("t1"), over: item("s1") } as never), "Text field dropped on section Intro.");
  });

  test("an unknown id falls back to a generic word, not the raw id", () => {
    assert.equal(a.onDragStart?.({ active: item("zzz-uuid") } as never), "Picked up item.");
  });
});
