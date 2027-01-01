import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AttributeDefinitionDTO, ColumnDTO, TableDTO } from "@wb/types";
import { SCOPE_PRESETS, availablePresets, scopePaths } from "./scope-presets.ts";

const col = (key: string, extra: Partial<ColumnDTO> = {}) => ({ key, label: key.toUpperCase(), type: "text", deletedAt: null, isSystem: false, linkTableId: null, statusWorkflowId: null, ...extra }) as unknown as ColumnDTO;
const tableWith = (keys: string[], more: ColumnDTO[] = []) => ({ id: "t", columns: [...keys.map((k) => col(k)), ...more] }) as unknown as TableDTO;
const attr = (key: string) => ({ key, label: key, type: "text", options: null, position: 0 }) as AttributeDefinitionDTO;
const tableWithLinkAndStatus = () => tableWith(["name"], [col("approval", { type: "status", statusWorkflowId: "w" }), col("vendor", { type: "link", linkTableId: "vt" })]);
const vendors = tableWith(["owner"], [col("state", { type: "status", statusWorkflowId: "w2" })]);

describe("[builder-ui] scope presets", () => {
  test("preset rules", () => {
    const p = Object.fromEntries(availablePresets(tableWith(["region"]), [attr("region")]).map((x) => [x.key, x.scope]));
    assert.equal(p.all, null);
    assert.deepEqual(p.created_by_me, { "==": [{ var: "row.created_by" }, { var: "actor.id" }] });
    assert.deepEqual(p.assigned_to_me, { in: [{ var: "actor.id" }, { var: "row.assignees" }] });
    assert.deepEqual(p.my_region, { "==": [{ var: "row.region" }, { var: "actor.attributes.region" }] });
  });

  test("my region needs both a region column and a region attribute", () => {
    assert.ok(!availablePresets(tableWith([]), [attr("region")]).some((x) => x.key === "my_region"));
    assert.ok(!availablePresets(tableWith(["region"]), []).some((x) => x.key === "my_region"));
  });

  test("my region is not offered for a table-sourced region attribute", () => {
    const sourced = { ...attr("region"), source: { table: "t2", labelColumn: "name" } } as AttributeDefinitionDTO;
    const keys = availablePresets(tableWith(["region"]), [sourced]).map((x) => x.key);
    assert.ok(!keys.includes("my_region"));
    assert.deepEqual(keys, ["all", "created_by_me", "assigned_to_me"]);
  });

  test("every preset has a label, in a fixed order", () => {
    assert.deepEqual(SCOPE_PRESETS.map((p) => p.key), ["all", "created_by_me", "assigned_to_me", "my_region"]);
    assert.ok(availablePresets(tableWith([]), []).every((p) => p.label.length > 0));
  });

  test("scope paths include status and one-level link traversal", () => {
    const paths = scopePaths(tableWithLinkAndStatus(), [attr("region")], { vt: vendors }).map((p) => p.path);
    for (const p of ["row.name", "row.created_by", "row.assignees", "row._status.approval", "row.vendor.owner", "row.vendor._status.state", "actor.id", "actor.roles", "actor.attributes.region"]) assert.ok(paths.includes(p), p);
    assert.ok(!paths.includes("row.approval"));
  });

  test("a link whose target is not loaded offers no traversal", () =>
    assert.ok(!scopePaths(tableWithLinkAndStatus(), [], {}).some((p) => p.path.startsWith("row.vendor."))));
});
