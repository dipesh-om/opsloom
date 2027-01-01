import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ColumnDTOSchema, SyncMappingSchema, TypeSchemaSchema, type ColumnDTO, type FunctionRef, type SyncMapping, type TypeIssue, type TypeSchema } from "@wb/types";
import {
  assumePresent,
  autoMap,
  checkMapping,
  filterPaths,
  columnOptions,
  FIELD_TYPE_CHOICES,
  issuesByRow,
  matchByExtra,
  matchChoices,
  matchText,
  parseSource,
  snakeCase,
  sourceFor,
  sourceSuggestions,
  withFieldType,
  writableColumns,
} from "./mapping.ts";

const col = (key: string, type: ColumnDTO["type"] = "text", extra: Partial<ColumnDTO> = {}): ColumnDTO => ({
  id: `c_${key}`,
  tableId: "t1",
  key,
  label: key,
  type,
  position: 0,
  required: false,
  unique: false,
  defaultValue: null,
  options: {},
  rules: {},
  width: null,
  hidden: false,
  isSystem: false,
  linkTableId: null,
  linkOnDelete: null,
  statusWorkflowId: null,
  deletedAt: null,
  indexStatus: "ready", calc: null, calcStatus: null, calcHiddenOverride: false,
  ...extra,
});
const text: TypeSchema = { type: "string", "x-wb-type": "text" };
const rec: TypeSchema = {
  type: "object",
  "x-wb-type": "object",
  properties: { id: text, "Vendor Name": text, amount: text },
  required: ["id", "Vendor Name", "amount"],
};
const fnRef = (versionId: string): FunctionRef => ({ functionId: "f1", versionId, bindings: [] });
const ids = (m: SyncMapping[]) => m.map((x) => x.columnId);

describe("[builder-ui] sync mapping: source paths", () => {
  test("sourceFor writes identifiers as $.name and everything else as a quoted segment", () => {
    assert.equal(sourceFor("amount"), "$.amount");
    assert.equal(sourceFor("Vendor Name"), '$["Vendor Name"]');
    assert.equal(sourceFor("a.b"), '$["a.b"]');
    assert.equal(sourceFor('say "hi"'), '$["say \\"hi\\""]');
    assert.equal(sourceFor("1st"), '$["1st"]');
  });
  test("parseSource accepts what the server's parsePath accepts and refuses the rest", () => {
    assert.deepEqual(parseSource("$.a.b"), ["a", "b"]);
    assert.deepEqual(parseSource('$["Vendor Name"].x'), ["Vendor Name", "x"]);
    assert.deepEqual(parseSource('$["a\\"b"]'), ['a"b']);
    assert.deepEqual(parseSource("$"), []);
    for (const bad of ["", "a.b", "$.", "$..a", "$[0]", "$['a']", "$.a[*]", '$["a"', '$["a\\n"]', "$.a-b"]) assert.equal(parseSource(bad), null, bad);
  });
  test("sourceFor round-trips through parseSource", () => {
    for (const k of ["amount", "Vendor Name", 'q"x', "back\\slash", "a.b", "$dollar"]) assert.deepEqual(parseSource(sourceFor(k)), [k]);
  });
});

describe("[builder-ui] sync mapping: autoMap", () => {
  test("snakeCase", () => {
    assert.equal(snakeCase("Vendor Name"), "vendor_name");
    assert.equal(snakeCase("vendorName"), "vendor_name");
    assert.equal(snakeCase("updated-at"), "updated_at");
    assert.equal(snakeCase("  Total  Amount (INR) "), "total_amount_inr");
  });
  test("autoMap matches snake-cased source keys to column keys", () =>
    assert.deepEqual(
      autoMap(rec, [col("vendor_name", "text"), col("amount", "number")]).map((m) => m.source),
      ['$["Vendor Name"]', "$.amount"],
    ));
  test("autoMap sets columnId to the column id, and every mapping is a valid SyncMapping", () => {
    const m = autoMap(rec, [col("vendor_name"), col("amount", "number")]);
    assert.deepEqual(ids(m), ["c_vendor_name", "c_amount"]);
    for (const x of m) assert.ok(SyncMappingSchema.safeParse(x).success);
  });
  test("autoMap never targets system, status, deleted or already-mapped columns, and skips columns with no source", () => {
    const columns = [
      col("id", "auto_number", { isSystem: true }),
      col("amount", "status"),
      col("vendor_name", "text", { deletedAt: "2026-01-01T00:00:00Z" }),
      col("created_at", "created_at", { isSystem: true }),
    ];
    assert.deepEqual(autoMap({ ...rec, properties: { ...rec.properties, created_at: text } }, columns), []);
  });
  test("two sources that snake-case to one column map it once (the first wins)", () => {
    const s: TypeSchema = { ...rec, properties: { "Vendor Name": text, vendor_name: text } };
    assert.deepEqual(autoMap(s, [col("vendor_name")]).map((m) => m.source), ['$["Vendor Name"]']);
  });
  test("a record schema without properties maps nothing", () => assert.deepEqual(autoMap({ type: "array", "x-wb-type": "list" }, [col("a")]), []));
  test("autoMap keeps nothing for a source whose column is already used (existing mapping) when asked to extend", () => {
    const existing: SyncMapping[] = [{ source: "$.zzz", columnId: "c_amount" }];
    assert.deepEqual(ids(autoMap(rec, [col("vendor_name"), col("amount", "number")], existing)), ["c_vendor_name"]);
  });
});

describe("[builder-ui] sync mapping: checkMapping", () => {
  test("checkMapping flags a text source into a number column", () =>
    assert.equal(checkMapping(rec, [col("amount", "number")], [{ source: "$.amount", columnId: "c_amount" }]).c_amount!.length > 0, true));
  test("the issue names what was expected", () => {
    const r = checkMapping(rec, [col("amount", "number")], [{ source: "$.amount", columnId: "c_amount" }]);
    assert.ok((r.c_amount as TypeIssue[]).every((i) => typeof i.message === "string" && i.message.length > 0));
  });
  test("a compatible mapping has no issues", () =>
    assert.deepEqual(checkMapping(rec, [col("amount", "text")], [{ source: "$.amount", columnId: "c_amount" }]), {}));
  test("a link column matched by reference takes a text source", () => {
    const link = col("drawdown", "link", { linkTableId: "t_2" });
    assert.deepEqual(checkMapping(rec, [link], [{ source: "$.id", columnId: "c_drawdown", matchBy: { columnId: "c_reference" } }]), {});
  });
  test("a link column matched by reference takes a number source too, and a source of another type is still flagged", () => {
    const link = col("drawdown", "link", { linkTableId: "t_2" });
    const numeric: TypeSchema = { type: "object", properties: { ref: { type: "number", "x-wb-type": "number" }, flag: { type: "boolean", "x-wb-type": "checkbox" } } } as unknown as TypeSchema;
    const m = (source: string) => [{ source, columnId: "c_drawdown", matchBy: { columnId: "c_reference" } }];
    assert.deepEqual(checkMapping(numeric, [link], m("$.ref")), {});
    assert.equal(checkMapping(numeric, [link], m("$.flag")).c_drawdown!.length > 0, true);
  });
  test("a transform's declared output is checked instead of the source", () => {
    const num: TypeSchema = { type: "number", "x-wb-type": "number" };
    const mapping = [{ source: "$.amount", columnId: "c_amount", transform: fnRef("v1") }];
    assert.deepEqual(checkMapping(rec, [col("amount", "number")], mapping, new Map([["v1", num]])), {});
    assert.equal(checkMapping(rec, [col("amount", "date")], mapping, new Map([["v1", num]])).c_amount!.length > 0, true);
  });
  test("a transform whose output is unknown is not checked (the server checks it once pinned)", () =>
    assert.deepEqual(checkMapping(rec, [col("amount", "number")], [{ source: "$.amount", columnId: "c_amount", transform: fnRef("vX") }], new Map()), {}));
  test("an unpinned transform is looked up by its function id", () => {
    const num: TypeSchema = { type: "number", "x-wb-type": "number" };
    const unpinned: FunctionRef = { functionId: "f1", versionId: null, bindings: [] };
    assert.deepEqual(checkMapping(rec, [col("amount", "number")], [{ source: "$.amount", columnId: "c_amount", transform: unpinned }], new Map([["f1", num]])), {});
  });
  test("a number source is accepted into a text column (the runtime stringifies it)", () => {
    const s: TypeSchema = { type: "object", "x-wb-type": "object", properties: { id: { type: "number", "x-wb-type": "number" } }, required: ["id"] };
    assert.deepEqual(checkMapping(s, [col("external_id", "text")], [{ source: "$.id", columnId: "c_external_id" }]), {});
    const nullable: TypeSchema = { ...s, properties: { id: { type: ["number", "null"], "x-wb-type": "number" } } };
    assert.deepEqual(checkMapping(nullable, [col("external_id", "text")], [{ source: "$.id", columnId: "c_external_id" }]), {});
  });
  test("an optional source into a required column says it may be missing", () => {
    const s: TypeSchema = { type: "object", "x-wb-type": "object", properties: { n: text } };
    const r = checkMapping(s, [col("n", "text", { required: true })], [{ source: "$.n", columnId: "c_n" }]);
    assert.equal(r.c_n!.length > 0, true);
  });
  test("a path the schema does not describe is not checked; no schema checks nothing", () => {
    assert.deepEqual(checkMapping(rec, [col("x", "number")], [{ source: "$.nope", columnId: "c_x" }]), {});
    assert.deepEqual(checkMapping(null, [col("amount", "number")], [{ source: "$.amount", columnId: "c_amount" }]), {});
  });
  test("a nested path is followed through properties", () => {
    const s: TypeSchema = { type: "object", "x-wb-type": "object", properties: { owner: { type: "object", "x-wb-type": "object", properties: { age: text }, required: ["age"] } }, required: ["owner"] };
    assert.equal(checkMapping(s, [col("age", "number")], [{ source: "$.owner.age", columnId: "c_age" }]).c_age!.length > 0, true);
  });
  test("system and status columns are never a target, and an unknown column is reported", () => {
    const r = checkMapping(rec, [col("row_no", "auto_number", { isSystem: true }), col("state", "status")], [
      { source: "$.id", columnId: "c_row_no" },
      { source: "$.id", columnId: "c_state" },
      { source: "$.id", columnId: "gone" },
    ]);
    assert.equal(r.c_row_no!.length, 1);
    assert.equal(r.c_state!.length, 1);
    assert.equal(r.gone!.length, 1);
  });
  test("an unsupported source path is reported on its column", () =>
    assert.equal(checkMapping(rec, [col("amount")], [{ source: "$.a[0]", columnId: "c_amount" }]).c_amount!.length, 1));
  test("a column mapped twice is reported on that column", () => {
    const r = checkMapping(rec, [col("amount")], [
      { source: "$.amount", columnId: "c_amount" },
      { source: "$.id", columnId: "c_amount" },
    ]);
    assert.ok(r.c_amount!.some((i) => /more than once/i.test(i.message)));
  });
  test("a row with no column yet is skipped", () => assert.deepEqual(checkMapping(rec, [col("amount")], [{ source: "$.amount", columnId: "" }]), {}));
});

describe("[builder-ui] sync mapping: server issues per row", () => {
  test("issuesByRow matches mapping[i] by path, with a suffix, not any segment", () => {
    const issues: TypeIssue[] = [
      { path: "mapping[0]", expected: "number", message: "a" },
      { path: "mapping[1].x", expected: "number", message: "b" },
      { path: "mapping[1]", expected: "number", message: "c" },
      { path: "other.mapping[0]", expected: "number", message: "not a row issue" },
      { path: "mapping[10]", expected: "number", message: "ten" },
      { path: "mapping[x]", expected: "number", message: "not an index" },
    ];
    const r = issuesByRow(issues);
    assert.deepEqual(r.rows[0]!.map((i) => i.message), ["a"]);
    assert.deepEqual(r.rows[1]!.map((i) => i.message), ["b", "c"]);
    assert.deepEqual(r.rows[10]!.map((i) => i.message), ["ten"]);
    assert.deepEqual(r.other.map((i) => i.message), ["not a row issue", "not an index"]);
  });
});

describe("[builder-ui] sync mapping: columns, suggestions and inferred types", () => {
  test("writableColumns drops system, status, hidden-by-deletion columns", () => {
    const cs = [col("a"), col("b", "status"), col("c", "auto_number", { isSystem: true }), col("d", "text", { deletedAt: "x" })];
    assert.deepEqual(writableColumns(cs).map((c) => c.key), ["a"]);
  });
  test("writableColumns drops a code_sequence column (the database assigns it)", () => {
    assert.deepEqual(writableColumns([col("a"), col("code", "code_sequence")]).map((c) => c.key), ["a"]);
  });
  test("columnOptions marks columns used by other rows as taken", () => {
    const cs = [col("a"), col("b")];
    const o = columnOptions(cs, ["c_a", "c_b"], "c_a");
    assert.deepEqual(o.map((x) => [x.value, x.disabled]), [["c_a", false], ["c_b", true]]);
  });
  test("columnOptions keeps a saved column that is no longer writable, so the row still shows it", () => {
    const o = columnOptions([col("a", "status")], ["c_a"], "c_a");
    assert.deepEqual(o.map((x) => x.value), ["c_a"]);
  });
  test("sourceSuggestions lists top-level fields and nested object fields", () => {
    const s: TypeSchema = { type: "object", "x-wb-type": "object", properties: { id: text, "Vendor Name": text, owner: { type: "object", "x-wb-type": "object", properties: { age: text } } } };
    assert.deepEqual(sourceSuggestions(s), ["$.id", '$["Vendor Name"]', "$.owner", "$.owner.age"]);
    assert.deepEqual(sourceSuggestions(null), []);
  });
  test("withFieldType changes one field's type, keeping nullability, and the result stays a TypeSchema", () => {
    const s: TypeSchema = { type: "object", "x-wb-type": "object", properties: { n: { type: ["string", "null"], "x-wb-type": "text" } } };
    const r = withFieldType(s, "n", "number");
    assert.deepEqual(r.properties!.n, { type: ["number", "null"], "x-wb-type": "number" });
    assert.ok(TypeSchemaSchema.safeParse(r).success);
    assert.deepEqual(s.properties!.n, { type: ["string", "null"], "x-wb-type": "text" });
    assert.deepEqual(withFieldType(s, "missing", "number"), s);
  });
  test("a column fixture is a real ColumnDTO", () => assert.ok(ColumnDTOSchema.safeParse(col("a")).success));
});

describe("[builder-ui] sync mapping: inferred schemas", () => {
  // E's inferSchema emits no `required`: absence is expressed by nullability.
  const inferred: TypeSchema = {
    type: "object",
    "x-wb-type": "object",
    properties: {
      name: text,
      when: { type: "string", "x-wb-type": "datetime", format: "date-time" },
      kind: { type: "string", "x-wb-type": "select" },
      owner: { type: "object", "x-wb-type": "object", properties: { id: text } },
    },
  };
  test("(b) without `required`, an optional-looking source into a required column is flagged; assumePresent fixes that", () => {
    const req = col("name", "text", { required: true });
    const map = [{ source: "$.name", columnId: "c_name" }];
    assert.equal(checkMapping(inferred, [req], map).c_name!.length > 0, true);
    assert.deepEqual(checkMapping(assumePresent(inferred), [req], map), {});
    assert.deepEqual(checkMapping(assumePresent(inferred), [col("id", "text", { required: true })], [{ source: "$.owner.id", columnId: "c_id" }]), {});
    assert.equal(inferred.required, undefined, "the input is not changed");
  });
  test("assumePresent keeps nullable fields nullable, so a nullable source into a required column is still flagged", () => {
    const s: TypeSchema = { type: "object", "x-wb-type": "object", properties: { n: { type: ["string", "null"], "x-wb-type": "text" } } };
    assert.equal(checkMapping(assumePresent(s), [col("n", "text", { required: true })], [{ source: "$.n", columnId: "c_n" }]).c_n!.length > 0, true);
  });
  test("(a) a datetime source into a text column is an issue the builder can resolve by re-typing the field as text", () => {
    assert.equal(checkMapping(inferred, [col("when", "text")], [{ source: "$.when", columnId: "c_when" }]).c_when!.length > 0, true);
    const retyped = withFieldType(inferred, "when", "text");
    assert.deepEqual(checkMapping(assumePresent(retyped), [col("when", "text")], [{ source: "$.when", columnId: "c_when" }]), {});
  });
  test("(c) select is a choice, keeps its options, and a select source fits a text column", () => {
    assert.ok(FIELD_TYPE_CHOICES.some((c) => c.type === "select"));
    const withOpts: TypeSchema = { ...inferred, properties: { kind: { type: "string", "x-wb-type": "select", "x-wb-options": ["a", "b"] } } };
    const r = withFieldType(withOpts, "kind", "select");
    assert.deepEqual(r.properties!.kind!["x-wb-options"], ["a", "b"]);
    assert.ok(TypeSchemaSchema.safeParse(withFieldType(inferred, "name", "select")).success);
    assert.deepEqual(checkMapping(inferred, [col("kind", "text")], [{ source: "$.kind", columnId: "c_kind" }]), {});
  });
  test("filterPaths leaves out fields whose name has a dot (a `var` path cannot address them)", () => {
    const s: TypeSchema = { type: "object", "x-wb-type": "object", properties: { a: text, "b.c": text, o: { type: "object", "x-wb-type": "object", properties: { x: text, "y.z": text } } } };
    assert.deepEqual(filterPaths(s).map((p) => p.path), ["a", "o", "o.x"]);
  });
});

describe("[builder-ui] sync mapping: match a link column by reference", () => {
  const linked = [
    col("reference", "text", { unique: true, indexStatus: "ready" }),
    col("note", "text"),
    col("uid", "sensitive", { unique: true, indexStatus: "ready" }),
    col("code", "text", { unique: true, indexStatus: "building" }),
    col("old", "text", { unique: true, indexStatus: "ready", deletedAt: "2026-01-01T00:00:00Z" }),
    col("secret_ref", "text", { unique: true, indexStatus: "ready" }),
    col("done", "checkbox", { unique: true, indexStatus: "ready" }),
  ];

  test("Row ID comes first; then the unique, visible, matchable columns, a not-ready index listed but disabled", () => {
    const levels = { reference: "read", note: "read", code: "edit", secret_ref: "hidden" } as const;
    assert.deepEqual(matchChoices(linked, levels), [
      { columnId: null, label: "Row ID", disabled: null },
      { columnId: "c_reference", label: "reference", disabled: null },
      { columnId: "c_code", label: "code", disabled: "Index not ready" },
    ]);
  });

  test("a choice carries the column's label, not its key", () => {
    const [, c] = matchChoices([col("reference", "text", { unique: true, indexStatus: "ready", label: "Drawdown reference" })], { reference: "read" });
    assert.deepEqual(c, { columnId: "c_reference", label: "Drawdown reference", disabled: null });
  });
  test("a column the reader sees at read or edit is offered", () => {
    assert.deepEqual(matchChoices([col("reference", "text", { unique: true, indexStatus: "ready" })], { reference: "read" }).map((c) => c.columnId), [null, "c_reference"]);
  });

  // #971: the server reads a column the reader has no level for as hidden (fail closed), so the list must too
  test("a column the reader has no level for is not offered, as the server reads it as hidden", () => {
    assert.deepEqual(matchChoices(linked, { reference: "read" }).map((c) => c.columnId), [null, "c_reference"]);
    assert.deepEqual(matchChoices(linked, {}).map((c) => c.columnId), [null]);
  });

  test("the select's extra option: loading, load failed (with Retry), a column that is gone, and nothing when it is fine", () => {
    const choices = matchChoices(linked, { reference: "read" });
    const v = { columnId: "c_reference" };
    assert.deepEqual(matchByExtra({ loaded: false, failed: false, value: v, choices: [] }), { label: "Loading…", retry: false });
    assert.deepEqual(matchByExtra({ loaded: false, failed: true, value: v, choices: [] }), { label: "Could not load the linked table's columns", retry: true });
    assert.deepEqual(matchByExtra({ loaded: true, failed: false, value: { columnId: "c_gone" }, choices }), { label: "A column that is no longer available", retry: false });
    assert.equal(matchByExtra({ loaded: true, failed: false, value: v, choices }), null);
    // a failed load with Match by on Row ID still says so and offers Retry (the select stays disabled until both loads succeed)
    assert.deepEqual(matchByExtra({ loaded: false, failed: true, value: undefined, choices: [] }), { label: "Could not load the linked table's columns", retry: true });
    assert.equal(matchByExtra({ loaded: false, failed: false, value: undefined, choices: [] }), null);
  });

  test("matchText shows the reference and the row it found", () => {
    assert.equal(matchText({ from: "DD-0001", display: "DRW-1" }), "DD-0001 → DRW-1");
    assert.equal(matchText({ from: "DD-0099", display: null }), "DD-0099");
  });
});
