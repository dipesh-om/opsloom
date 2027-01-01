import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TypeSchema } from "@wb/types";
import { canEditVisually, fieldsFromSchema, schemaFromFields, validateFields, type SchemaField } from "./schema-fields.ts";

describe("[builder-ui] function schema editor", () => {
  test("fields to TypeSchema", () =>
    assert.deepEqual(
      schemaFromFields([
        { key: "amount", type: "number", required: true, nullable: false },
        { key: "note", type: "text", required: false, nullable: true },
      ]),
      {
        type: "object",
        "x-wb-type": "object",
        additionalProperties: false,
        required: ["amount"],
        properties: { amount: { type: "number", "x-wb-type": "number" }, note: { type: ["string", "null"], "x-wb-type": "text" } },
      },
    ));

  test("round-trips selects and lists", () => {
    const f = [
      { key: "tags", type: "list", required: false, nullable: false, items: { key: "item", type: "select", required: true, nullable: false, options: ["a", "b"] } },
    ] as SchemaField[];
    assert.deepEqual(fieldsFromSchema(schemaFromFields(f)), f);
  });

  test("round-trips nested objects, multi selects and nullable lists", () => {
    const f: SchemaField[] = [
      { key: "who", type: "object", required: true, nullable: true, fields: [{ key: "name", type: "text", required: true, nullable: false }] },
      { key: "picks", type: "multi_select", required: false, nullable: false, options: ["x"] },
      { key: "nums", type: "list", required: true, nullable: true, items: { key: "item", type: "number", required: true, nullable: true } },
    ];
    assert.deepEqual(fieldsFromSchema(schemaFromFields(f)), f);
  });

  test("an empty object schema has no fields and is editable visually", () => {
    const empty = schemaFromFields([]);
    assert.deepEqual(fieldsFromSchema(empty), []);
    assert.equal(canEditVisually(empty), true);
  });

  test("the server's blank schema (no additionalProperties, no required) is editable visually", () => {
    assert.equal(canEditVisually({ type: "object", "x-wb-type": "object", properties: {} }), true);
  });

  test("a schema the field editor cannot express is left to the JSON editor", () => {
    const linked: TypeSchema = {
      type: "object", "x-wb-type": "object", additionalProperties: false, required: [],
      properties: { vendor: { type: "string", "x-wb-type": "link", "x-wb-table": "vendors" } },
    };
    assert.equal(canEditVisually(linked), false);
    assert.equal(canEditVisually({ type: "number", "x-wb-type": "number" }), false);
    assert.equal(canEditVisually({ ...schemaFromFields([]), minimum: 1 } as TypeSchema), false);
  });

  test("a schema without a required list is still editable visually", () => {
    const s: TypeSchema = { type: "object", "x-wb-type": "object", additionalProperties: false, properties: { a: { type: "number", "x-wb-type": "number" } } };
    assert.equal(canEditVisually(s), true);
    assert.deepEqual(fieldsFromSchema(s), [{ key: "a", type: "number", required: false, nullable: false }]);
  });

  test("validateFields flags empty, duplicate and option-less selects by path", () => {
    const errors = validateFields([
      { key: "", type: "text", required: false, nullable: false },
      { key: "a", type: "text", required: false, nullable: false },
      { key: "a", type: "select", required: false, nullable: false },
      { key: "l", type: "list", required: false, nullable: false, items: { key: "item", type: "select", required: true, nullable: false, options: [] } },
    ]);
    assert.deepEqual(Object.keys(errors).sort(), ["0", "2", "3.items"].sort());
  });

  test("field keys must be identifier-like and never __proto__", () => {
    const f = (key: string): SchemaField => ({ key, type: "text", required: true, nullable: false });
    assert.deepEqual(validateFields([f("ok_1"), f("_x")]), {});
    for (const bad of ["__proto__", "a-b", "1a", "a b", "a.b"]) assert.ok("0" in validateFields([f(bad)]), bad);
  });

  test("schemas with keys the editor would refuse fall back to the JSON editor (nested too)", () => {
    const flat = (key: string): TypeSchema => ({
      type: "object", "x-wb-type": "object", additionalProperties: false, required: [key],
      properties: { [key]: { type: "string", "x-wb-type": "text" } },
    });
    for (const key of ["first-name", "a.b", "1a", "a b"]) assert.equal(canEditVisually(flat(key)), false, key);
    assert.equal(canEditVisually(flat("first_name")), true);
    const nested: TypeSchema = {
      type: "object", "x-wb-type": "object", additionalProperties: false, required: ["who"],
      properties: { who: flat("first-name") },
    };
    assert.equal(canEditVisually(nested), false);
    const listed: TypeSchema = {
      type: "object", "x-wb-type": "object", additionalProperties: false, required: ["l"],
      properties: { l: { type: "array", "x-wb-type": "list", items: flat("a.b") } },
    };
    assert.equal(canEditVisually(listed), false);
    const proto = JSON.parse('{"type":"object","x-wb-type":"object","additionalProperties":false,"required":["__proto__"],"properties":{"__proto__":{"type":"string","x-wb-type":"text"}}}') as TypeSchema;
    assert.equal(canEditVisually(proto), false);
  });

  test("a __proto__ key never yields a schema whose required and properties disagree", () => {
    const s = schemaFromFields([{ key: "__proto__", type: "text", required: true, nullable: false }]);
    assert.deepEqual(s.required, ["__proto__"]);
    assert.ok(Object.prototype.hasOwnProperty.call(s.properties, "__proto__"));
  });
});
