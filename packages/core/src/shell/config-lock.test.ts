import assert from "node:assert/strict";
import { describe, test as it } from "node:test";
import { configIsLocked, configLockText } from "./config-lock.ts";

const NOW = Date.parse("2026-10-20T10:00:00Z");
const locked = { mode: "locked" as const, commit: "abc1234def", unlockedUntil: null, unlockedBy: null };

describe("[builder-ui] config lock banner", () => {
  it("locked: says where the configuration is managed from", () => {
    assert.equal(configIsLocked(locked, NOW), true);
    assert.equal(configLockText(locked, NOW), "Managed from git: commit abc1234. Changes go through a reviewed deploy.");
  });
  it("an open unlock window lifts the lock and names who opened it", () => {
    const open = { ...locked, unlockedUntil: "2026-10-20T10:30:00Z", unlockedBy: "Asha Rao" };
    assert.equal(configIsLocked(open, NOW), false);
    assert.match(configLockText(open, NOW), /^Unlocked until .* by Asha Rao: edits will show as drift\.$/);
  });
  it("an expired window is locked again; no workspace lock means not locked", () => {
    assert.equal(configIsLocked({ ...locked, unlockedUntil: "2026-10-20T09:00:00Z" }, NOW), true);
    assert.equal(configIsLocked(undefined, NOW), false);
  });
});
