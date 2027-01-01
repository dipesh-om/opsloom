import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PlatformHttpError } from "@wb/types";
import { refusalLines, refusalText } from "./refusal.ts";

const invalid = new PlatformHttpError(422, "validation_failed", "x", {
  issues: Array.from({ length: 7 }, (_, n) => ({ path: n === 0 ? "" : `in${n}`, expected: "string", message: `bad‮ ${n}` })),
});

describe("[builder-ui] refusal text", () => {
  test("validation_failed lists the first five issues as clean text", () => {
    const lines = refusalLines(invalid);
    assert.equal(lines.length, 5);
    assert.equal(lines[0], "bad 0");
    assert.equal(lines[1], "in1: bad 1");
  });
  test("save text joins the title and the lines", () => {
    assert.equal(refusalText(new PlatformHttpError(422, "validation_failed", "x", { issues: [{ path: "a", expected: "", message: "m" }] })), "Some fields are invalid. a: m");
  });
  test("rate_limited carries the retry-after", () => {
    const e = new PlatformHttpError(429, "rate_limited", "x", { retryAfterSeconds: 12 });
    assert.deepEqual(refusalLines(e), ["Try again in 12 s"]);
  });
  test("no details, no lines; unknown errors read generically", () => {
    assert.deepEqual(refusalLines(new PlatformHttpError(429, "rate_limited", "x")), []);
    assert.equal(refusalText(new Error("boom")), "Something went wrong");
  });
});
