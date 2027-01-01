import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { chooseVersion, parseVersion } from "./form-version.ts";

describe("[builder-ui] form version selection", () => {
  test("parses ?v=N only for a single positive integer", () => {
    assert.equal(parseVersion("2"), 2);
    assert.equal(parseVersion(undefined), undefined);
    assert.equal(parseVersion("0"), undefined);
    assert.equal(parseVersion("2x"), undefined);
    assert.equal(parseVersion(["1", "2"]), undefined);
  });
  test("the requested version, else the draft, else the published one", () => {
    const d = { version: 2, id: "d" };
    const p = { version: 1, id: "p" };
    assert.equal(chooseVersion(1, d, p), p);
    assert.equal(chooseVersion(9, d, p), d);
    assert.equal(chooseVersion(undefined, undefined, p), p);
    assert.equal(chooseVersion(1, undefined, undefined), undefined);
  });
});
