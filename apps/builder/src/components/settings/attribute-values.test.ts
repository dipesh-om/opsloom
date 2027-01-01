import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AttributeDefinitionDTO } from "@wb/types";
import { attributeErrorsFrom, attributeProblem, attributesPatch, buildAttributes, changedAttributeKeys, rebaseAttributes, formatAttribute, sameAttributes, unknownAttributes } from "./attribute-values.ts";

const def = (key: string, type: AttributeDefinitionDTO["type"], options: AttributeDefinitionDTO["options"] = null): AttributeDefinitionDTO => ({ key, label: key.toUpperCase(), type, options, source: null, position: 0 });
const HUB = def("hub", "select", [{ value: "blr", label: "Bengaluru" }, { value: "del", label: "Delhi" }]);
const DEFS = [def("note", "text"), def("level", "number"), def("vip", "boolean"), def("since", "date"), HUB, def("skills", "multi_select", [{ value: "a", label: "A" }, { value: "b", label: "B" }])];

describe("[builder-ui] attribute values", () => {
  test("problems by type", () => {
    assert.equal(attributeProblem(def("level", "number"), 3), null);
    assert.match(attributeProblem(def("level", "number"), Number.NaN) ?? "", /number/i);
    assert.equal(attributeProblem(def("since", "date"), "2026-09-30"), null);
    assert.match(attributeProblem(def("since", "date"), "30/09/2026") ?? "", /date/i);
    assert.equal(attributeProblem(HUB, "blr"), null);
    assert.match(attributeProblem(HUB, "mum") ?? "", /option/i);
    assert.match(attributeProblem(DEFS[5]!, ["a", "zzz"]) ?? "", /option/i);
    assert.match(attributeProblem(def("vip", "boolean"), "yes") ?? "", /yes or no/i);
    assert.equal(attributeProblem(def("note", "text"), "x"), null);
  });

  test("build drops empty and whitespace-only values and never sends keys without a definition", () => {
    const out = buildAttributes(DEFS, { note: "  hi ", level: 0, vip: false, since: "", hub: undefined, skills: [], legacy: "x" });
    assert.deepEqual(out, { note: "hi", level: 0, vip: false });
    assert.deepEqual(buildAttributes(DEFS, { note: "   " }), {});
  });

  test("attributesPatch is undefined until an attribute changes, then merges over the fresh saved values", () => {
    const base = { hub: "blr", note: "a" };
    assert.equal(attributesPatch(DEFS, base, base, { ...base }), undefined);
    assert.equal(attributesPatch(DEFS, base, {}, {}), undefined); // an empty, untouched draft never wipes anything
    assert.equal(attributesPatch(DEFS, base, base, { hub: "blr", note: " a " }), undefined);
    // another admin set level meanwhile: the user's hub change keeps it
    assert.deepEqual(attributesPatch(DEFS, { hub: "blr", note: "a", level: 3 }, base, { hub: "del", note: "a" }), { hub: "del", note: "a", level: 3 });
    // clearing a value unsets it
    assert.deepEqual(attributesPatch(DEFS, base, base, { hub: "blr", note: "  " }), { hub: "blr" });
    assert.deepEqual(changedAttributeKeys(DEFS, base, { hub: "del", note: "a" }), ["hub"]);
  });

  test("rebaseAttributes re-seeds untouched keys only", () => {
    const out = rebaseAttributes({ hub: "blr", note: "a" }, { hub: "del", note: "a" }, { hub: "blr", note: "b", level: 2 });
    assert.deepEqual(out, { hub: "del", note: "b", level: 2 });
    assert.deepEqual(rebaseAttributes({ hub: "blr" }, { hub: "blr" }, {}), {});
  });

  test("unknown attributes are the stored keys with no definition", () => {
    assert.deepEqual(unknownAttributes(DEFS, { hub: "blr", legacy: 1 }), { legacy: 1 });
    assert.deepEqual(unknownAttributes(DEFS, {}), {});
  });

  test("format uses option labels and yes/no", () => {
    assert.equal(formatAttribute(HUB, "blr"), "Bengaluru");
    assert.equal(formatAttribute(HUB, "gone"), "gone");
    assert.equal(formatAttribute(def("vip", "boolean"), true), "Yes");
    assert.equal(formatAttribute(DEFS[5]!, ["a", "b"]), "A, B");
    assert.equal(formatAttribute(def("level", "number"), 4), "4");
  });

  test("sameAttributes ignores key order", () => {
    assert.equal(sameAttributes({ a: 1, b: [1] }, { b: [1], a: 1 }), true);
    assert.equal(sameAttributes({ a: 1 }, { a: 2 }), false);
    assert.equal(sameAttributes({}, { a: 1 }), false);
  });

  test("bad_attributes details map to attribute keys", () => {
    assert.deepEqual(attributeErrorsFrom({ errors: { hub: "not an option" } }), { hub: "not an option" });
    assert.deepEqual(attributeErrorsFrom({ attributes: ["hub", "level"] }), { hub: "Not accepted", level: "Not accepted" });
    assert.deepEqual(attributeErrorsFrom({ keys: ["hub"] }), { hub: "Not accepted" });
    assert.deepEqual(attributeErrorsFrom({ issues: [{ path: "hub", message: "bad" }] }), { hub: "bad" });
    assert.deepEqual(attributeErrorsFrom(undefined), {});
    assert.deepEqual(attributeErrorsFrom({ errors: { hub: 4 } }), {});
  });
});
