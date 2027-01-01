// Who a Team-screen caller sees and may point a member attribute at. Pure (imported by `node --test`). It mirrors the
// server's `actor.team.<key>` rule (apps/server/.../attribute-delegation.ts), which re-checks every request.
import type { MemberDTO } from "@wb/types";

type Caller = { userId: string; admin: boolean };

const idOf = (v: unknown): string | null => (typeof v === "string" ? v.toLowerCase() : null);

/** Active members below `userId` along attribute `key` (any depth), never `userId` itself. */
export function teamOf(members: readonly MemberDTO[], userId: string, key: string): Set<string> {
  const me = userId.toLowerCase();
  const byBoss = new Map<string, string[]>();
  for (const m of members) {
    const boss = idOf(m.attributes[key]);
    if (m.status !== "active" || boss === null) continue;
    byBoss.set(boss, [...(byBoss.get(boss) ?? []), m.userId.toLowerCase()]);
  }
  const team = new Set<string>();
  const queue = [me];
  while (queue.length > 0) {
    for (const id of byBoss.get(queue.shift()!) ?? []) {
      if (id === me || team.has(id)) continue;
      team.add(id);
      queue.push(id);
    }
  }
  return team;
}

/** Everyone for an owner/admin; otherwise the caller and the caller's team (nobody else when `key` is null). */
export function visibleMembers(members: readonly MemberDTO[], caller: Caller, key: string | null): MemberDTO[] {
  if (caller.admin) return [...members];
  const mine = key === null ? new Set<string>() : teamOf(members, caller.userId, key);
  return members.filter((m) => m.userId.toLowerCase() === caller.userId.toLowerCase() || mine.has(m.userId.toLowerCase()));
}

/**
 * The members offered as a value of `key` for `targetId`: the caller and the caller's team (owners/admins: every active
 * member), without the target and anyone below the target (that would be a loop).
 */
export function allowedMemberValues(members: readonly MemberDTO[], caller: Caller, key: string, targetId: string | null): MemberDTO[] {
  const mine = teamOf(members, caller.userId, key);
  const below = targetId === null ? new Set<string>() : teamOf(members, targetId, key);
  const target = targetId?.toLowerCase();
  return members.filter((m) => {
    const id = m.userId.toLowerCase();
    if (id === target || below.has(id) || m.status !== "active") return false;
    return caller.admin || id === caller.userId.toLowerCase() || mine.has(id);
  });
}

/** The full attribute object to PATCH (the server replaces it) with `key` set, or removed when `value` is null. */
export function withAttribute(member: Pick<MemberDTO, "attributes">, key: string, value: string | null): Record<string, unknown> {
  const next = { ...member.attributes };
  if (value === null) delete next[key];
  else next[key] = value;
  return next;
}

type Holder = { role: string; permissions: readonly string[] };

/** Whether the caller holds `perm` (owners and admins hold every permission; the server decides in the end). */
export function holds(me: Holder, perm: string): boolean {
  return me.role === "owner" || me.role === "admin" || me.permissions.includes(perm);
}

/** The Team screen is for people who can edit members or invite them. */
export function canOpenTeam(me: Holder): boolean {
  return holds(me, "manage_members") || holds(me, "invite_members");
}
