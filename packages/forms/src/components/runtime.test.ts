import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/core/platform/client";
import { formScope, verificationInputs } from "../logic/evaluate.ts";
import type { FormAction, FormField, FormRoot } from "../logic/types.ts";
import {
  OPTIONS_CACHE_MS,
  VERIFICATION_CHANGED,
  applyServerErrors,
  mappedValues,
  referencedFormKeys,
  renderCallInputs,
  sourcedInputs,
  sourcedOptions,
  sourcedOptionsKey,
  verificationCheck,
} from "./runtime.ts";
import { WS, def } from "./test-fixtures.ts";

const fields: FormField[] = [
  { key: "pincode", type: "text" },
  { key: "city", type: "text" },
  { key: "state", type: "text", read_only: true, default: "KA" },
  { key: "bonus", type: "number", read_only_if: { "!": [{ in: ["admin", { var: "actor.roles" }] }] } },
  { key: "trips", type: "number" },
  { key: "weekly", type: "computed", rules: { expression: { "*": [{ var: "form.trips" }, 6] } } },
  { key: "dl_ok", type: "verification", rules: { operation: "mock.dl_verify", inputs: { n: "{{form.pincode}}", w: "{{ form.weekly }}" } } },
];
const d = def(fields);
const root: FormRoot = { run: null, actor: { id: "u1", role: "member", roles: ["member"], attributes: {} } };

const action = (map: Record<string, string>): FormAction => ({
  id: "fill",
  operation: "mock.pincode",
  trigger: { on_change: ["pincode"] },
  inputs: {},
  map,
  on_error: "message",
});

describe("[forms] form runtime helpers", () => {
  test("referencedFormKeys finds {{form.x}} tokens anywhere in a template", () => {
    assert.deepEqual(referencedFormKeys({ a: "{{form.pincode}}", b: ["x {{ form.city.name }} y", 3], c: "{{run.context.x}}" }).sort(), ["city", "pincode"]);
    assert.deepEqual(referencedFormKeys({ a: "{{item.qty}}" }, "item"), ["qty"]);
  });

  test("renderCallInputs keeps exact-token types and uses the overlaid scope", () => {
    const { scope } = formScope(d, { pincode: "560001", trips: 3 }, root);
    assert.deepEqual(renderCallInputs(fields[6].rules!.inputs, scope), { n: "560001", w: 18 });
  });

  test("mappedValues skips unknown, read-only, computed and verification targets", () => {
    const output = { city: "Bengaluru", state: "Karnataka", bonus: 5, weekly: 1, dl: true };
    const map = { city: "$.city", state: "$.state", bonus: "$.bonus", weekly: "$.weekly", dl_ok: "$.dl", nope: "$.city", pincode: "$.missing" };
    assert.deepEqual(mappedValues(d, output, action(map), { values: { pincode: "560001" }, root }), { city: "Bengaluru" });
  });

  test("sourcedOptions reads items/value/label paths and drops non-scalar values", () => {
    const output = { items: [{ id: "v1", name: "Fleet A" }, { id: 2, name: "Fleet B" }, { id: { x: 1 }, name: "bad" }, { id: "v1", name: "dup" }] };
    assert.deepEqual(sourcedOptions({ operation: "m.v", items_path: "$.items", value_path: "$.id", label_path: "$.name" }, output), [
      { value: "v1", label: "Fleet A" },
      { value: 2, label: "Fleet B" },
    ]);
    assert.deepEqual(sourcedOptions({ operation: "m.v" }, ["a", "b"]), [
      { value: "a", label: "a" },
      { value: "b", label: "b" },
    ]);
    assert.deepEqual(sourcedOptions({ operation: "m.v", items_path: "$.nope" }, output), []);
  });
});

describe("[forms] renderer runtime (node)", () => {
  test("applyServerErrors reads invalid_form details.errors", () => {
    const set: Record<string, string> = {};
    const form = { setError: (k: string, e: { message: string }) => (set[k] = e.message) } as never;
    const applied = applyServerErrors(form, new PlatformHttpError(422, "invalid_form", "x", { errors: { "lines.0.qty": "Required" } }));
    assert.deepEqual(set, { "lines.0.qty": "Required" });
    assert.deepEqual(applied, { "lines.0.qty": "Required" });
  });

  test("applyServerErrors ignores other errors", () => {
    const set: Record<string, string> = {};
    const form = { setError: (k: string, e: { message: string }) => (set[k] = e.message) } as never;
    assert.equal(applyServerErrors(form, new PlatformHttpError(409, "conflict", "x", { errors: { a: "b" } })), null);
    assert.equal(applyServerErrors(form, new Error("boom")), null);
    assert.equal(applyServerErrors(form, new PlatformHttpError(422, "invalid_form", "x")), null);
    assert.deepEqual(set, {});
  });

  test("sourced options cache key and ttl", () => {
    assert.equal(OPTIONS_CACHE_MS, 300_000);
    assert.deepEqual(sourcedOptionsKey(WS, "mock.vendors", { q: "a" }), ["options", WS, "mock.vendors", { q: "a" }]);
  });

  test("action mapping skips read-only, computed and verification targets", () => {
    const defWithTargets = def([
      { key: "city", type: "text" },
      { key: "total", type: "computed", rules: { expression: 1 } },
      { key: "ok", type: "verification", rules: { operation: "mock.dl_verify" } },
      { key: "locked", type: "text", read_only: true },
    ]);
    const ACTION = action({ city: "$.city", total: "$.total", ok: "$.ok", locked: "$.locked" });
    assert.deepEqual(mappedValues(defWithTargets, { city: "Pune", total: 5, ok: 1, locked: "x" }, ACTION), { city: "Pune" });
  });

  test("verificationInputs renders rules.inputs over the overlaid scope", () => {
    const { scope } = formScope(d, { pincode: "560001", trips: 2 }, root);
    assert.deepEqual(verificationInputs(fields[6], scope), { n: "560001", w: 12 });
    assert.deepEqual(verificationInputs({ key: "v", type: "verification" }, scope), {});
  });

  test("verification clears when its rendered inputs change", () => {
    const f = fields[6];
    const verified = { call_id: "c1", ok: true, at: "2026-09-28T00:00:00Z" };
    const s1 = formScope(d, { pincode: "560001", trips: 2 }, root).scope;
    // First sight of a verified value: remember its inputs.
    const first = verificationCheck(f, verified, s1, undefined);
    assert.equal(first.clear, false);
    assert.equal(typeof first.snapshot, "string");
    // Same inputs (an unrelated field changed): keep.
    const s2 = formScope(d, { pincode: "560001", trips: 2, city: "X" }, root).scope;
    assert.deepEqual(verificationCheck(f, verified, s2, first.snapshot), { snapshot: first.snapshot, clear: false });
    // A computed input changed (trips → weekly): clear.
    const s3 = formScope(d, { pincode: "560001", trips: 3 }, root).scope;
    assert.deepEqual(verificationCheck(f, verified, s3, first.snapshot), { snapshot: undefined, clear: true });
    // Not verified: nothing remembered, nothing to clear.
    assert.deepEqual(verificationCheck(f, null, s3, first.snapshot), { snapshot: undefined, clear: false });
    assert.equal(VERIFICATION_CHANGED, "Details changed after verification. Verify again");
  });
});

describe("[forms] sourced options inputs", () => {
  test("an empty search leaves the search input out; typed text is trimmed in", () => {
    const templates = { city: "{{form.city_name}}" };
    const scope = { form: { city_name: "Pune" } };
    assert.deepEqual(sourcedInputs(templates, scope, "search", "  "), { city: "Pune" });
    assert.deepEqual(sourcedInputs(templates, scope, "search", " dec "), { city: "Pune", search: "dec" });
    assert.deepEqual(sourcedInputs(templates, scope, undefined, "dec"), { city: "Pune" });
  });
});
