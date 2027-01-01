import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ColumnDTO } from "@wb/types";
import { emptyDefinition, insertField } from "./definition.ts";
import { inertExecute, previewDefinition } from "./preview-definition.ts";

const col = { key: "kind", label: "Kind", type: "single_select", required: true, rules: {}, options: { choices: [{ value: "a", label: "A" }] }, deletedAt: null } as unknown as ColumnDTO;

describe("[builder-ui] form preview definition", () => {
  test("a bound field takes its type, options and required from the column (v3 resolveDefinition)", () => {
    const d = insertField(emptyDefinition(), "s1", { key: "kind", column: "kind", type: "select" }).def;
    const out = previewDefinition(d, [col]);
    const f = out.sections[0]!.fields[0]!;
    assert.equal(f.required, true);
    assert.equal(out.schema_version, 3);
    assert.deepEqual((f.rules as { options?: unknown } | undefined)?.options, [{ value: "a", label: "A" }]);
  });
  test("a file field is never rendered as an uploader, also inside a group", () => {
    let d = insertField(emptyDefinition(), "s1", { key: "doc", type: "file", label: "Doc" }).def;
    d = insertField(d, "s1", { key: "g", type: "group", fields: [{ key: "inner", type: "file" }] } as never).def;
    const fields = previewDefinition(d, []).sections[0]!.fields;
    assert.equal(fields[0]!.type, "display");
    assert.equal(fields[1]!.fields?.[0]?.type, "display");
  });
  test("a verification field is a note, also inside a group", () => {
    let d = insertField(emptyDefinition(), "s1", { key: "v", type: "verification", label: "Check", rules: { operation: "op" } } as never).def;
    d = insertField(d, "s1", { key: "g", type: "group", fields: [{ key: "inner", type: "verification", rules: { operation: "op" } }] } as never).def;
    const fields = previewDefinition(d, []).sections[0]!.fields;
    assert.equal(fields[0]!.type, "display");
    assert.equal(fields[1]!.fields?.[0]?.type, "display");
  });
  test("a photo checklist and a panel are notes in the preview", () => {
    let d = insertField(emptyDefinition(), "s1", { key: "shots", column: "checklist", type: "photo_checklist", label: "Photos" } as never).def;
    d = insertField(d, "s1", { key: "info", type: "panel", label: "Asset", rules: { source: { kind: "link", column: "asset" } } } as never).def;
    const fields = previewDefinition(d, []).sections[0]!.fields;
    assert.equal(fields[0]!.type, "display");
    assert.equal(fields[1]!.type, "display");
  });
  test("the preview executor refuses every call without a request", async () => {
    const res = await inertExecute({} as never);
    assert.equal(res.ok, false);
  });
});
