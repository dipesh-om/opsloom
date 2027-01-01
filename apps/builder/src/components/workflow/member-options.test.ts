import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { memberOptions } from "./member-options.ts";

const m = (userId: string, fullName: string, status = "active") => ({ userId, email: `${userId}@x.io`, fullName, status }) as Parameters<typeof memberOptions>[0][number];

describe("[builder-ui] member options", () => {
  test("lists active members by name, sorted; suspended ones are left out", () => {
    const o = memberOptions([m("u2", "Zed"), m("u1", "Amy"), m("u3", "Bob", "suspended")], undefined);
    assert.deepEqual(o.map((x) => x.label), ["Amy (u1@x.io)", "Zed (u2@x.io)"]);
  });
  test("a held id that is not an active member stays listed, marked missing", () => {
    const o = memberOptions([m("u1", "Amy")], "gone");
    assert.deepEqual(o.at(-1), { id: "gone", label: "gone (not an active member)", missing: true });
    assert.equal(memberOptions([m("u1", "Amy")], "u1").length, 1);
  });
  test("a member with no name shows the email", () => {
    assert.equal(memberOptions([m("u1", "")], undefined)[0].label, "u1@x.io");
  });
});
