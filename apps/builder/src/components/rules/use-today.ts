"use client";

// The workspace (for its timezone and four-eyes setting) and "today" in that zone. Same query key as every other reader.
import { useQuery } from "@tanstack/react-query";
import type { WorkspaceDTO } from "@wb/types";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { todayIn } from "./today-in.ts";

export function useWorkspaceToday() {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const ws = useQuery({ queryKey: qk.workspace(wsId), queryFn: () => platform.get<WorkspaceDTO>(`/v1/workspaces/${wsId}`), retry: false });
  return { ws, today: todayIn(ws.data?.settings?.timezone) };
}
