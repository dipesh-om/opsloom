"use client";

import { useQuery } from "@tanstack/react-query";
import type { AuditEntryDTO, FormSummaryDTO, ModuleDTO, Page, RuleDTO, RunSummaryDTO, WorkflowSummaryDTO, WorkflowTemplate } from "@wb/types";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { builderNav, type NavKey } from "@/lib/nav";
import { useWorkspace } from "@/lib/workspace";

/** One page of runs is read for "failed in the last day" and for the first steps; a full page reads "50+". */
export const HOME_PAGE = 50;
const RECENT_CHANGES = 5;

/**
 * Each source is read only when the person may read it (`builderNav` for sections, `view_audit` for the audit log,
 * `design_workflows` for templates), so Home never sends a request the server would refuse.
 */
export function useHomeData() {
  const platform = usePlatform();
  const { wsId, me, can, canEdit } = useWorkspace();
  const allowed: ReadonlySet<NavKey> = new Set(builderNav(me).map((n) => n.key));
  const canCreate = canEdit("design_workflows");
  const ws = `/v1/workspaces/${wsId}`;

  const modules = useQuery({ queryKey: qk.modules(wsId), enabled: allowed.has("modules"), retry: false, queryFn: () => platform.get<ModuleDTO[]>(`${ws}/modules`) });
  const workflows = useQuery({ queryKey: qk.workflows(wsId), enabled: allowed.has("workflows"), queryFn: () => platform.get<WorkflowSummaryDTO[]>(`${ws}/workflows`) });
  const forms = useQuery({ queryKey: qk.forms(wsId), enabled: allowed.has("forms"), queryFn: () => platform.get<FormSummaryDTO[]>(`${ws}/forms`) });
  const rules = useQuery({ queryKey: qk.rules(wsId, {}), enabled: allowed.has("rules"), queryFn: () => platform.get<RuleDTO[]>(`${ws}/rules`) });
  const templates = useQuery({ queryKey: qk.templates(wsId), enabled: canCreate, queryFn: () => platform.get<WorkflowTemplate[]>(`${ws}/workflow-templates`) });
  const failed = useQuery({
    queryKey: ["runs", wsId, "home", "failed"] as const, // own keys: the runs and audit pages cache infinite queries under theirs
    enabled: allowed.has("runs"),
    queryFn: () => platform.get<Page<RunSummaryDTO>>(`${ws}/runs`, { status: "failed", limit: HOME_PAGE }),
  });
  const runs = useQuery({
    queryKey: ["runs", wsId, "home", "any"] as const,
    enabled: allowed.has("runs"),
    queryFn: () => platform.get<Page<RunSummaryDTO>>(`${ws}/runs`, { limit: 1 }),
  });
  const audit = useQuery({
    queryKey: ["audit", wsId, "home"] as const,
    enabled: can("view_audit"),
    retry: false,
    queryFn: () => platform.get<Page<AuditEntryDTO>>(`${ws}/audit`, { limit: RECENT_CHANGES }),
  });

  return { allowed, canCreate, canAudit: can("view_audit"), modules, workflows, forms, rules, templates, failed, runs, audit };
}

export type HomeData = ReturnType<typeof useHomeData>;
