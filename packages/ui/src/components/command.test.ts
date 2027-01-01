import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

describe("[builder-ui] CommandDialog structure", () => {
  const src = readFileSync(new URL("./command.tsx", import.meta.url), "utf8");

  test("the sr-only title block renders inside DialogContent, not beside it", () => {
    // Outside the content it is rendered in place, so a dialog mounted inside a sidebar <ul> put a <div> in the list (axe `list`).
    const header = src.indexOf("<DialogHeader");
    assert.ok(header > src.indexOf("<DialogContent"), "DialogHeader comes after the DialogContent opening tag");
    assert.ok(header < src.indexOf("</DialogContent>"), "DialogHeader comes before the DialogContent closing tag");
  });
});
