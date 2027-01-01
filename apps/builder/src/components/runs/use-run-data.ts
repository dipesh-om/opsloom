"use client";

// Small lookups the run and ledger screens share: member names (any member may list members) and table names.
import { useWorkspace } from "@/lib/workspace";
import { useMembers } from "@wb/core/table-grid/use-table-query";

/** user id → name; empty while loading or when the list is refused (the screens fall back to "A member (…)"). */
export function useMemberNames(): Map<string, string> {
  const { wsId } = useWorkspace();
  const members = useMembers(wsId, { retry: false });
  return new Map((members.data ?? []).map((m) => [m.userId, m.fullName || m.email] as const));
}
