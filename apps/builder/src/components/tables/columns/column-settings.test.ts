import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  AddColumnRequestSchema,
  type ColumnOptions,
  type ColumnRules,
  type ColumnType,
} from "@wb/types";
import {
  ADDABLE_TYPES,
  COLUMN_TYPE_SETTINGS,
  addColumnRequestFrom,
  calcDecision,
  calcRequests,
  calcSpecFrom,
  calcUnavailableReason,
  canBeCalculated,
  hasDefaultValue,
  overrideView,
  checkChoices,
  fieldForServerError,
  isoToLocal,
  localToIso,
  sameCalc,
  type CalcDraft,
  type ColumnDraft,
} from "./column-settings.ts";
import { emptyBinding } from "../../rules/input-mapping.ts";

const draft = (type: ColumnType): ColumnDraft => ({
  key: "field",
  label: "Field",
  type,
  required: false,
  unique: false,
  defaultValue: undefined,
  options: {},
  rules: {},
  linkTableId: null,
  linkOnDelete: null,
});

/** A draft that satisfies every setting its type asks for. */
function validDraft(type: ColumnType): ColumnDraft {
  const d = draft(type);
  const options: ColumnOptions = {};
  const rules: ColumnRules = {};
  if (type === "single_select" || type === "multi_select") options.choices = [{ value: "low", label: "Low" }, { value: "high", label: "High" }];
  if (type === "currency") options.currency = "INR";
  if (type === "text") rules.maxLength = 80;
  if (type === "number") rules.integer = true;
  return { ...d, options, rules, linkTableId: type === "link" ? "t2" : null, linkOnDelete: type === "link" ? "set_null" : null };
}

describe("[builder-ui] column settings per type", () => {
  test("17 addable types; status and system types are not addable", () => {
    assert.equal(ADDABLE_TYPES.length, 17);
    for (const t of ["status", "auto_number", "created_at", "updated_at", "created_by", "updated_by"]) {
      assert.ok(!ADDABLE_TYPES.includes(t as ColumnType));
    }
  });

  test("settings per type", () => {
    assert.deepEqual(COLUMN_TYPE_SETTINGS.text, ["minLength", "maxLength", "pattern"]);
    assert.deepEqual(COLUMN_TYPE_SETTINGS.number, ["min", "max", "integer", "precision"]);
    assert.deepEqual(COLUMN_TYPE_SETTINGS.currency, ["currency", "min", "max"]);
    assert.deepEqual(COLUMN_TYPE_SETTINGS.single_select, ["choices"]);
    assert.deepEqual(COLUMN_TYPE_SETTINGS.multi_select, ["choices"]);
    assert.deepEqual(COLUMN_TYPE_SETTINGS.link, ["link"]);
    assert.deepEqual(COLUMN_TYPE_SETTINGS.checkbox, []);
    assert.deepEqual(COLUMN_TYPE_SETTINGS.sensitive, ["validator"]);
  });

  test("[security] a sensitive column takes a validator option, no default and no calculation", () => {
    const ok = addColumnRequestFrom({ ...draft("sensitive"), options: { validator: "aadhaar" }, defaultValue: "123" });
    assert.ok(ok.ok);
    assert.equal(ok.value.options?.validator, "aadhaar");
    assert.equal(ok.value.defaultValue, undefined);
    assert.equal(canBeCalculated("sensitive"), false);
    assert.equal(hasDefaultValue("sensitive"), false);
    const none = addColumnRequestFrom(draft("sensitive"));
    assert.ok(none.ok && none.value.options?.validator === "none");
    const bad = addColumnRequestFrom({ ...draft("sensitive"), options: { validator: "pan" as never } });
    assert.ok(!bad.ok && bad.errors.validator !== undefined);
  });

  test("rejects an invalid key and a select without choices", () => {
    const r = addColumnRequestFrom({ ...draft("single_select"), key: "Amount" });
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok("key" in r.errors && "choices" in r.errors);
  });

  test("rejects a default value the column type refuses (validateCell)", () => {
    const r = addColumnRequestFrom({ ...draft("number"), defaultValue: "abc" });
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok("defaultValue" in r.errors);
  });

  test("link requires a target table and defaults on-delete to restrict", () => {
    assert.equal(addColumnRequestFrom(draft("link")).ok, false);
    const r = addColumnRequestFrom({ ...draft("link"), linkTableId: "t2" });
    assert.ok(r.ok && r.value.linkOnDelete === "restrict");
  });

  test("valid drafts parse with AddColumnRequestSchema", () => {
    for (const t of ADDABLE_TYPES) {
      const r = addColumnRequestFrom(validDraft(t));
      assert.ok(r.ok && AddColumnRequestSchema.safeParse(r.value).success, t);
    }
  });

  test("a valid default is coerced by validateCell", () => {
    const r = addColumnRequestFrom({ ...draft("number"), defaultValue: "12" });
    assert.ok(r.ok && r.value.defaultValue === 12);
  });

  test("a system column key is refused", () => {
    const r = addColumnRequestFrom({ ...draft("text"), key: "created_at" });
    assert.ok(!r.ok && "key" in r.errors);
  });

  test("unique is refused on a checkbox", () => {
    const r = addColumnRequestFrom({ ...draft("checkbox"), unique: true });
    assert.ok(!r.ok && "unique" in r.errors);
  });

  test("a required link can't be set_null", () => {
    const r = addColumnRequestFrom({ ...draft("link"), linkTableId: "t2", linkOnDelete: "set_null", required: true });
    assert.ok(!r.ok && "linkOnDelete" in r.errors);
  });

  test("datetime defaults are stored as UTC instants", () => {
    const iso = localToIso("2026-03-01T09:30");
    assert.equal(new Date(iso).getTime(), new Date("2026-03-01T09:30").getTime());
    assert.equal(isoToLocal(iso), "2026-03-01T09:30");
    assert.equal(localToIso(""), "");
    const r = addColumnRequestFrom({ ...draft("datetime"), defaultValue: iso });
    assert.ok(r.ok && r.value.defaultValue === iso);
  });
});

describe("[builder-ui] choices check and server error fields", () => {
  test("empty, blank and duplicate choices are refused", () => {
    assert.equal(checkChoices([]).ok, false);
    assert.equal(checkChoices([{ value: "a", label: " " }]).ok, false);
    assert.equal(checkChoices([{ value: "a", label: "A" }, { value: "a", label: "B" }]).ok, false);
    assert.ok(checkChoices([{ value: "a", label: "A" }]).ok);
  });

  test("a retired choice keeps its archived flag through the check (CE-O7 G2)", () => {
    const r = checkChoices([{ value: "a", label: "A" }, { value: "b", label: "B", archived: true }]);
    assert.ok(r.ok && r.value[1]!.archived === true && r.value[0]!.archived === undefined);
  });

  test("server refusals map to dialog fields", () => {
    assert.equal(fieldForServerError("invalid_options", { reason: "no_choices" }), "choices");
    assert.equal(fieldForServerError("invalid_options", { reason: "duplicate" }), "choices");
    assert.equal(fieldForServerError("invalid_options", { reason: "bad_value" }), "choices");
    assert.equal(fieldForServerError("invalid_options", { reason: "link_on_delete_set_null" }), "linkOnDelete");
    assert.equal(fieldForServerError("invalid_options", { reason: "unique_not_allowed" }), "unique");
    assert.equal(fieldForServerError("invalid_options", undefined), undefined);
    assert.equal(fieldForServerError("unknown_table", undefined), "linkTableId");
    assert.equal(fieldForServerError("constraint_violators", undefined), "required");
    assert.equal(fieldForServerError("duplicate_key", undefined), "key");
    assert.equal(fieldForServerError("internal", undefined), undefined);
  });
});

describe("[rules] calculated column settings", () => {
  const columns = [
    { key: "km", label: "Km", type: "number" as const },
    { key: "day", label: "Day", type: "date" as const },
  ];
  const calc = (p: Partial<CalcDraft> = {}): CalcDraft => ({ ...emptyBinding(), asOf: "", ...p });

  test("a rule calc becomes a spec: follow or pin, asOf a date column", () => {
    const r = calcSpecFrom(calc({ rule: "fuel", asOf: "day" }), { ruleInputs: { km: { type: "number", required: true } }, columns });
    assert.deepEqual(r, { ok: true, value: { rule: "fuel", pin: null, inputs: {}, asOf: { column: "day" } } });
    const pinned = calcSpecFrom(calc({ rule: "fuel", pin: 3 }), { ruleInputs: null, columns });
    assert.ok(pinned.ok && pinned.value.pin === 3 && pinned.value.asOf === null);
    assert.deepEqual(calcSpecFrom(calc({ rule: "fuel", asOf: "km" }), { ruleInputs: null, columns }), { ok: false, errors: { calcAsOf: "Pick a date or date-time column" } });
    assert.deepEqual(calcSpecFrom(calc(), { ruleInputs: null, columns }), { ok: false, errors: { calcRule: "Pick a rule" } });
  });

  test("the add request carries calc and refuses required, unique and a default", () => {
    const ctx = { ruleInputs: null, columns };
    const ok = addColumnRequestFrom({ ...draft("number"), calc: calc({ mode: "formula", formula: "km * 2" }) }, ctx);
    assert.ok(ok.ok);
    assert.deepEqual(ok.value.calc, { expression: { "*": [{ var: "km" }, 2] }, pin: null, inputs: { km: { column: "km" } }, asOf: null });
    assert.ok(AddColumnRequestSchema.safeParse(ok.value).success);
    const bad = addColumnRequestFrom({ ...draft("number"), required: true, defaultValue: 4, calc: calc({ rule: "fuel" }) }, ctx);
    assert.ok(!bad.ok && bad.errors.required && bad.errors.defaultValue);
    assert.equal(canBeCalculated("link"), false);
    assert.equal(canBeCalculated("currency"), true);
    assert.equal(fieldForServerError("invalid_calc", { problems: [] }), "calc");
  });

  test("an asOf column the editor can't see is kept; a shown column that is not a date is refused", () => {
    const r = calcSpecFrom(calc({ rule: "fuel", asOf: "hired_on" }), { ruleInputs: null, columns });
    assert.deepEqual(r, { ok: true, value: { rule: "fuel", pin: null, inputs: {}, asOf: { column: "hired_on" } } });
    assert.equal(calcSpecFrom(calc({ rule: "fuel", asOf: "km" }), { ruleInputs: null, columns }).ok, false);
  });

  test("the override goes in its own PATCH before the calc (the server saves the calc, and checks levels, first)", () => {
    const spec = { rule: "fuel", pin: null, inputs: {}, asOf: null };
    assert.deepEqual(calcRequests({ calc: spec, calcHiddenOverride: true }), [{ calcHiddenOverride: true }, { calc: spec }]);
    assert.deepEqual(calcRequests({ calc: null, calcHiddenOverride: true }), [{ calcHiddenOverride: true }, { calc: null }]);
    assert.deepEqual(calcRequests({ calc: spec }), [{ calc: spec }]);
    assert.deepEqual(calcRequests({ calcHiddenOverride: false }), [{ calcHiddenOverride: false }]);
    assert.deepEqual(calcRequests({}), []);
  });

  test("a calc change ends an existing override: shown off and not sent; with none, ticking it grants one first", () => {
    // no calc change: the choice is sent when it differs, and the note says a calc change would end it
    assert.deepEqual(overrideView(false, true, false).send, true);
    assert.equal(overrideView(true, true, false).send, undefined);
    assert.match(overrideView(true, true, false).note, /Changing the calculation ends/);
    assert.match(overrideView(false, false, false).note, /Changing the calculation ends/);
    // stored on and the calc changes: the save ends it, so it shows off, locked, and nothing is sent for it
    const ends = overrideView(true, true, true);
    assert.deepEqual([ends.checked, ends.locked, ends.send], [false, true, undefined]);
    assert.match(ends.note, /ends this override/);
    // stored off and the calc changes: ticking it grants it first (so the change is allowed); the change then ends it
    const first = overrideView(false, true, true);
    assert.deepEqual([first.checked, first.locked, first.send], [true, false, true]);
    assert.match(first.note, /again/);
    assert.equal(overrideView(false, false, true).send, undefined);
  });

  test("[rules] a new calc on a plain column goes with its override in one request, not override first", () => {
    const spec = { rule: "fuel", pin: null, inputs: {}, asOf: null };
    assert.deepEqual(calcRequests({ calc: spec, calcHiddenOverride: true }, false), [{ calc: spec, calcHiddenOverride: true }]);
    const v = overrideView(false, true, true, false);
    assert.deepEqual([v.checked, v.locked, v.send], [true, false, true]);
    assert.match(v.note, /together with the new calculation/);
  });

  test("[rules] an existing calc that changes with the override ticked sends the override first", () => {
    const spec = { rule: "fuel", pin: null, inputs: {}, asOf: null };
    assert.deepEqual(calcRequests({ calc: spec, calcHiddenOverride: true }, true), [{ calcHiddenOverride: true }, { calc: spec }]);
    const v = overrideView(false, true, true, true);
    assert.equal(v.send, true);
    assert.match(v.note, /before the calculation changes/);
  });

  test("[rules] an existing calc with the override already on sends nothing for the override", () => {
    const spec = { rule: "fuel", pin: null, inputs: {}, asOf: null };
    assert.equal(overrideView(true, true, true, true).send, undefined);
    assert.equal(overrideView(true, true, false, true).send, undefined);
    assert.deepEqual(calcRequests({ calc: spec }, true), [{ calc: spec }]);
  });

  test("the Calculated section is unavailable on a required, unique or defaulted column", () => {
    const col = { required: false, unique: false, defaultValue: null, calc: null };
    assert.equal(calcUnavailableReason(col), null);
    assert.match(calcUnavailableReason({ ...col, required: true }) ?? "", /required/);
    assert.match(calcUnavailableReason({ ...col, unique: true }) ?? "", /unique/);
    assert.match(calcUnavailableReason({ ...col, defaultValue: 0 }) ?? "", /default/);
  });

  test("sameCalc ignores key order", () => {
    assert.ok(sameCalc({ rule: "a", pin: null, inputs: {}, asOf: null }, { asOf: null, inputs: {}, pin: null, rule: "a" }));
    assert.ok(!sameCalc({ rule: "a", pin: null, inputs: {}, asOf: null }, null));
  });

  describe("[rules] calcDecision: an untouched calc is the stored one", () => {
    const stored = { rule: "fare", pin: null, inputs: { km: { column: "km" }, gone: { column: "old" } }, asOf: null };
    const draftOf = (): CalcDraft => ({ ...emptyBinding(), mode: "rule", rule: "fare", pin: null, mapping: { km: { column: "km" }, gone: { column: "old" } }, asOf: "" }) as CalcDraft;
    // the rule's version no longer declares "gone", and "km" is now a text column that would mismatch
    const ctx = { ruleInputs: { km: { type: { kind: "number" }, required: true } }, columns: [{ key: "km", label: "Km", type: "text" }] } as unknown as Parameters<typeof calcDecision>[0]["ctx"];

    test("untouched: no change, nothing sent, never blocked by a stale mapping", () => {
      const d = calcDecision({ calc: draftOf(), touched: false, stored, failed: false, ctx });
      assert.deepEqual(d, { ok: true, changes: false, send: undefined });
    });
    test("untouched on a failed column re-sends the stored spec", () => {
      const d = calcDecision({ calc: draftOf(), touched: false, stored, failed: true, ctx });
      assert.deepEqual(d, { ok: true, changes: false, send: stored });
    });
    test("untouched with no calc: nothing", () => {
      assert.deepEqual(calcDecision({ calc: null, touched: false, stored: null, failed: false, ctx }), { ok: true, changes: false, send: undefined });
    });
    test("removed calc sends null", () => {
      assert.deepEqual(calcDecision({ calc: null, touched: true, stored, failed: false, ctx }), { ok: true, changes: true, send: null });
    });
    test("touched and unbuildable is an error and a change", () => {
      const d = calcDecision({ calc: { ...draftOf(), rule: "" }, touched: true, stored, failed: false, ctx });
      assert.equal(d.ok, false);
      assert.equal(d.changes, true);
    });
  });
});
