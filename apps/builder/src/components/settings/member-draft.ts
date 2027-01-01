// The member dialog's draft: what it was seeded from (the baseline), what the PATCH carries, and how an untouched
// field follows a refetched member. Pure (imported by `node --test`).
import type { AttributeDefinitionDTO, MemberDTO, UpdateMemberRequest } from "@wb/types";
import { attributesPatch, rebaseAttributes, type AttributeValues } from "./attribute-values.ts";

export type MemberDraft = { role: "admin" | "member"; roleKeys: string[]; attributes: AttributeValues };

const sameSet = (a: readonly string[], b: readonly string[]) => [...a].sort().join("\u0000") === [...b].sort().join("\u0000");

/** The saved state of a member, restricted to the defined attributes. */
export function savedMemberDraft(m: MemberDTO, defs: readonly AttributeDefinitionDTO[]): MemberDraft {
  return {
    role: m.role === "admin" ? "admin" : "member",
    roleKeys: [...m.roleKeys],
    attributes: Object.fromEntries(defs.filter((d) => d.key in m.attributes).map((d) => [d.key, m.attributes[d.key]])),
  };
}

/** Only what the user changed against the baseline; attributes are the merged object over the fresh saved values. */
export function memberPatch(
  defs: readonly AttributeDefinitionDTO[],
  saved: MemberDraft,
  base: MemberDraft,
  draft: MemberDraft,
  editAdmin: boolean,
  /** Role keys the picker can show; undefined means all. Base keys outside it (system, deleted) are kept as they are. */
  visibleRoleKeys?: readonly string[],
): UpdateMemberRequest {
  const out: UpdateMemberRequest = {};
  if (editAdmin && draft.role !== base.role) out.role = draft.role;
  const shown = visibleRoleKeys ? new Set(visibleRoleKeys) : null;
  const isShown = (k: string) => !shown || shown.has(k);
  const now = draft.roleKeys.filter(isShown);
  if (!sameSet(now, base.roleKeys.filter(isShown))) out.roleKeys = [...now, ...base.roleKeys.filter((k) => !isShown(k))];
  const attributes = attributesPatch(defs, saved.attributes, base.attributes, draft.attributes);
  if (attributes) out.attributes = attributes;
  return out;
}

/** The draft with every field the user has not touched re-seeded from the new saved state. */
export function rebaseMember(oldBase: MemberDraft, draft: MemberDraft, newBase: MemberDraft): MemberDraft {
  return {
    role: draft.role === oldBase.role ? newBase.role : draft.role,
    roleKeys: sameSet(draft.roleKeys, oldBase.roleKeys) ? [...newBase.roleKeys] : draft.roleKeys,
    attributes: rebaseAttributes(oldBase.attributes, draft.attributes, newBase.attributes),
  };
}
