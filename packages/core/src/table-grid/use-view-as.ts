"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import type { EffectiveAccess, ExplainRequest, ExplainResult, RoleDTO } from "@wb/types";
import { can } from "../permissions";
import { usePlatform } from "../platform/react";
import { tk } from "./keys";
import { foldReasons, previewAccess, viewAsParam, viewAsScreen, viewAsSubject, type ViewAsScreen, type ViewAsTarget } from "./view-as";
import { useMe, useTableMeta } from "./use-table-query";

// The previewed subject outlives a page (table → record keeps it) but not a reload or another workspace.
let current: { workspaceId: string; target: ViewAsTarget } | null = null;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
const setCurrent = (next: typeof current) => {
  current = next;
  listeners.forEach((fn) => fn());
};

export interface UseViewAs {
  /** The caller holds `manage_access` (owner/admin included), so the control is offered. */
  allowed: boolean;
  workspaceId: string | undefined;
  target: ViewAsTarget | null;
  /** `role:<key>` | `user:<id>` for rows and facets; undefined when not viewing as anyone. */
  param: string | undefined;
  /** The subject's access with writes off, once explained. */
  access: EffectiveAccess | undefined;
  /** What the subject really has (writes included), for listing what they lack. */
  explained: EffectiveAccess | undefined;
  reasons: ExplainResult["reasons"];
  /** The explanation has not arrived: nothing is rendered meanwhile (never the caller's own access). */
  pending: boolean;
  /** The explanation failed: nothing is rendered but the error and Exit. */
  error: boolean;
  /** What to render: `own` (no target), `loading`/`error` (no grid, no editors) or `preview` (with `access`). */
  screen: ViewAsScreen;
  start(target: ViewAsTarget): void;
  exit(): void;
}

/** "View as" for one table (and one record when `rowId` is given): the target, its explained access and the actions. */
export function useViewAs(tableId: string, rowId?: string): UseViewAs {
  const platform = usePlatform();
  const workspaceId = useTableMeta(tableId).data?.workspaceId;
  const me = useMe(workspaceId);
  const allowed = can(me.data, "manage_access");
  const stored = React.useSyncExternalStore(subscribe, () => current, () => null);
  const target = allowed && stored && stored.workspaceId === workspaceId ? stored.target : null;
  const explain = useQuery({
    queryKey: [...tk.table(tableId), "explain", target ? viewAsParam(target) : null, rowId ?? null] as const,
    enabled: !!target,
    retry: false,
    queryFn: () => platform.post<ExplainResult>(`/v1/tables/${tableId}/explain`, { ...(rowId ? { rowId } : {}), as: viewAsSubject(target!) } satisfies ExplainRequest),
  });
  const explained = React.useMemo(() => (explain.data ? foldReasons(explain.data.access, explain.data.reasons) : undefined), [explain.data]);
  const access = React.useMemo(() => (explained ? previewAccess(explained) : undefined), [explained]);
  const pending = !!target && explain.isPending;
  return {
    allowed,
    workspaceId,
    target,
    param: target ? viewAsParam(target) : undefined,
    access,
    explained,
    reasons: explain.data?.reasons ?? [],
    pending,
    error: !!target && !pending && !access,
    screen: viewAsScreen({ active: !!target, pending, access }),
    start: (t) => workspaceId && setCurrent({ workspaceId, target: t }),
    exit: () => setCurrent(null),
  };
}

/** The workspace's roles, for the picker (`GET /v1/workspaces/:ws/roles`). */
export function useRoles(workspaceId: string | undefined, enabled = true) {
  const platform = usePlatform();
  return useQuery({
    queryKey: ["ws", workspaceId ?? "", "roles"] as const,
    enabled: !!workspaceId && enabled,
    queryFn: () => platform.get<RoleDTO[]>(`/v1/workspaces/${workspaceId}/roles`),
  });
}
