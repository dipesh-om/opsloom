import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { dropInvalidTexts, getInvalidText, setInvalidText } from "./invalid-text.ts";

describe("[builder-ui] held invalid JSON text", () => {
  test("kept per field, cleared by an empty set and by dropping the draft", () => {
    const key = "op:o1";
    setInvalidText(key, "Headers", "{bad");
    setInvalidText(key, "JSON body", "[");
    assert.equal(getInvalidText(key, "Headers"), "{bad");
    setInvalidText(key, "Headers", null);
    assert.equal(getInvalidText(key, "Headers"), undefined);
    dropInvalidTexts(key);
    assert.equal(getInvalidText(key, "JSON body"), undefined);
  });
});
