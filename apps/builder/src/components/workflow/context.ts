"use client";

import { createContext, useContext } from "react";
import type { ColumnDTO, PipelineStepResult, Problem, WorkflowGraphDTO } from "@wb/types";
import type { StatusSync } from "./status-sync";

/** What the inspector shows. Tasks 8-11 fill the state, transition and workflow inspectors from this. */
export type Selection = { kind: "state" | "transition" | "workflow"; id: string };

export const WORKFLOW_TABS = ["Workflow", "Initiators", "Access"] as const;
export type WorkflowTab = (typeof WORKFLOW_TABS)[number];

export type BuilderApi = {
  wsId: string;
  base: string;
  /** The version being shown (draft, published or archived) and its graph. */
  graph: WorkflowGraphDTO;
  /** A draft version and the caller holds `design_workflows`: the only case in which the graph can change. */
  editable: boolean;
  /** The bound table's status column; null for a standalone workflow. */
  statusColumn: ColumnDTO | null;
  sync: StatusSync;
  selection: Selection | null;
  select: (s: Selection | null) => void;
  /** The workflow inspector's tab ("Workflow", "Initiators" or "Access"); a link elsewhere sets it, then selects the workflow. */
  workflowTab: WorkflowTab;
  setWorkflowTab: (t: WorkflowTab) => void;
  /** Problems of the last validation report (empty until the person validates or a publish is refused). */
  problems: Problem[];
  /** An edit made the last report stale: drop it, so problems shown next to fields never outlive the fix. */
  reportStale: () => void;
  /** A problem link asked for a tab of the transition `id`; `n` changes on every request, so asking twice for the same tab still moves focus. */
  tabRequest: { id: string; tab: string; n: number } | null;
  /** Opens the Test panel with the move `key` chosen ("Test this move"). */
  testMove: (key: string) => void;
  /** The steps the last dry run of this move of this version returned, or null when there is none to show. */
  testSteps: (key: string) => readonly PipelineStepResult[] | null;
};

export const BuilderContext = createContext<BuilderApi | null>(null);

export function useBuilder(): BuilderApi {
  const api = useContext(BuilderContext);
  if (!api) throw new Error("useBuilder outside <WorkflowBuilder>");
  return api;
}
