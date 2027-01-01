"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangleIcon } from "lucide-react";
import type { AttributeDefinitionDTO, RoleDTO, WorkflowAccessInput } from "@wb/types";
import { ConditionEditor } from "@wb/ui/blocks/condition-editor";
import { Button } from "@wb/ui/components/button";
import { Switch } from "@wb/ui/components/switch";
import { useQuery } from "@tanstack/react-query";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { startCheckPaths } from "../tables/binding-form";
import { CREATOR_NULL_HINT } from "./condition-paths";
import { useBuilder } from "./context";
import { useBoundTable, useRoles, useWorkflowAccess } from "./data";
import { failText, isRefusal } from "./fail-text";
import { asPlatformError } from "@/lib/errors";
import { createCopyCache } from "./fetch-copy";
import { grantOf, nextGrant, readsAsWorkflow, transitionAudience, type WorkflowRight } from "./workflow-access-form";
import { useRerender, useSaveChannel } from "./transition-inspector/use-serial-save";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";

// Workflow -> Access. Grants belong to the workflow (state column locks too, and live in the state panel: state-locks.tsx), not to a version, and the server checks
// `manage_access` only (no `workflow_locked`): so these panels follow the caller's permission, not the draft status.

// OPEN INTERFACE QUESTIONS (semantics unchanged; for the owners): (1) 02 lists no way for the UI to know the caller's
// per-workflow can_design / can_publish, so builder gating stays on the global permissions; (2) `PUT .../access/:roleKey`
// refusals name their key in `details.key` only if K sends it (the message falls back to the code's title);
// (3) locks on a status column are never offered here; whether the server refuses them is unspecified.

const RIGHTS: { right: WorkflowRight; label: string; aria: string }[] = [
  { right: "canStart", label: "Start runs", aria: "can start" },
  { right: "canViewRuns", label: "View runs", aria: "can view runs" },
  { right: "canDesign", label: "Design", aria: "can design" },
  { right: "canPublish", label: "Publish", aria: "can publish" },
];

export function WorkflowAccessPanel() {
  const b = useBuilder();
  const { can } = useWorkspace();
  const canManage = can("manage_access");
  const workflowId = b.graph.workflow.id;
  const access = useWorkflowAccess(workflowId, canManage);
  const roles = useRoles();
  const reads = readsAsWorkflow(b.graph.transitions);
  return (
    <div className="space-y-5" data-testid="workflow-access">
      {!canManage && (
        <p className="rounded-md border border-dashed p-2 text-xs text-muted-foreground" data-testid="access-needs-permission">
          Changing who can start, view, design or publish this workflow needs the Manage access permission.
        </p>
      )}
      {canManage && (
        <section className="space-y-2" data-testid="roles-rights">
          <div>
            <h3 className={sectionTitleClass}>Roles</h3>
            <p className="text-xs text-muted-foreground">What each role may do with this workflow. Applies to every version.</p>
          </div>
          {access.isPending || roles.isPending ? (
            <p className="text-xs text-muted-foreground">Loading…</p>
          ) : access.isError ? (
            <ErrorState variant="inline" title="Couldn&apos;t load the workflow&apos;s access" description={failText(access.error)} onRetry={() => void access.refetch()} retrying={access.isRefetching} />
          ) : (
            roles.roles.map((r) => <RoleGrantCard key={r.key} workflowId={workflowId} role={r} grants={access.data.grants} fetchedAt={access.dataUpdatedAt} />)
          )}
        </section>
      )}

      <TransitionSummary />

      {reads.length > 0 && (
        <section className="space-y-1.5 rounded-md border border-warning/40 bg-warning-subtle p-2" data-testid="reads-as-workflow">
          <h3 className={cn(sectionTitleClass, "flex items-center gap-1.5 text-warning-foreground")}>
            <AlertTriangleIcon className="size-3.5" /> Reads as workflow
          </h3>
          <p className="text-xs text-warning-foreground">
            These transitions read and write data with the workflow&apos;s own access (full access inside this workspace), not the access of the person firing them. Anyone who may fire one can cause
            data to be read or changed that they could not reach themselves.
          </p>
          <ul className="space-y-0.5">
            {reads.map((t) => (
              <li key={t.id}>
                <button type="button" className="text-xs font-medium underline-offset-2 hover:underline" onClick={() => b.select({ kind: "transition", id: t.id })}>
                  {t.name}
                </button>{" "}
                <code className="font-mono text-xs text-muted-foreground">{t.key}</code>
              </li>
            ))}
          </ul>
        </section>
      )}

    </div>
  );
}

/** A refusal (rule 7, unknown key or column) will fail again the same way; anything else (network, 5xx) may work on a retry. */
const canRetry = (e: unknown): boolean => !isRefusal(e) && asPlatformError(e)?.code !== "unknown_column";

// ------------------------------------------------------------------------------------------- role grants

/**
 * One role's rights. Each card owns a save channel keyed by workflow and role: a slow save never lands after a newer
 * toggle (last edit wins), and the card shows the server's grant except while a save runs. A refused save (rule 7 /
 * `not_grantable`, `unknown_role`, `unknown_attribute`) leaves nothing pending, so the switch is back at the saved
 * value, and the reason is shown under the card with the role's key.
 */
function RoleGrantCard({ workflowId, role, grants, fetchedAt }: { workflowId: string; role: RoleDTO; grants: Parameters<typeof grantOf>[0]; fetchedAt: number }) {
  const b = useBuilder();
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const table = useBoundTable(b.graph.workflow.tableId).data ?? null;
  const attributes = useQuery({ queryKey: qk.attributes(wsId), queryFn: () => platform.get<AttributeDefinitionDTO[]>(`/v1/workspaces/${wsId}/attributes`) });
  // `newest` and `push` tell a server copy by identity: the same object across renders, a new one after every fetch (even of unchanged data)
  const [copies] = React.useState(() => createCopyCache<WorkflowAccessInput>());
  const server = copies(grants, fetchedAt, () => grantOf(grants, role.key));
  // The last body sent: a save that failed for a reason other than a refusal can be retried with it.
  const tried = React.useRef<WorkflowAccessInput | null>(null);
  const { channel, snapshot } = useSaveChannel<WorkflowAccessInput>(`wfaccess:${workflowId}:${role.key}`, {
    save: async (body) => {
      tried.current = body;
      await platform.put(`/v1/workflows/${workflowId}/access/${role.key}`, body);
      await queryClient.invalidateQueries({ queryKey: qk.workflowAccess(workflowId) });
    },
    onError: () => channel.discard(),
    delayMs: 250,
  });
  const value = channel.newest(server);
  const rerender = useRerender();
  const push = (next: WorkflowAccessInput) => {
    channel.push(next, server);
    rerender();
  };
  // A start condition is checked at start over the row (bound workflows), the start input and the actor.
  const paths = startCheckPaths({ columns: table?.columns ?? [], inputSchema: b.graph.version.inputSchema, attributes: attributes.data ?? [], rowCreator: true });
  return (
    <div className="space-y-2 rounded-md border p-2" data-testid={`grant-card-${role.key}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">{role.name}</span>
        <code className="font-mono text-xs text-muted-foreground">{role.key}</code>
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
        {RIGHTS.map(({ right, label, aria }) => (
          <label key={right} className="flex items-center gap-2 text-xs">
            <Switch aria-label={`${role.key}: ${aria}`} checked={value[right]} onCheckedChange={(v) => push(nextGrant(channel, server, right, v))} />
            {label}
          </label>
        ))}
      </div>
      {value.canStart && (
        <div className="space-y-1" data-testid={`start-condition-${role.key}`}>
          <p className="text-xs font-medium text-muted-foreground">Start only when</p>
          <ConditionEditor
            value={value.startCondition}
            onChange={(v) => push({ ...channel.newest(server), startCondition: (v ?? null) as WorkflowAccessInput["startCondition"] })}
            fields={paths.fields}
            refs={paths.refs}
            emptyText="No condition: this role can always start it."
          />
          <p className="text-xs text-muted-foreground" data-testid="creator-hint">
            {CREATOR_NULL_HINT}
          </p>
        </div>
      )}
      {snapshot.status === "error" ? (
        <p role="alert" data-testid="grant-error" className="text-xs text-destructive">
          {role.key}: not saved. {failText(snapshot.error)}. The role went back to its last saved rights.
          {canRetry(snapshot.error) && (
            <Button size="xs" variant="outline" className="ml-2" onClick={() => tried.current && push(tried.current)}>
              Retry
            </Button>
          )}
        </p>
      ) : (
        <p data-testid="grant-status" className="text-xs text-muted-foreground">
          {snapshot.status === "saving" ? "Saving…" : snapshot.status === "saved" ? "Saved" : ""}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------- transition summary

/** Who fires each transition, with a link to that transition's Access tab (the default tab of its inspector). */
function TransitionSummary() {
  const b = useBuilder();
  const ts = b.graph.transitions;
  return (
    <section className="space-y-1.5" data-testid="transition-summary">
      <div>
        <h3 className={sectionTitleClass}>Transitions</h3>
        <p className="text-xs text-muted-foreground">Who can fire each one. Open a transition to change it in its Access tab.</p>
      </div>
      {ts.length === 0 && <p className="text-xs text-muted-foreground">No transitions yet.</p>}
      <div className="-mx-2">
        {ts.map((t) => (
          <button key={t.id} type="button" onClick={() => b.select({ kind: "transition", id: t.id })} className="flex w-full flex-col rounded-md px-2 py-1 text-left hover:bg-accent">
            <span className="text-sm font-medium">
              {t.name} <code className="font-mono text-xs font-normal text-muted-foreground">{t.key}</code>
            </span>
            <span className="text-xs text-muted-foreground">{transitionAudience(t)}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

