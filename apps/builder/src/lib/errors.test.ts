import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ERROR_CODES, PlatformHttpError, type ErrorCode } from "@wb/types";
import { describeError, ERROR_TITLES } from "./errors.ts";

const httpError = (status: number, code: ErrorCode, details?: unknown) => new PlatformHttpError(status, code, "server message", details);

describe("[builder-ui] error descriptions", () => {
  test("invalid_values exposes per-column errors", () => {
    const d = describeError(httpError(422, "invalid_values", { errors: { amount: "Must be at least 0" } }));
    assert.equal(d.title, "Some values are invalid");
    assert.deepEqual(d.fieldErrors, { amount: "Must be at least 0" });
  });

  test("invalid_config exposes the connector config issues", () =>
    assert.deepEqual(describeError(httpError(422, "invalid_config", { connectorKey: "rest", issues: [{ path: "baseUrl", expected: "url", message: "Invalid URL" }] })).issues, [
      { path: "baseUrl", expected: "url", message: "Invalid URL" },
    ]));

  test("type_mismatch exposes issues", () =>
    assert.equal(
      describeError(httpError(422, "type_mismatch", { boundary: "mapping", issues: [{ path: "$.amount", expected: "number", message: "x" }] }))
        .issues?.[0].path,
      "$.amount",
    ));

  test("invalid_definition problems keep their codes", () =>
    assert.deepEqual(describeError(httpError(422, "invalid_definition", { problems: [{ path: "a", message: "m", code: "effect_target" }, { path: "b", message: "n" }] })).problems, [
      { path: "a", message: "m", code: "effect_target" },
      { path: "b", message: "n" },
    ]));

  test("[rules] invalid_calc keeps problems with no path, so their guidance is shown", () =>
    assert.deepEqual(
      describeError(
        httpError(422, "invalid_calc", {
          problems: [
            { level: "error", code: "calc_exposes_hidden_inputs", message: "Changing or removing this calculated column would raise the access level of a column for some role." },
            { level: "error", code: "missing_input", message: "Input km is required", path: "/calc/inputs/km" },
            { path: 3, message: "bad path" },
          ],
        }),
      ).problems,
      [
        { path: "", message: "Changing or removing this calculated column would raise the access level of a column for some role.", code: "calc_exposes_hidden_inputs" },
        { path: "/calc/inputs/km", message: "Input km is required", code: "missing_input" },
      ],
    ));

  test("invalid_definition exposes problems", () =>
    assert.equal(describeError(httpError(422, "invalid_definition", { problems: [{ path: "sections[0]", message: "m" }] })).problems?.length, 1));

  test("not_grantable reads as a permission message", () =>
    assert.equal(describeError(httpError(403, "not_grantable")).title, "You can't grant access you don't hold"));

  test("unknown errors never leak internals", () => {
    const d = describeError(new Error("select * from x"));
    assert.equal(d.title, "Something went wrong");
    assert.ok(!JSON.stringify(d).includes("select"));
    assert.equal(describeError(null).title, "Something went wrong");
    assert.equal(describeError("boom").title, "Something went wrong");
    assert.equal(describeError({ code: "not_a_code", status: 400 }).title, "Something went wrong");
  });

  test("the server message is never used as the title", () => {
    assert.notEqual(describeError(httpError(404, "not_found")).title, "server message");
    assert.equal(describeError(httpError(409, "module_not_empty")).title, "Remove its tables first");
  });

  test("invalid_form errors and fieldErrors keep only string values", () => {
    const d = describeError(httpError(422, "invalid_values", { errors: { a: "bad", b: 3, c: null, d: { x: 1 } } }));
    assert.deepEqual(d.fieldErrors, { a: "bad" });
    assert.deepEqual(describeError(httpError(422, "invalid_form", { errors: { name: "Required" } })).fieldErrors, { name: "Required" });
  });

  test("malformed details never throw and add nothing", () => {
    for (const details of [undefined, null, 1, "x", [], { errors: "no" }, { errors: [1, 2] }, { issues: "no" }, { issues: [1, null, { path: 3 }] }, { problems: {} }]) {
      for (const code of ["invalid_values", "invalid_form", "type_mismatch", "validation_failed", "invalid_config", "invalid_definition"] as const) {
        const d = describeError(httpError(422, code, details));
        assert.equal(typeof d.title, "string");
        assert.equal(d.fieldErrors === undefined || Object.keys(d.fieldErrors).length === 0, true, `${code} ${JSON.stringify(details)}`);
        assert.equal(d.issues === undefined || d.issues.length === 0, true);
        assert.equal(d.problems === undefined || d.problems.length === 0, true);
      }
    }
  });

  test("validation_failed exposes issue-like entries (zod paths are joined)", () => {
    const d = describeError(
      httpError(422, "validation_failed", { issues: [{ path: ["columns", 0, "key"], message: "Invalid key" }, { path: "$.a", expected: "string", message: "m" }, { nope: 1 }] }),
    );
    assert.deepEqual(d.issues, [
      { path: "columns.0.key", expected: "", message: "Invalid key" },
      { path: "$.a", expected: "string", message: "m" },
    ]);
  });

  test("every catalog code has a non-empty title", () => {
    for (const code of Object.keys(ERROR_CODES) as ErrorCode[]) {
      assert.equal(typeof ERROR_TITLES[code], "string", code);
      assert.ok(ERROR_TITLES[code].trim().length > 0, code);
      assert.equal(describeError(httpError(ERROR_CODES[code].status, code)).title, ERROR_TITLES[code]);
    }
  });

  test("a duck-typed platform error (another bundle's class) is described by its code", () => {
    const dup = { name: "PlatformHttpError", status: 403, code: "not_grantable", message: "m" };
    assert.equal(describeError(dup).title, "You can't grant access you don't hold");
    const dup2 = { status: 422, code: "invalid_values", details: { errors: { a: "x" } } };
    assert.deepEqual(describeError(dup2).fieldErrors, { a: "x" });
  });

  test("[platform-admin] suspended and break-glass errors have titles", () => {
    assert.equal(describeError(httpError(403, "workspace_suspended")).title, "This workspace is suspended");
    assert.equal(describeError(httpError(403, "break_glass_expired")).title, "Your break-glass access has ended");
    assert.equal(describeError(httpError(403, "break_glass_read_only")).title, "Break-glass access is read-only");
  });
});
