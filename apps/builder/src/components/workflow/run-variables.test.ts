import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { schemaFromFields } from "../functions/schema-fields.ts";
import { runVariablesBody } from "./run-variables.ts";

describe("[builder-ui] run variables body", () => {
  it("sends null when no field is declared", () => {
    assert.equal(runVariablesBody(schemaFromFields([])), null);
  });
  it("sends the schema when a field is declared", () => {
    const schema = schemaFromFields([{ key: "reviewer", type: "text", required: false, nullable: false }]);
    assert.deepEqual(runVariablesBody(schema), schema);
  });
});
