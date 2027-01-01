import assert from "node:assert/strict";
import { test } from "node:test";
import { RESULT_ICON, RESULT_STYLE } from "./post-result.ts";

const STATUSES = ["passed", "failed", "warned", "skipped", "queued"] as const;

test("every post-action result status has a role-token colour and an icon", () => {
  for (const s of STATUSES) {
    assert.ok(RESULT_ICON[s], `${s} icon`);
    assert.match(RESULT_STYLE[s], /^text-(success|danger|warning|muted)-foreground$/);
  }
});
