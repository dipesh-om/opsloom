import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";

const src = fs.readFileSync(new URL("./image-preview.tsx", import.meta.url), "utf8");

describe("[ops-ui] image preview dialog header", () => {
  test("the header can shrink: it is a grid item of the dialog, and a nowrap title would otherwise grow the column to the whole file name", () => {
    const header = src.match(/<DialogHeader([^>]*)>/)?.[1] ?? "";
    assert.match(header, /className="[^"]*\bmin-w-0\b/);
  });
  test("the file name truncates with an ellipsis and carries a title attribute so the full name stays reachable", () => {
    const title = src.match(/<DialogTitle([^>]*)>/)?.[1] ?? "";
    assert.match(title, /\btruncate\b/);
    assert.match(title, /title=\{name\}/);
  });
});
