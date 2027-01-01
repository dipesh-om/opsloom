import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AttributeDefinitionDTO, MemberDTO } from "@wb/types";
import { memberPatch, rebaseMember, savedMemberDraft } from "./member-draft.ts";

const def = (key: string): AttributeDefinitionDTO => ({ key, label: key, type: "text", options: null, source: null, position: 0 });
const DEFS = [def("hub"), def("note")];
const member = (over: Partial<MemberDTO> = {}): MemberDTO =>
  ({ userId: "u", email: "a@b.co", fullName: "A", avatarUrl: null, role: "member", status: "active", roleKeys: ["ops"], attributes: { hub: "blr", legacy: 1 }, joinedAt: "2026-01-01T00:00:00Z", ...over }) as MemberDTO;

describe("[builder-ui] member draft", () => {
  test("saved draft keeps only defined attributes", () => assert.deepEqual(savedMemberDraft(member(), DEFS).attributes, { hub: "blr" }));

  test("an untouched draft sends nothing (in particular no attributes)", () => {
    const s = savedMemberDraft(member(), DEFS);
    assert.deepEqual(memberPatch(DEFS, s, s, { ...s }, true), {});
  });

  test("a draft seeded before the attributes loaded never wipes them", () => {
    const empty = savedMemberDraft(member({ attributes: {} }), []);
    assert.equal("attributes" in memberPatch(DEFS, savedMemberDraft(member(), DEFS), empty, { ...empty }, true), false);
  });

  test("attribute change sends the merged object of defined keys only", () => {
    const s = savedMemberDraft(member(), DEFS);
    const p = memberPatch(DEFS, s, s, { ...s, attributes: { ...s.attributes, note: "x" } }, true);
    assert.deepEqual(p, { attributes: { hub: "blr", note: "x" } });
  });

  test("role only when the caller may edit it", () => {
    const s = savedMemberDraft(member(), DEFS);
    assert.deepEqual(memberPatch(DEFS, s, s, { ...s, role: "admin" }, false), {});
    assert.deepEqual(memberPatch(DEFS, s, s, { ...s, role: "admin" }, true), { role: "admin" });
  });

  test("rebase follows the fresh member for untouched fields", () => {
    const base = savedMemberDraft(member(), DEFS);
    const draft = { ...base, roleKeys: ["ops", "qa"] };
    const fresh = savedMemberDraft(member({ role: "admin", attributes: { hub: "del" } }), DEFS);
    const r = rebaseMember(base, draft, fresh);
    assert.equal(r.role, "admin");
    assert.deepEqual(r.roleKeys, ["ops", "qa"]);
    assert.deepEqual(r.attributes, { hub: "del" });
    assert.deepEqual(memberPatch(DEFS, fresh, fresh, r, true), { roleKeys: ["ops", "qa"] });
  });

  test("hidden role keys (system, deleted) survive a touched picker", () => {
    const s = savedMemberDraft(member({ roleKeys: ["ops", "sys", "gone"] }), DEFS);
    const visible = ["ops", "qa"];
    const p = memberPatch(DEFS, s, s, { ...s, roleKeys: ["qa"] }, true, visible);
    assert.deepEqual([...(p.roleKeys ?? [])].sort(), ["gone", "qa", "sys"]);
    const q = memberPatch(DEFS, s, s, { ...s, roleKeys: ["sys", "gone", "ops", "qa"] }, true, visible);
    assert.deepEqual([...(q.roleKeys ?? [])].sort(), ["gone", "ops", "qa", "sys"]);
  });

  test("a picker that dropped only hidden keys is not a change", () => {
    const s = savedMemberDraft(member({ roleKeys: ["ops", "sys"] }), DEFS);
    assert.deepEqual(memberPatch(DEFS, s, s, { ...s, roleKeys: ["ops"] }, true, ["ops"]), {});
  });

  test("a roles-only change does not send attributes", () => {
    const s = savedMemberDraft(member(), DEFS);
    assert.equal("attributes" in memberPatch(DEFS, s, s, { ...s, roleKeys: [] }, true, ["ops"]), false);
  });
});
