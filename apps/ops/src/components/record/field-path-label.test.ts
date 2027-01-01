import assert from "node:assert/strict";
import { test } from "node:test";
import type { FormDefinition } from "@wb/forms/logic";
import { fieldPathLabel } from "./field-path-label.ts";

const def = {
  sections: [
    { id: "s1", title: "Contact", fields: [{ key: "email", type: "email", label: "Email" }] },
    { id: "s2", title: "", fields: [{ key: "items", type: "group", label: "Items", fields: [{ key: "qty", type: "number", label: "Quantity" }, { key: "note", type: "text" }] }] },
  ],
} as unknown as Pick<FormDefinition, "sections">;

test("a plain field is its section and label", () => assert.equal(fieldPathLabel(def, "email"), "Contact › Email"));
test("a group row field names the row and the field; a section without a title is skipped", () => {
  assert.equal(fieldPathLabel(def, "items.0.qty"), "Items › row 1 › Quantity");
  assert.equal(fieldPathLabel(def, "items.2.note"), "Items › row 3 › note");
  assert.equal(fieldPathLabel(def, "items.1"), "Items › row 2");
});
test("a key the form does not have stays as the path", () => assert.equal(fieldPathLabel(def, "ghost.0.x"), "ghost.0.x"));
test("a path that is not key, key.row or key.row.key stays whole", () => {
  assert.equal(fieldPathLabel(def, "items.0.qty.x"), "items.0.qty.x"); // too deep
  assert.equal(fieldPathLabel(def, "email.0"), "email.0"); // an index on a field that is not a group
  assert.equal(fieldPathLabel(def, "items.-1.qty"), "items.-1.qty");
  assert.equal(fieldPathLabel(def, "items..qty"), "items..qty");
});
