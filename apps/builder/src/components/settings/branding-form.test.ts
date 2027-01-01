import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { brandingOf, draftOf, isUnsaved, updateOf, validate } from "./branding-form.ts";

const wsA = { textColor: "#4b465c", pageBackground: "#f4f7fe", font: "dm_sans" as const, gradient: { from: "#868cff", to: "#4318ff" } };
const empty = draftOf(undefined);

describe("[builder-ui] branding form (UX-T1)", () => {
  test("a draft round-trips the stored theme", () => {
    assert.deepEqual(brandingOf(wsA, draftOf(wsA)), wsA);
    assert.equal(isUnsaved(draftOf(wsA), draftOf(wsA)), false);
  });

  test("saving keeps what this page does not edit, and an empty field clears its setting", () => {
    const stored = { displayName: "Acme", primaryColor: "#1d4ed8", host: "login.acme.example", ...wsA };
    const cleared = brandingOf(stored, { ...draftOf(stored), font: "", gradientFrom: "", gradientTo: "" });
    assert.deepEqual(cleared, { displayName: "Acme", primaryColor: "#1d4ed8", host: "login.acme.example", textColor: "#4b465c", pageBackground: "#f4f7fe" });
    assert.deepEqual(updateOf(undefined, { ...empty, font: "inter" }), { settings: { branding: { font: "inter" } } });
  });

  test("values are trimmed and lower-cased", () => {
    assert.deepEqual(brandingOf(undefined, { ...empty, textColor: " #4B465C " }), { textColor: "#4b465c" });
  });

  test("the server's contrast rules show up as field errors", () => {
    assert.deepEqual(validate(undefined, draftOf(wsA)), {});
    assert.match(validate(undefined, { ...empty, textColor: "#999999" }).textColor ?? "", /contrast/);
    assert.match(validate(undefined, { ...empty, pageBackground: "#9c98c4" }).pageBackground ?? "", /contrast/);
    assert.match(validate(undefined, { ...empty, textColor: "red" }).textColor ?? "", /#rrggbb/);
    assert.match(validate(undefined, { ...empty, gradientFrom: "#868cff" }).gradient ?? "", /#rrggbb/);
  });
});
