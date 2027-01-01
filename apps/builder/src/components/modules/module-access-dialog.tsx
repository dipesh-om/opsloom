"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { JsonLogic, ModuleAccessGrant, ModuleAccessGrantInput, ModuleDTO, TableAction } from "@wb/types";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { SupersededError } from "@/components/access/edit-queue";
import { accessErrorText } from "@/components/access/errors";
import { ACTION_LABELS, grantsMatrix, scopeTarget, toggleAction, withScope, type MatrixRow } from "@/components/access/matrix";
import { useEditQueue } from "@/components/access/use-edit-queue";
import { availablePresets } from "@/components/access/scope-presets";
import { ActionsMatrix } from "@/components/tables/access/actions-matrix";
import { ScopeBuilder } from "@/components/tables/access/scope-builder";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { purgeViewAsCaches } from "@/components/access/view-as-cache";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { useRoles } from "@wb/core/table-grid/use-table-query";

/**
 * A module's default access: the actions (and row scopes) a role gets on every table of the module unless the table
 * has its own grant. There is no delete endpoint for a module default (02 §3), so a default is removed by unchecking
 * its actions.
 */
export function ModuleAccessDialog({ module, onClose }: { module: ModuleDTO; onClose: () => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const grants = useQuery({ queryKey: qk.moduleAccess(module.id), queryFn: () => platform.get<ModuleAccessGrant[]>(`/v1/modules/${module.id}/access`) });
  const roles = useRoles(wsId);
  const { queue, view } = useEditQueue<ModuleAccessGrantInput>();
  const [scoping, setScoping] = React.useState<{ roleKey: string; action: TableAction } | null>(null);

  // One request at a time per role; a refusal drops the role's overlay and refetches (the server is the truth).
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: qk.moduleAccess(module.id) });
    // The module's tables show these as inherited: refresh their access views too.
    purgeViewAsCaches(queryClient);
    await queryClient.invalidateQueries({ queryKey: qk.tableAccessAll() });
  };
  const save = (roleKey: string, next: ModuleAccessGrantInput, optimistic: boolean) =>
    queue.run(roleKey, optimistic ? next : undefined, () => platform.put(`/v1/modules/${module.id}/access/${roleKey}`, next), refresh);
  const report = (e: unknown) => toast.error(e instanceof SupersededError ? e.message : accessErrorText(e));

  const rows = grantsMatrix(
    { grants: (grants.data ?? []).map((g) => ({ id: g.id, tableId: "", roleKey: g.roleKey, actions: g.actions, scopes: g.scopes })), columns: [], inherited: [] },
    roles.data ?? [],
  ).map((r): MatrixRow => (view.has(r.roleKey) && !r.locked ? { ...r, ...view.get(r.roleKey) } : r));

  // OPEN INTERFACE QUESTION: a module default applies to every table of the module, so its row scope can only read
  // paths every table shares. 02 does not say which; offer the system paths (created_by, assignees) and the actor.
  const fields = [
    { path: "row.created_by", label: "Created by" },
    { path: "row.assignees", label: "Assignees" },
    { path: "actor.id", label: "Actor id" },
    { path: "actor.roles", label: "Actor roles" },
  ];
  const presets = availablePresets({ columns: [] }, []);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-4xl" data-testid="module-access-dialog">
        <DialogHeader>
          <DialogTitle>{module.name}: default access</DialogTitle>
          <DialogDescription>What each role can do on every table in this module, unless the table sets its own.</DialogDescription>
        </DialogHeader>
        {grants.isPending || roles.isPending ? (
          <p className="text-sm text-muted-foreground">Loading access…</p>
        ) : grants.isError || roles.isError ? (
          <p className="text-sm text-destructive">{describeError(grants.error ?? roles.error).title}</p>
        ) : (
          <ActionsMatrix
            rows={rows}
            roles={roles.data}
            disabled={false}
            inheritance={false}
            onToggle={(row, action) => save(row.roleKey, toggleAction(row, action), true).catch(report)}
            onScope={(row, action) => setScoping({ roleKey: row.roleKey, action })}
          />
        )}
        {scoping && (
          <ScopeBuilder
            title={`${ACTION_LABELS[scoping.action]} scope for ${scoping.roleKey}`}
            initial={(scopeTarget(rows, scoping.roleKey, scoping.action)?.scopes[scoping.action] ?? null) as JsonLogic | null}
            fields={fields}
            refs={fields.filter((p) => p.path.startsWith("actor."))}
            presets={presets.filter((p) => p.key === "all" || p.key === "created_by_me" || p.key === "assigned_to_me")}
            allowCustomPath
            onSave={async (scope) => {
              // The live row (server state plus pending edits), not the one the dialog opened on.
              const live = scopeTarget(rows, scoping.roleKey, scoping.action);
              if (!live) throw new SupersededError(`${scoping.roleKey} no longer has ${ACTION_LABELS[scoping.action]} access, so the scope was not saved`);
              await save(scoping.roleKey, withScope(live, scoping.action, scope), false);
              toast.success("Saved");
            }}
            onClose={() => setScoping(null)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
