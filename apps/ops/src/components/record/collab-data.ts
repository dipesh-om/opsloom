"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { MemberDTO, RowDetailDTO } from "@wb/types";
import { usePlatform } from "@wb/core/platform/react";
import { tk } from "@wb/core/table-grid/keys";
import { useOps } from "@/components/ops-context";

/** One record with its columns, access, attachments, assignees and `following` (`GET /v1/tables/:id/rows/:rowId`). */
export function useRowDetail(tableId: string, rowId: string) {
  const platform = usePlatform();
  return useQuery({
    queryKey: [...tk.row(tableId, rowId), "detail"] as const,
    queryFn: () => platform.get<RowDetailDTO>(`/v1/tables/${tableId}/rows/${rowId}`),
  });
}

/** Workspace members (`GET /v1/workspaces/:ws/members`); `active` are the ones who can be mentioned or assigned. */
export function useMembers() {
  const platform = usePlatform();
  const { workspaceId } = useOps();
  const q = useQuery({
    queryKey: tk.members(workspaceId),
    queryFn: () => platform.get<MemberDTO[]>(`/v1/workspaces/${workspaceId}/members`),
    staleTime: 60_000,
  });
  const members = q.data;
  return React.useMemo(() => {
    const all = members ?? [];
    return {
      all,
      active: all.filter((m) => m.status === "active"),
      /** A person's display name by user id; "Someone" for a departed user. */
      nameOf: (userId: string | null | undefined): string => {
        const m = userId ? all.find((x) => x.userId === userId) : undefined;
        return m?.fullName || m?.email || "Someone";
      },
    };
  }, [members]);
}

/** After any collaboration write: refetch the record, its activity and its comments (they share the row key prefix). */
export function useInvalidateRow(tableId: string, rowId: string) {
  const qc = useQueryClient();
  return React.useCallback(() => qc.invalidateQueries({ queryKey: tk.row(tableId, rowId) }), [qc, tableId, rowId]);
}
