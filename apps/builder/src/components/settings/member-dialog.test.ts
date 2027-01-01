import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

const src = readFileSync(new URL("./member-dialog.tsx", import.meta.url), "utf8");

describe("[builder-ui] member dialog header", () => {
  test("the header is a grid item of the dialog: it needs min-w-0 or its column grows to the whole unwrapped line (measured by settings-roles.e2e on a phone)", () => {
    assert.match(src, /<DialogHeader className="min-w-0">\s*<DialogTitle>Edit member/)
  });
  test("the e-mail line can shrink: a truncating span in a flex row needs min-w-0, else a long e-mail scrolls the dialog sideways", () => {
    const span = src.match(/<span className="([^"]*)">\s*\{member\.fullName/)?.[1] ?? "";
    assert.match(span, /\btruncate\b/);
    assert.match(span, /\bmin-w-0\b/);
  });
});
