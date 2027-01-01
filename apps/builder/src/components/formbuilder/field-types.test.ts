import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formDefinitionSchema } from "@wb/forms/logic";
import { fieldFromColumn, isBindable } from "./bind.ts";
import { emptyDefinition, insertField } from "./definition.ts";
import { paletteTypes } from "./field-types.ts";
import { panelContext, panelOptions } from "./panel-options.ts";

const col = (key: string, type: string, extra = {}) => ({ key, label: key, type, deletedAt: null, isSystem: false, ...extra }) as never;

describe("[builder-ui] form palette", () => {
  test("palette offers photo_checklist only with a checklist column", () => {
    assert.equal(paletteTypes().includes("photo_checklist"), false); // no run-local checklist: it would have no column
    assert.equal(paletteTypes().includes("panel"), true);
    assert.equal(isBindable(col("name", "text")), true);
    assert.equal(fieldFromColumn(col("c", "photo_checklist"))?.column, "c"); // the Columns list adds a valid, bound field
    assert.equal(fieldFromColumn(col("c", "photo_checklist"))?.type, "photo_checklist");
    const def = insertField(emptyDefinition(), "s1", fieldFromColumn(col("c", "photo_checklist"))!).def;
    assert.equal(formDefinitionSchema.safeParse(def).success, true); // the added field is valid, not a draft the autosave refuses
    assert.equal(isBindable(col("c", "photo_checklist", { deletedAt: "2026-01-01" })), false);
  });
  test("panel pickers offer link columns, step_form views, the form's actions and status columns", () => {
    const opts = panelOptions(
      [col("asset", "link"), col("name", "text"), col("state", "status"), col("old", "link", { deletedAt: "2026-01-01" })],
      [{ key: "history", label: "History", placements: ["step_form", "tab"] }, { key: "card_only", label: "Card", placements: ["card"] }],
      { actions: [{ id: "lookup", label: "Look up" }] } as never,
    );
    assert.deepEqual(panelContext(opts), { linkColumns: ["asset"], views: ["history"], actions: ["lookup"] });
    assert.deepEqual(opts.statusColumns.map((c) => c.key), ["state"]);
  });
});
