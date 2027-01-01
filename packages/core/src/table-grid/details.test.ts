import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { RowDTO } from "@wb/types";
import type { DetailField, RestrictableField } from "./details.ts";
import { defaultSections, layoutSections, recordSections, conflictText, detailFields, incomingLinkFilters, initialFormValues, keepLocks, withSavedDetail, withSavedRowInPages, linkedRowLabel, restrictDefinitionToAccess, commitAction } from "./details.ts";

const col = (key: string, type: string, position: number, extra: Record<string, unknown> = {}) =>
  ({ id: `id-${key}`, key, label: key, type, position, isSystem: false, deletedAt: null, ...extra }) as never;

const columns = [
  col("name", "text", 1),
  col("amount", "number", 2),
  col("secret", "text", 3),
  col("state", "status", 4),
  col("gone", "text", 5, { deletedAt: "2026-01-01" }),
  col("created_at", "created_at", 0, { isSystem: true }),
  col("tags", "multi_select", 6),
];
const access = (levels: Record<string, string>, actions = ["view", "edit"]) => ({ columns: levels, actions }) as never;

describe("[ops-ui] record details fields", () => {
  test("hidden and deleted columns are absent; order is position with system columns last", () => {
    const fields = detailFields(columns, access({ name: "edit", amount: "read", secret: "hidden", state: "read", tags: "edit" }));
    assert.deepEqual(fields.map((f) => f.col.key), ["name", "amount", "state", "tags", "created_at"]);
  });
  test("edit only for enterable types the role can edit; status and system columns never", () => {
    const fields = detailFields(columns, access({ name: "edit", amount: "read", state: "edit", tags: "edit", created_at: "edit" }));
    assert.deepEqual(Object.fromEntries(fields.map((f) => [f.col.key, f.mode])), { name: "edit", amount: "read", secret: "read", state: "read", tags: "edit", created_at: "read" });
  });
  test("a column a hidden state lock dropped from the row (still in locked) is a read-only field though the role may edit it", () => {
    const fields = detailFields(columns, access({ name: "edit", secret: "edit" }), ["secret"]);
    assert.deepEqual(Object.fromEntries(fields.map((f) => [f.col.key, f.mode])), { name: "edit", amount: "read", secret: "read", state: "read", tags: "read", created_at: "read" });
  });
  test("without the edit action every field is read-only", () => {
    const fields = detailFields(columns, access({ name: "edit", amount: "edit" }, ["view"]));
    assert.ok(fields.every((f) => f.mode === "read"));
  });
  test("a column with no access entry is shown read-only, as the grid does (only an explicit hidden hides)", () => {
    assert.deepEqual(detailFields([col("x", "text", 1)], access({})).map((f) => f.mode), ["read"]);
  });
  test("a column the row's state locks is read-only even when the role can edit it", () => {
    const fields = detailFields(columns, access({ name: "edit", amount: "edit", tags: "edit" }), ["amount"]);
    assert.deepEqual(Object.fromEntries(fields.filter((f) => ["name", "amount", "tags"].includes(f.col.key)).map((f) => [f.col.key, f.mode])), { name: "edit", amount: "read", tags: "edit" });
  });
  test("a saved row keeps the state locks of the row it replaces; its own locks win when it has them", () => {
    const row = (extra: Record<string, unknown>) => ({ id: "r", version: 2, values: {}, ruleIssues: [], ...extra }) as never;
    assert.deepEqual((keepLocks(row({}), row({ locked: ["amount"] })) as { locked?: string[] }).locked, ["amount"]);
    assert.deepEqual((keepLocks(row({ locked: ["name"] }), row({ locked: ["amount"] })) as { locked?: string[] }).locked, ["name"]);
    assert.equal((keepLocks(row({}), undefined) as { locked?: string[] }).locked, undefined);
  });
});

describe("[ops-ui] a save's answer keeps the cached row's state locks (wb#712)", () => {
  const row = (id: string, version: number, extra: Record<string, unknown> = {}) => ({ id, version, values: { v: version }, ruleIssues: [], ...extra }) as never as RowDTO;
  const locked = (r: RowDTO | undefined) => (r as { locked?: string[] } | undefined)?.locked;

  test("withSavedDetail: the saved row replaces the detail and keeps its locks", () => {
    const out = withSavedDetail({ row: row("r", 2, { locked: ["amount"] }), extra: 1 }, row("r", 3));
    assert.equal(out?.row.version, 3);
    assert.deepEqual(locked(out?.row), ["amount"]);
    assert.equal(out?.extra, 1);
  });
  test("withSavedDetail: an older answer, another row, or no cached detail leaves the cache as it is", () => {
    const d = { row: row("r", 5, { locked: ["amount"] }) };
    assert.equal(withSavedDetail(d, row("r", 4)), d);
    assert.equal(withSavedDetail(d, row("other", 9)), d);
    assert.equal(withSavedDetail(undefined, row("r", 9)), undefined);
  });
  test("withSavedRowInPages: the saved row replaces its cached copy in every page and keeps its locks; others untouched", () => {
    const other = row("o", 1, { locked: ["name"] });
    const old = { pageParams: [null], pages: [{ rows: [row("r", 2, { locked: ["amount"] }), other] }, { rows: [row("r", 2, { locked: ["amount"] })] }] };
    const out = withSavedRowInPages(old, row("r", 3));
    assert.equal(out?.pageParams, old.pageParams);
    for (const p of [out!.pages[0]!, out!.pages[1]!]) {
      assert.equal(p.rows[0]!.version, 3);
      assert.deepEqual(locked(p.rows[0]), ["amount"]);
    }
    assert.equal(out!.pages[0]!.rows[1], other);
  });
  test("withSavedRowInPages: a cached newer version wins; no cache stays none", () => {
    const newer = row("r", 5, { locked: ["amount"] });
    assert.equal(withSavedRowInPages({ pages: [{ rows: [newer] }] }, row("r", 4))!.pages[0]!.rows[0], newer);
    assert.equal(withSavedRowInPages(undefined, row("r", 4)), undefined);
  });
});

describe("[ops-ui] the grid's row-list cache keeps locks after a save", () => {
  const src = readFileSync(new URL("./use-cell-save.ts", import.meta.url), "utf8");
  test("replaceRow merges the saved row through withSavedRowInPages", () => {
    const replaceRow = src.slice(src.indexOf("const replaceRow"), src.indexOf("const cachedRow"));
    assert.match(replaceRow, /setQueriesData<InfiniteData<ListRowsResult>>\(\{ queryKey: tk\.rows\(tableId\) \}, \(old\) => withSavedRowInPages\(old, row\)\)/);
    assert.equal(src.match(/setQueriesData/g)?.length, 1, "every row-list write goes through replaceRow");
  });
});

describe("[ops-ui] conflict text", () => {
  test("empty, arrays, links and scalars", () => {
    assert.equal(conflictText(col("a", "text", 1), undefined, ""), "(empty)");
    assert.equal(conflictText(col("a", "file", 1), undefined, [{ name: "a.pdf" }, { name: "b.pdf" }]), "a.pdf, b.pdf");
    assert.equal(conflictText(col("a", "link", 1), undefined, { id: "1", title: "V1" }), "V1");
    assert.equal(conflictText(col("a", "number", 1), undefined, 4), "4");
  });
});

describe("[ops-ui] links", () => {
  test("show-all filter is one `in` clause on the linking column", () => {
    assert.deepEqual(incomingLinkFilters("vendor", "row-1"), [{ column: "vendor", op: "in", value: ["row-1"] }]);
  });
  test("a linked row without a title falls back to a short id", () => {
    assert.equal(linkedRowLabel({ id: "abcdef123456", title: null }), "abcdef12");
    assert.equal(linkedRowLabel({ id: "x", title: "V1 Acme" }), "V1 Acme");
    assert.equal(linkedRowLabel({ id: "x", title: "" }), "x");
  });
});

describe("[ops-ui] edit-form sections", () => {
  const def = {
    sections: [
      { id: "s1", fields: [{ key: "vendor_name", type: "text", column: "name" }, { key: "intro", type: "display" }] },
      { id: "s2", fields: [{ key: "qty", type: "number", column: "amount" }, { key: "v", type: "record_link", column: "vendor" }, { key: "loose", type: "text" }] },
    ],
  };
  test("initial form values are keyed by field key; link values become their row id", () => {
    assert.deepEqual(initialFormValues(def, { name: "Widget", amount: 3, vendor: { id: "r1", title: "V1" }, other: 1 }), { vendor_name: "Widget", qty: 3, v: "r1" });
  });
});

describe("[ops-ui] edit form column access", () => {
  const def: { sections: { id: string; fields: RestrictableField[] }[] } = {
    sections: [
      { id: "a", fields: [{ key: "n", type: "text", column: "name" }, { key: "s", type: "text", column: "secret" }, { key: "intro", type: "display" }] },
      { id: "b", fields: [{ key: "s2", type: "text", column: "secret" }] },
      { id: "c", fields: [{ key: "g", type: "group", fields: [{ key: "i", type: "text", column: "secret" }] }, { key: "loose", type: "text" }] },
    ],
  };
  test("hidden columns' fields are removed, read columns' fields are read_only, empty sections drop", () => {
    const out = restrictDefinitionToAccess(def, new Set(["name", "amount"]), new Set(["name"]));
    assert.deepEqual(out.sections.map((s) => s.id), ["a", "c"]);
    assert.deepEqual(out.sections[0]!.fields.map((f) => f.key), ["n", "intro"]);
    assert.equal(out.sections[0]!.fields[0]!.read_only, undefined);
    assert.deepEqual(out.sections[1]!.fields.map((f) => f.key), ["loose"]);
  });
  test("a read column gets read_only and the input is not mutated", () => {
    const out = restrictDefinitionToAccess(def, new Set(["name", "secret"]), new Set(["name"]));
    assert.equal(out.sections[0]!.fields[1]!.read_only, true);
    assert.equal(out.sections[2]!.fields[0]!.fields![0]!.read_only, true);
    assert.equal(def.sections[0]!.fields[1]!.read_only, undefined);
  });
});

describe("[ops-ui] details commit action", () => {
  const pending = (value: unknown) => ({ value, pending: true });
  const failed = (value: unknown, kind = "validation") => ({ value, pending: false, error: { kind } });
  test("no entry: compare with the server value", () => {
    assert.equal(commitAction(undefined, false, false), "skip");
    assert.equal(commitAction(undefined, false, true), "save");
    assert.equal(commitAction(undefined, null, undefined), "skip");
  });
  test("reverting while a save is pending is sent", () => {
    assert.equal(commitAction(pending(true), false, false), "save");
    assert.equal(commitAction(pending(true), false, true), "skip");
  });
  test("after a failed save: back at the server value clears, another value saves", () => {
    assert.equal(commitAction(failed("x@"), "a@b.c", "a@b.c"), "clear");
    assert.equal(commitAction(failed("x@"), "a@b.c", "y@z.c"), "save");
  });
  test("a conflict waits for its resolution", () => {
    assert.equal(commitAction(failed("x", "conflict"), "a", "a"), "skip");
  });
});

describe("[ops-ui] record layout sections (CE-O5)", () => {
  const access = { actions: ["edit"], columns: { name: "edit", amount: "edit", secret: "hidden", state: "read", tags: "hidden" } } as never;
  const fields = detailFields(columns, access); // name, amount, state, created_at (secret hidden, gone deleted)
  const keys = (f: { col: { key: string } }[]) => f.map((x) => x.col.key);
  const sec = (id: string, fieldKeys: string[], extra: Record<string, unknown> = {}) => ({ id, title: id, columns: 2 as const, fields: fieldKeys, ...extra });

  test("no layout (or no sections): null, the caller keeps the flat list", () => {
    assert.equal(layoutSections(fields, undefined, []), null);
    assert.equal(layoutSections(fields, { sections: [] }, []), null);
  });
  test("sections keep their order and each section's field order; the fields are the same objects as the flat list's", () => {
    const out = layoutSections(fields, { sections: [sec("money", ["state", "amount"]), sec("who", ["name"], { columns: 1, collapsed: true })] }, [])!;
    assert.deepEqual(out.map((s) => s.id), ["money", "who", "other"]);
    assert.deepEqual(keys(out[0]!.fields), ["state", "amount"]);
    assert.equal(out[0]!.fields[1], fields.find((f) => f.col.key === "amount"));
    assert.deepEqual([out[1]!.columns, out[1]!.collapsed], [1, true]);
    assert.deepEqual([out[0]!.columns, out[0]!.collapsed], [2, false]);
  });
  test("columns the access hides, deleted or unknown keys never appear, and an emptied section is dropped", () => {
    const out = layoutSections(fields, { sections: [sec("a", ["secret", "gone", "nope"]), sec("b", ["name", "secret"])] }, [])!;
    assert.deepEqual(out.map((s) => s.id), ["b", "other"]);
    assert.deepEqual(keys(out.flatMap((s) => s.fields)).sort(), ["amount", "created_at", "name", "state"]);
  });
  test("a field in no section is shown after them (a layout cannot hide a field by leaving it out)", () => {
    const out = layoutSections(fields, { sections: [sec("a", ["name"])] }, [])!;
    const other = out.at(-1)!;
    assert.equal(other.id, "other");
    assert.deepEqual(keys(other.fields), ["amount", "state", "created_at"]);
  });
  test("visibleToRoles: shown when the caller holds one of the roles, else the section is omitted and its fields are NOT moved to 'other'", () => {
    const layout = { sections: [sec("a", ["name"]), sec("fin", ["amount"], { visibleToRoles: ["finance", "admin"] })] };
    const support = layoutSections(fields, layout, ["member", "support"])!;
    assert.deepEqual(support.map((s) => s.id), ["a", "other"]);
    assert.deepEqual(keys(support.flatMap((s) => s.fields)).includes("amount"), false);
    const finance = layoutSections(fields, layout, ["member", "finance"])!;
    assert.deepEqual(finance.map((s) => s.id), ["a", "fin", "other"]);
    assert.deepEqual(layoutSections(fields, { sections: [sec("fin", ["amount"], { visibleToRoles: [] })] }, [])!.map((s) => s.id), ["fin", "other"]); // empty list = everyone
  });
  test("when every field is placed there is no 'other' section", () => {
    const out = layoutSections(fields, { sections: [sec("a", ["name", "amount", "state", "created_at"])] }, [])!;
    assert.deepEqual(out.map((s) => s.id), ["a"]);
  });
});

describe("[ops-ui] default record sections (no layout)", () => {
  let n = 0;
  const f = (key: string): DetailField => ({ col: col(key, "text", ++n), mode: "read" });
  const sys = (key: string): DetailField => ({ col: col(key, "created_at", ++n, { isSystem: true }), mode: "read" });
  test("no layout: own fields in Details, system fields in a closed Record info", () => {
    const s = defaultSections([f("title"), f("amount"), sys("created_at"), sys("updated_by")]);
    assert.deepEqual(s.map((x) => [x.id, x.title, x.collapsed, x.fields.map((y) => y.col.key)]), [
      ["details", "Details", false, ["title", "amount"]],
      ["record-info", "Record info", true, ["created_at", "updated_by"]],
    ]);
    assert.ok(s.every((x) => x.columns === 2));
  });
  test("a person who sees no system field gets no Record info card, and the reverse", () => {
    assert.deepEqual(defaultSections([f("title")]).map((x) => x.id), ["details"]);
    assert.deepEqual(defaultSections([sys("created_at")]).map((x) => x.id), ["record-info"]);
    assert.deepEqual(defaultSections([]), []);
  });
});

describe("[ops-ui] which cards a record page shows", () => {
  let n = 100;
  const f = (key: string): DetailField => ({ col: col(key, "text", ++n), mode: "read" });
  const fields = [f("a"), f("b")];
  const layout = { sections: [{ id: "x", title: "X", columns: 2 as const, fields: ["a"] }] };
  test("a layout wins; with none, the automatic cards", () => {
    assert.deepEqual(recordSections(fields, layout, [], false)!.map((s) => s.id), ["x", "other"]);
    assert.deepEqual(recordSections(fields, undefined, [], false)!.map((s) => s.id), ["details"]);
  });
  test("a layout with no section counts as no layout (layoutSections says so too)", () => {
    assert.deepEqual(recordSections(fields, { sections: [] }, [], false)!.map((s) => s.id), ["details"]);
  });
  test("a table with an edit form keeps the flat list when the form is unavailable (null)", () => {
    assert.equal(recordSections(fields, undefined, [], true), null);
    assert.deepEqual(recordSections(fields, layout, [], true)!.map((s) => s.id), ["x", "other"]);
  });
});
