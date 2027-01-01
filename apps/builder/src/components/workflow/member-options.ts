// Options of a member picker: active members as "Name (email)", plus the held id when it is not one of them, so a saved value stays visible.
import type { MemberDTO } from "@wb/types";

export type MemberOption = { id: string; label: string; missing?: boolean };

export function memberOptions(members: readonly Pick<MemberDTO, "userId" | "email" | "fullName" | "status">[], held: string | undefined): MemberOption[] {
  const opts: MemberOption[] = members
    .filter((m) => m.status === "active")
    .map((m) => ({ id: m.userId, label: m.fullName ? `${m.fullName} (${m.email})` : m.email }))
    .sort((a, b) => a.label.localeCompare(b.label));
  if (held && !opts.some((o) => o.id === held)) opts.push({ id: held, label: `${held} (not an active member)`, missing: true });
  return opts;
}
