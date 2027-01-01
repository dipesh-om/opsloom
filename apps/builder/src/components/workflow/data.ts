"use client";

// Queries for the workflow builder and the workflows list.
import { useQuery } from "@tanstack/react-query";
import type { EventTypeDTO, InvokerDTO, ModuleDTO, TableDTO, WorkflowAccessDTO, WorkflowDTO, WorkflowGraphDTO, WorkflowSummaryDTO } from "@wb/types";
import type { RoleOption } from "@wb/ui/blocks/role-picker";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { useRoles as useWorkspaceRoles } from "@wb/core/table-grid/use-table-query";

export function useWorkflow(workflowId: string) {
  const platform = usePlatform();
  return useQuery({ queryKey: qk.workflow(workflowId), queryFn: () => platform.get<WorkflowDTO>(`/v1/workflows/${workflowId}`) });
}

export function useGraph(versionId: string) {
  const platform = usePlatform();
  return useQuery({ queryKey: qk.graph(versionId), queryFn: () => platform.get<WorkflowGraphDTO>(`/v1/workflow-versions/${versionId}`) });
}

/** The bound table (its columns give the status column's options and colors); off for a standalone workflow. */
export function useBoundTable(tableId: string | null) {
  const platform = usePlatform();
  return useQuery({
    queryKey: qk.table(tableId ?? ""),
    enabled: !!tableId,
    queryFn: () => platform.get<TableDTO>(`/v1/tables/${tableId}`),
  });
}

/** Grants and state locks of a workflow (`manage_access`); off for callers without it (the server refuses them). */
export function useWorkflowAccess(workflowId: string, enabled: boolean) {
  const platform = usePlatform();
  return useQuery({ queryKey: qk.workflowAccess(workflowId), enabled, queryFn: () => platform.get<WorkflowAccessDTO>(`/v1/workflows/${workflowId}/access`) });
}

/** The workflow's invokers (design permission; not versioned). */
export function useInvokers(workflowId: string, enabled: boolean) {
  const platform = usePlatform();
  return useQuery({ queryKey: qk.invokers(workflowId), enabled, retry: false, queryFn: () => platform.get<InvokerDTO[]>(`/v1/workflows/${workflowId}/invokers`) });
}

/** The workspace's roles, as the pickers take them. */
export function useRoles() {
  const { wsId } = useWorkspace();
  const roles = useWorkspaceRoles(wsId);
  const options: RoleOption[] = (roles.data ?? []).map((r) => ({ key: r.key, name: r.name, is_system: r.isSystem, description: r.description }));
  return { roles: roles.data ?? [], options, isPending: roles.isPending };
}

/** The workspace's event types (read: any member; creating one needs `design_workflows`). */
export function useEventTypes() {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useQuery({ queryKey: qk.eventTypes(wsId), retry: false, queryFn: () => platform.get<EventTypeDTO[]>(`/v1/workspaces/${wsId}/event-types`) });
}

/** Every live table of the workspace (from the modules list; 02 has no flat tables list), for table pickers. */
export function useTableOptions() {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const modules = useQuery({ queryKey: qk.modules(wsId), retry: false, queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`) });
  const options = (modules.data ?? []).flatMap((m) => m.tables.map((t) => ({ id: t.id, key: t.key, name: t.name, module: m.name })));
  return { options, isPending: modules.isPending, isError: modules.isError };
}

/** The workspace's workflows (to pick another workflow's initiator). */
export function useWorkspaceWorkflows(enabled = true) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useQuery({ queryKey: qk.workflows(wsId), enabled, retry: false, queryFn: () => platform.get<WorkflowSummaryDTO[]>(`/v1/workspaces/${wsId}/workflows`) });
}
