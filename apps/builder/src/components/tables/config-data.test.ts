import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AlterTableRequestSchema, type ColumnDTO, type TableDTO } from "@wb/types";
import { configDataRefusal, configDataRequest, configDataView, rowKeyChangePending } from "./config-data.ts";

const col = (key: string, type = "text", extra: Record<string, unknown> = {}) =>
  ({ id: `id-${key}`, key, label: key.toUpperCase(), type, isSystem: false, calc: null, deletedAt: null, mask: null, ...extra }) as unknown as ColumnDTO;
const table = (columns: ColumnDTO[], extra: Record<string, unknown> = {}) => ({ id: "t1", columns, dataRole: "operational", rowKeyColumnId: null, archivedAt: null, ...extra }) as unknown as TableDTO;

describe("[builder-ui] config data switch", () => {
  test("a plain table can be switched on; the row key can be any plain column (not system, calculated or a link)", () => {
    const v = configDataView(table([col("code"), col("sys", "text", { isSystem: true }), col("total", "number", { calc: {} }), col("parent", "link"), col("gone", "text", { deletedAt: "x" }), col("label")]));
    assert.deepEqual(v.blockers, []);
    assert.deepEqual(v.keyCandidates.map((c) => c.key), ["code", "label"]);
    assert.equal(v.on, false);
  });

  test("masked, personal and file columns keep it off, and say which columns", () => {
    const v = configDataView(table([col("code"), col("ssn", "text", { mask: { kind: "last", n: 4 } }), col("mail", "email"), col("doc", "file")]));
    assert.deepEqual(v.blockers.map((b) => [b.code, b.columns]), [["config_personal_column", ["ssn", "mail"]], ["config_file_column", ["doc"]]]);
    assert.match(v.blockers[0]!.message, /SSN, MAIL/);
  });

  test("a table that is already config data shows no blockers (turning it off is always possible) and its row key", () => {
    const v = configDataView(table([col("code"), col("mail", "email")], { dataRole: "config", rowKeyColumnId: "id-code" }));
    assert.equal(v.on, true);
    assert.equal(v.rowKeyId, "id-code");
    assert.deepEqual(v.blockers, []);
  });

  test("the request: turning on needs a row key; changing the key and turning off are their own requests; no change sends nothing", () => {
    const off = table([col("code")]);
    assert.equal(configDataRequest(off, { on: true, rowKeyId: null }), null);
    assert.equal(configDataRequest(off, { on: false, rowKeyId: null }), null);
    const on = configDataRequest(off, { on: true, rowKeyId: "id-code" });
    assert.deepEqual(on, { dataRole: "config", rowKeyColumn: "id-code" });
    assert.ok(AlterTableRequestSchema.safeParse(on).success);
    const cfg = table([col("code"), col("label")], { dataRole: "config", rowKeyColumnId: "id-code" });
    assert.equal(configDataRequest(cfg, { on: true, rowKeyId: "id-code" }), null);
    assert.deepEqual(configDataRequest(cfg, { on: true, rowKeyId: "id-label" }), { rowKeyColumn: "id-label" });
    const down = configDataRequest(cfg, { on: false, rowKeyId: null });
    assert.deepEqual(down, { dataRole: "operational", rowKeyColumn: null });
    assert.ok(AlterTableRequestSchema.safeParse(down).success);
  });

  test("the server's reasons have copy; an unknown one has none (the generic title is shown)", () => {
    for (const r of ["config_personal_column", "config_file_column", "config_table_has_rows", "config_no_row_key", "row_key_not_unique", "config_links_operational"]) {
      assert.ok(configDataRefusal(r));
    }
    assert.equal(configDataRefusal("other"), null);
    assert.equal(configDataRefusal(undefined), null);
  });
});

describe("[builder-ui] config data row key change", () => {
  test("changing the key of a config table waits for a confirmation; nothing else does", () => {
    const cfg = table([col("code"), col("label")], { dataRole: "config", rowKeyColumnId: "id-code" });
    assert.equal(rowKeyChangePending(cfg, "id-label"), true);
    assert.equal(rowKeyChangePending(cfg, "id-code"), false);
    assert.equal(rowKeyChangePending(cfg, ""), false);
    assert.equal(rowKeyChangePending(table([col("code")]), "id-code"), false);
  });

  test("the key must be required and unique first: the refusals are worded", () => {
    for (const r of ["config_row_key_not_enforced", "config_row_key_enforced"]) assert.ok(configDataRefusal(r));
  });
});
