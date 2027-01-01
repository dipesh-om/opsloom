"use client";

import * as React from "react";
import { useQuery, useQueries, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { AccessLevel, AttributeDefinitionDTO, ColumnAccessInput, JsonLogic, TableAccessDTO, TableAccessGrantInput, TableAction, TableDTO } from "@wb/types";
import { SupersededError } from "@/components/access/edit-queue";
import { accessErrorText } from "@/components/access/errors";
import { ACTION_LABELS, cannotEmpty, columnLevel, grantsMatrix, scopeTarget, toggleAction, withScope, type MatrixRow } from "@/components/access/matrix";
import { useEditQueue } from "@/components/access/use-edit-queue";
import { availablePresets, scopePaths } from "@/components/access/scope-presets";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { purgeViewAsCaches } from "@/components/access/view-as-cache";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { ActionsMatrix } from "./actions-matrix";
import { ColumnGrid } from "./column-grid";
import { ScopeBuilder } from "./scope-builder";
import { useRoles } from "@wb/core/table-grid/use-table-query";
import { sectionTitleClass } from "@wb/ui/lib/typography";

/**
 * The table's Access tab (needs manage_access): the roles x actions matrix with a row scope per granted action, the
 * column levels, and the module defaults each row inherits. Toggles are optimistic (`EditQueue`); a refusal drops the
 * overlay, refetches the server's state and toasts the reason. A scope is only sent from its dialog, and a refused scope keeps its draft.
 */
export function AccessTab({ table, canEdit }: { table: TableDTO; canEdit: boolean }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const access = useQuery({ queryKey: qk.tableAccess(table.id), queryFn: () => platform.get<TableAccessDTO>(`/v1/tables/${table.id}/access`) });
  const roles = useRoles(wsId);
  const attributes = useQuery({ queryKey: qk.attributes(wsId), queryFn: () => platform.get<AttributeDefinitionDTO[]>(`/v1/workspaces/${wsId}/attributes`) });
  const linkIds = [...new Set(table.columns.filter((c) => !c.deletedAt && c.linkTableId && c.linkTableId !== table.id).map((c) => c.linkTableId as string))];
  const linked = useQueries({ queries: linkIds.map((id) => ({ queryKey: qk.table(id), queryFn: () => platform.get<TableDTO>(`/v1/tables/${id}`) })) });
  const targets: Record<string, TableDTO> = { [table.id]: table };
  linkIds.forEach((id, i) => {
    const t = linked[i]?.data;
    if (t) targets[id] = t;
  });

  // Optimistic edits over the server's answer: a grant per role key, a level (null = inherit) per role+column. The
  // server is the truth: a refused change drops the overlay and refetches (see EditQueue), never keeps a refused value.
  const { queue: rowQ, view: rowView } = useEditQueue<TableAccessGrantInput>();
  const { queue: colQ, view: colView } = useEditQueue<AccessLevel | null>();
  const [scoping, setScoping] = React.useState<{ roleKey: string; action: TableAction } | null>(null);
  const [busy, setBusy] = React.useState<ReadonlySet<string>>(new Set());
  // A change of access also makes every cached view-as list of this table wrong: drop them with the access view.
  const refresh = () => {
    purgeViewAsCaches(queryClient, table.id);
    return queryClient.invalidateQueries({ queryKey: qk.tableAccess(table.id) });
  };
  const report = (e: unknown) => toast.error(e instanceof SupersededError ? e.message : accessErrorText(e));

  /** Saves a role's grant. `optimistic`: show it at once (dropped again if refused). Throws the refusal. */
  const saveGrant = (roleKey: string, next: TableAccessGrantInput, optimistic: boolean) =>
    rowQ.run(roleKey, optimistic ? next : undefined, () => platform.put(`/v1/tables/${table.id}/access/${roleKey}`, next), refresh);

  const saveColumn = (row: MatrixRow, columnId: string, level: AccessLevel | null) => {
    const body: ColumnAccessInput[] = [{ columnId, roleKey: row.roleKey, level }];
    return colQ.run(`${row.roleKey}|${columnId}`, level, () => platform.put(`/v1/tables/${table.id}/column-access`, body), refresh, { independent: true }).catch(report);
  };

  const withBusy = async (roleKey: string, fn: () => Promise<unknown>) => {
    setBusy((b) => new Set(b).add(roleKey));
    try {
      await fn();
    } catch (e) {
      report(e);
    } finally {
      setBusy((b) => {
        const n = new Set(b);
        n.delete(roleKey);
        return n;
      });
    }
  };
  // OPEN INTERFACE QUESTION: 02 has no explicit "none" table grant: `actions: []` deletes the grant, so a module
  // default (or the inherited actions) shows through. Such a last-action uncheck is disabled in the matrix instead of
  // pretending to revoke.
  const toggle = (row: MatrixRow, action: TableAction) => {
    if (cannotEmpty(row, action)) return;
    saveGrant(row.roleKey, toggleAction(row, action), true).catch(report);
  };
  const override = (row: MatrixRow) => withBusy(row.roleKey, () => saveGrant(row.roleKey, { actions: row.actions, scopes: row.scopes }, true));
  const reset = (row: MatrixRow) => withBusy(row.roleKey, () => rowQ.run(row.roleKey, undefined, () => platform.del(`/v1/tables/${table.id}/access/${row.roleKey}`), refresh));

  if (access.isPending || roles.isPending) return <p className="text-sm text-muted-foreground">Loading access…</p>;
  if (access.isError) return <p className="text-sm text-destructive">{describeError(access.error).title}</p>;
  if (roles.isError) return <p className="text-sm text-destructive">{describeError(roles.error).title}</p>;

  const dto = access.data;
  const attrs = attributes.data ?? [];
  const rows = grantsMatrix(dto, roles.data).map((r): MatrixRow => {
    const e = rowView.get(r.roleKey);
    return e && !r.locked ? { ...r, actions: e.actions, scopes: e.scopes, inheritedFrom: null, overridesModule: r.overridesModule || r.inheritedFrom === "module" } : r;
  });
  const disabled = !canEdit || !!table.archivedAt;
  const paths = scopePaths(table, attrs, targets);
  const cell = (row: MatrixRow, columnId: string) => {
    const inheritLevel = columnLevel({ columns: [] }, row, columnId, row.roleKey).level;
    const key = `${row.roleKey}|${columnId}`;
    if (colView.has(key)) {
      const v = colView.get(key) ?? null;
      return v === null ? { level: inheritLevel, inherited: true, inheritLevel } : { level: v, inherited: false, inheritLevel };
    }
    return { ...columnLevel(dto, row, columnId, row.roleKey), inheritLevel };
  };
  const columns = table.columns.filter((c) => !c.deletedAt && !c.isSystem);

  return (
    <div className="space-y-6" data-testid="access-tab">
      <section className="space-y-2">
        <h2 className={sectionTitleClass}>What each role can do</h2>
        <p className="text-xs text-muted-foreground">
          Roles without a grant here use their module&apos;s default. Owners and admins always have full access.
        </p>
        <ActionsMatrix rows={rows} roles={roles.data} disabled={disabled} inheritance onToggle={toggle} onScope={(row, action) => setScoping({ roleKey: row.roleKey, action })} busy={busy} onOverride={override} onReset={reset} />
      </section>
      <section className="space-y-2">
        <h2 className={sectionTitleClass}>Column access</h2>
        <p className="text-xs text-muted-foreground">Inherit follows the role&apos;s actions: edit gives edit, view gives read, otherwise hidden.</p>
        <ColumnGrid rows={rows} roles={roles.data} columns={columns} disabled={disabled} cell={cell} onChange={saveColumn} />
      </section>
      {scoping && (
        <ScopeBuilder
          title={`${ACTION_LABELS[scoping.action]} scope for ${scoping.roleKey}`}
          initial={(scopeTarget(rows, scoping.roleKey, scoping.action)?.scopes[scoping.action] ?? null) as JsonLogic | null}
          fields={paths}
          refs={paths.filter((p) => p.path.startsWith("actor."))}
          presets={availablePresets(table, attrs)}
          onSave={async (scope) => {
            // The live row (server state plus pending edits), not the one the dialog opened on.
            const live = scopeTarget(rows, scoping.roleKey, scoping.action);
            if (!live) throw new SupersededError(`${scoping.roleKey} no longer has ${ACTION_LABELS[scoping.action]} access, so the scope was not saved`);
            await saveGrant(scoping.roleKey, withScope(live, scoping.action, scope), false);
            toast.success("Saved");
          }}
          onClose={() => setScoping(null)}
        />
      )}
    </div>
  );
}
