import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { StartRunRequestSchema, type TypeSchema } from "@wb/types";
import { buildInput, inputFields, initialValues } from "./input-form.ts";

const obj = (properties: Record<string, TypeSchema>, required: string[] = []): TypeSchema => ({ type: "object", "x-wb-type": "object", properties, required });
const prop = (t: TypeSchema["x-wb-type"], type: TypeSchema["type"], extra: Partial<TypeSchema> = {}): TypeSchema => ({ type, "x-wb-type": t, ...extra });

describe("[builder-ui] start-run input form", () => {
  test("no schema, or a schema without properties, means no input", () => {
    assert.deepEqual(inputFields(null), []);
    assert.deepEqual(inputFields(obj({})), []);
  });

  test("fields follow the schema's order, with labels, required flags and the right control", () => {
    const fields = inputFields(
      obj(
        {
          vendor: prop("text", "string", { title: "Vendor" }),
          notes: prop("long_text", "string"),
          qty: prop("number", "number"),
          price: prop("currency", "number"),
          urgent: prop("boolean", "boolean"),
          due: prop("date", "string"),
          at: prop("datetime", "string"),
          email: prop("email", "string"),
          size: prop("select", "string", { "x-wb-options": ["S", "M"] }),
          tags: prop("multi_select", "array", { "x-wb-options": ["a", "b"] }),
          owner: prop("member", "string"),
        },
        ["vendor", "qty"],
      ),
    );
    assert.deepEqual(
      fields.map((f) => [f.key, f.label, f.kind, f.required]),
      [
        ["vendor", "Vendor", "text", true],
        ["notes", "notes", "long_text", false],
        ["qty", "qty", "number", true],
        ["price", "price", "number", false],
        ["urgent", "urgent", "boolean", false],
        ["due", "due", "date", false],
        ["at", "at", "datetime", false],
        ["email", "email", "text", false],
        ["size", "size", "select", false],
        ["tags", "tags", "multi_select", false],
        ["owner", "owner", "json", false],
      ],
    );
    assert.deepEqual(fields.find((f) => f.key === "size")!.options, ["S", "M"]);
    assert.equal(fields.find((f) => f.key === "email")!.inputType, "email");
  });

  test("enum values stand in for x-wb-options", () => {
    const [f] = inputFields(obj({ size: prop("select", "string", { enum: ["S", "M"] }) }));
    assert.deepEqual(f.options, ["S", "M"]);
  });

  test("text and numbers become typed input; empty optional fields are left out", () => {
    const fields = inputFields(obj({ vendor: prop("text", "string"), qty: prop("number", "number"), note: prop("text", "string") }, ["vendor"]));
    const r = buildInput(fields, { vendor: " Acme ", qty: "12.5", note: "" });
    assert.deepEqual(r, { ok: true, input: { vendor: "Acme", qty: 12.5 } });
  });

  test("a required field left empty, and a number that is not one, are reported per field", () => {
    const fields = inputFields(obj({ vendor: prop("text", "string"), qty: prop("number", "number") }, ["vendor"]));
    const r = buildInput(fields, { vendor: "  ", qty: "abc" });
    assert.deepEqual(r, { ok: false, errors: { vendor: "Required", qty: "Enter a number" } });
    assert.equal(buildInput(fields, { vendor: "x", qty: "Infinity" }).ok, false);
  });

  test("booleans are always sent; multi-select sends the list", () => {
    const fields = inputFields(obj({ urgent: prop("boolean", "boolean"), tags: prop("multi_select", "array", { "x-wb-options": ["a", "b"] }) }));
    assert.deepEqual(buildInput(fields, { urgent: false, tags: ["b"] }), { ok: true, input: { urgent: false, tags: ["b"] } });
    assert.deepEqual(buildInput(fields, {}), { ok: true, input: { urgent: false } });
  });

  test("JSON fields must parse; the parsed value is sent", () => {
    const fields = inputFields(obj({ owner: prop("object", "object") }));
    assert.deepEqual(buildInput(fields, { owner: '{"a":1}' }), { ok: true, input: { owner: { a: 1 } } });
    assert.deepEqual(buildInput(fields, { owner: "{oops" }), { ok: false, errors: { owner: "Enter valid JSON" } });
  });

  test("a date-time typed in local time is sent as UTC ISO", () => {
    const fields = inputFields(obj({ at: prop("datetime", "string") }));
    const r = buildInput(fields, { at: "2026-03-01T10:30" });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.input.at, new Date("2026-03-01T10:30").toISOString());
    assert.deepEqual(buildInput(fields, { at: "garbage" }), { ok: false, errors: { at: "Enter a valid date and time" } });
  });

  test("initial values: empty text, unchecked booleans, empty lists", () => {
    const fields = inputFields(obj({ a: prop("text", "string"), b: prop("boolean", "boolean"), c: prop("multi_select", "array", { "x-wb-options": ["x"] }) }));
    assert.deepEqual(initialValues(fields), { a: "", b: false, c: [] });
  });

  test("the built input makes a valid StartRunRequest", () => {
    const fields = inputFields(obj({ vendor: prop("text", "string"), qty: prop("number", "number"), urgent: prop("boolean", "boolean") }, ["vendor"]));
    const r = buildInput(fields, { vendor: "Acme", qty: "2", urgent: true });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(StartRunRequestSchema.safeParse({ input: r.input }).success, true);
    assert.equal(StartRunRequestSchema.safeParse({ input: {} }).success, true);
  });
});
