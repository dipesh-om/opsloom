"use client";

// Settings > Roles: every role as a column of one permission matrix. Owner and admin are full and locked; a toggle is
// optimistic and goes through one EditQueue key per role, so a refusal (not_grantable, unknown_permission) reverts the
// cell, refetches the roles and says why. Role names, keys and descriptions are rendered as React text.
import * as React from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { KeyRoundIcon, MoreHorizontalIcon, PencilIcon, PlusIcon, ShieldIcon, Trash2Icon } from "lucide-react";
import type { PermissionInfoDTO, RoleDTO } from "@wb/types";
import { cn } from "@wb/ui/lib/utils";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { Input } from "@wb/ui/components/input";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Textarea } from "@wb/ui/components/textarea";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { SupersededError } from "@/components/access/edit-queue";
import { useEditQueue } from "@/components/access/use-edit-queue";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import type { PermissionKey } from "@wb/core/permissions";
import { heldRole } from "./held";
import { canTouchRole, locksOutCaller, newKeyError, permissionMatrix, permissionsFromQuery, rebaseFields, withPermission } from "./permission-matrix";
import { NoAccess, ReadOnlyBanner, SettingsTabs } from "./shared";
import { useLock } from "./use-lock";
import { tk } from "@wb/core/table-grid/keys";
import { useRoles } from "@wb/core/table-grid/use-table-query";
import { eyebrowClass } from "@wb/ui/lib/typography";

const ROLE_IN_USE = "A published workflow or a running run still uses this role in a transition.";

/** The reason text for a refused role change: the catalog title plus the permissions the server named. */
function refusal(e: unknown): string {
  if (asPlatformError(e)?.code === "role_in_use") return ROLE_IN_USE;
  const title = describeError(e).title;
  const details = asPlatformError(e)?.details as { missing?: unknown; permissions?: unknown } | undefined;
  const named = details?.missing ?? details?.permissions;
  return Array.isArray(named) && named.length > 0 ? `${title}: ${named.filter((x) => typeof x === "string").join(", ")}` : title;
}

/** What the lock-out confirm says: only manage_roles costs the caller the ability to change roles; others name the permission. */
function lockOutCopy(roleName: string, label: string, key: PermissionKey): string {
  return key === "manage_roles"
    ? `You hold "${label}" only through the ${roleName} role. Removing it means you can no longer change roles.`
    : `You hold "${label}" only through the ${roleName} role. Removing it means you lose that permission.`;
}

export function RolesPage() {
  const platform = usePlatform();
  const { wsId, base, me, can } = useWorkspace();
  const queryClient = useQueryClient();
  const router = useRouter();
  const confirm = useConfirm();
  const { busy, run } = useLock();
  const allowed = can("manage_roles");
  const { queue, view } = useEditQueue<PermissionKey[]>();
  const [dialog, setDialog] = React.useState<{ key: string | null } | null>(null);
  const focus = permissionsFromQuery(useSearchParams().getAll("permission"));
  const [showAll, setShowAll] = React.useState(false);
  const [deleting, setDeleting] = React.useState<string | null>(null);

  const catalog = useQuery({ queryKey: qk.permissions(), enabled: allowed, staleTime: 5 * 60_000, queryFn: () => platform.get<PermissionInfoDTO[]>("/v1/permissions") });
  const fetchRoles = () => platform.get<RoleDTO[]>(`/v1/workspaces/${wsId}/roles`);
  const roles = useRoles(wsId, { enabled: allowed });

  // An edit dialog whose role was deleted (here or by another admin) closes; it never turns into "New role" for that key.
  const editingKey = dialog?.key ?? null;
  const gone = editingKey !== null && roles.isSuccess && !roles.data.some((r) => r.key === editingKey);
  React.useEffect(() => {
    if (!gone) return;
    heldRole.drop(`${wsId}:role:${editingKey}`);
    queueMicrotask(() => setDialog(null)); // not synchronously: the dialog is already hidden while `gone`
    toast.info("That role no longer exists", { id: "role-gone" });
  }, [gone, wsId, editingKey]);

  const crumbs = [{ label: "Settings", href: `${base}/settings/roles` }, { label: "Roles" }];
  if (!allowed) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <SettingsTabs />
        <NoAccess what="roles" needs="Manage roles" />
      </>
    );
  }

  const list = [...(roles.data ?? [])].sort((a, b) => a.position - b.position);
  // A pending toggle shows at once; a role whose overlay is set is drawn with it.
  const shown = list.map((r) => (view.has(r.key) ? { ...r, permissions: view.get(r.key)! } : r));
  const focusing = focus.length > 0 && !showAll;
  const everyGroup = catalog.data ? permissionMatrix(catalog.data, shown, me) : [];
  const groups = everyGroup
    .map((g) => ({ ...g, rows: focusing ? g.rows.filter((r) => focus.includes(r.key)) : g.rows }))
    .filter((g) => g.rows.length > 0);
  const shownRows = groups.reduce((n, g) => n + g.rows.length, 0);
  const canEditAny = everyGroup.some((g) => g.rows.some((r) => r.cells.some((c) => c.editable)));

  const refresh = async (roleKey?: string) => {
    await Promise.all([queryClient.invalidateQueries({ queryKey: tk.roles(wsId) }), queryClient.invalidateQueries({ queryKey: qk.auditAll(wsId) })]);
    if (roleKey && me.roles.includes(roleKey)) router.refresh(); // the layout's MeDTO carries the caller's permissions
  };
  /**
   * One role write, inside the role's queue: read the role fresh, let `change` say what to put on top of it, then PUT.
   * Another admin's edits since our last fetch are therefore never overwritten, and the answer refreshes the cache so a
   * failed refetch afterwards cannot leave a stale base behind.
   */
  const write = (roleKey: string, value: PermissionKey[] | undefined, change: (fresh: RoleDTO) => { name: string; description: string | null; permissions: PermissionKey[] }) =>
    queue.run(
      roleKey,
      value,
      async () => {
        const fresh = (await fetchRoles()).find((r) => r.key === roleKey);
        if (!fresh) throw new Error("That role no longer exists");
        const saved = await platform.put<RoleDTO>(`/v1/workspaces/${wsId}/roles/${roleKey}`, change(fresh));
        queryClient.setQueryData<RoleDTO[]>(tk.roles(wsId), (old) => old?.map((r) => (r.key === roleKey ? saved : r)));
      },
      () => refresh(roleKey),
      { independent: value === undefined },
    );
  const toggle = async (role: RoleDTO, key: PermissionKey, on: boolean) => {
    if (deleting === role.key) return;
    if (!on && locksOutCaller(me, list, role.key, key)) {
      const ok = await confirm({
        title: "Remove your own access?",
        description: lockOutCopy(role.name, catalog.data?.find((p) => p.key === key)?.label ?? key, key),
        confirmLabel: "Remove it",
        destructive: true,
      });
      if (!ok) return;
    }
    const next = withPermission(role.permissions, key, on);
    return write(role.key, next, (fresh) => ({ name: fresh.name, description: fresh.description, permissions: withPermission(fresh.permissions, key, on) })).catch((e: unknown) =>
      toast.error(e instanceof SupersededError ? e.message : refusal(e)),
    );
  };
  const saveDetails = (roleKey: string, name: string, description: string | null) => write(roleKey, undefined, (fresh) => ({ name, description, permissions: fresh.permissions }));
  const create = async (draft: { key: string; name: string; description: string | null }): Promise<string | undefined> => {
    // The list may have moved since the page loaded: check the fresh one so a create never overwrites an existing key.
    // This only narrows the race, it does not close it: PUT is an upsert, so a role created by another admin between
    // this check and the PUT is still overwritten until the server offers a create-only write.
    const taken = (await fetchRoles()).map((r) => r.key);
    const err = newKeyError(draft.key, taken);
    if (err) return err;
    await platform.put<RoleDTO>(`/v1/workspaces/${wsId}/roles/${draft.key}`, { name: draft.name, description: draft.description, permissions: [] });
    return undefined;
  };
  const remove = (role: RoleDTO) =>
    run(async () => {
      setDeleting(role.key);
      try {
        // Through the role's queue, after any toggle or details save already queued: PUT is an upsert, so a write that
        // ran after the DELETE would recreate the role. Queued writes read the role fresh and fail once it is gone.
        await queue.run(
          role.key,
          undefined,
          () => platform.del(`/v1/workspaces/${wsId}/roles/${role.key}`),
          () => refresh(role.key),
          { independent: true },
        );
        toast.success("Role deleted");
        void queryClient.invalidateQueries({ queryKey: tk.members(wsId) });
        void queryClient.invalidateQueries({ queryKey: qk.workspace(wsId) }); // default_role_keys
      } catch (e) {
        toast.error(e instanceof SupersededError ? e.message : refusal(e));
        await refresh(role.key);
      } finally {
        setDeleting(null);
      }
    });

  return (
    <>
      <PageHeader
        crumbs={crumbs}
        actions={
          <Button size="sm" disabled={!roles.isSuccess || busy} onClick={() => setDialog({ key: null })}>
            <PlusIcon />
            New role
          </Button>
        }
      />
      <SettingsTabs />
      {roles.isRefetchError && (
        <ReadOnlyBanner>
          {"Couldn't refresh the roles, so what you see may be out of date."}
          <Button variant="link" size="xs" className="h-auto p-0 text-xs" onClick={() => void roles.refetch()}>
            Retry
          </Button>
        </ReadOnlyBanner>
      )}
      {!canEditAny && catalog.isSuccess && roles.isSuccess && <ReadOnlyBanner>You can only change permissions you hold yourself, on roles that hold nothing beyond them.</ReadOnlyBanner>}
      {focus.length > 0 && (
        <div className="flex items-center gap-2 border-b bg-muted/50 px-4 py-1.5 text-xs text-muted-foreground" data-testid="permission-focus">
          {focusing ? `Showing ${shownRows} permission${shownRows === 1 ? "" : "s"} from the link.` : "Showing every permission."}
          <Button variant="link" size="xs" className="h-auto p-0 text-xs" onClick={() => setShowAll((v) => !v)}>
            {focusing ? "Show all" : "Show only the linked ones"}
          </Button>
        </div>
      )}
      {catalog.isPending || roles.isPending ? (
        <div className="space-y-2 p-4">
          {[0, 1, 2, 3, 4].map((i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : catalog.isError || roles.isError ? (
        <EmptyState icon={<KeyRoundIcon />} title="Couldn't load roles" description={describeError(catalog.error ?? roles.error).title} />
      ) : (
        <div className="max-h-[calc(100dvh-14rem)] min-h-64 overflow-auto">
          <table className="w-full min-w-max border-collapse text-sm" data-testid="permission-matrix">
            <thead>
              <tr className="border-b">
                <th className="sticky top-0 left-0 z-30 min-w-64 bg-background shadow-[inset_0_-1px_0_var(--border)] py-2 pl-4 text-left text-xs font-medium whitespace-nowrap text-muted-foreground">Permission</th>
                {shown.map((r) => (
                  <th key={r.key} scope="col" className="sticky top-0 z-20 w-36 min-w-36 max-w-36 bg-background shadow-[inset_0_-1px_0_var(--border)] px-2 py-2 text-left align-top" data-testid="role-column" data-role={r.key}>
                    <div className="flex items-start gap-1">
                      <div className="min-w-0">
                        <p className="flex items-center gap-1 text-xs font-medium" title={r.name}>
                          {r.isSystem ? <ShieldIcon className="size-3 shrink-0 text-muted-foreground" /> : <KeyRoundIcon className="size-3 shrink-0 text-muted-foreground" />}
                          <span className="truncate">{r.name}</span>
                        </p>
                        <code title={r.key} className="block truncate text-[10px] font-normal text-muted-foreground">{r.key}</code>
                      </div>
                      {!r.isSystem && canTouchRole(r, me) && (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon-xs" className="shrink-0" aria-label={`Actions for ${r.name}`} disabled={busy || deleting !== null}>
                              <MoreHorizontalIcon />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onSelect={() => setDialog({ key: r.key })}>
                              <PencilIcon />
                              Edit details
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              variant="destructive"
                              onSelect={async () => {
                                if (
                                  await confirm({
                                    title: `Delete the ${r.name} role?`,
                                    description: "It is removed from members, invitations and its access grants. A role a published workflow or a running run can still use can't be deleted.",
                                    confirmLabel: "Delete role",
                                    destructive: true,
                                  })
                                )
                                  void remove(r);
                              }}
                            >
                              <Trash2Icon />
                              Delete
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <React.Fragment key={g.group}>
                  <tr className="bg-muted/40">
                    {/* The label sits in the first column (sticky, so it stays in view when the matrix scrolls); the band continues in a plain cell. */}
                    <th scope="rowgroup" className={cn(eyebrowClass, "sticky left-0 z-10 bg-muted py-1.5 pl-4 text-left")}>
                      {g.group}
                    </th>
                    <td colSpan={shown.length} />
                  </tr>
                  {g.rows.map((row) => (
                    <tr key={row.key} className={cn("border-b", focus.includes(row.key) && "bg-warning-subtle")} data-testid="permission-row" data-permission={row.key}>
                      <th scope="row" className={cn("sticky left-0 z-10 py-1.5 pl-4 text-left font-normal", focus.includes(row.key) ? "bg-warning-subtle" : "bg-background")}>
                        <p className="text-sm">{row.label}</p>
                        <p className="max-w-64 text-xs text-muted-foreground">{row.description}</p>
                      </th>
                      {row.cells.map((c) => {
                        const role = shown.find((r) => r.key === c.roleKey)!;
                        return (
                          <td key={c.roleKey} className="px-2 py-1.5">
                            <Checkbox
                              checked={c.checked}
                              disabled={!c.editable || deleting === c.roleKey}
                              data-testid={`perm-${c.roleKey}-${row.key}`}
                              aria-label={`${role.name}: ${row.label}`}
                              onCheckedChange={(v) => void toggle(role, row.key, v === true)}
                            />
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {dialog && (dialog.key === null || (roles.isSuccess && !gone)) && (
        <RoleDialog
          role={dialog.key === null ? null : (list.find((r) => r.key === dialog.key) ?? null)}
          taken={list.map((r) => r.key)}
          locked={dialog.key !== null && deleting === dialog.key}
          create={create}
          saveDetails={saveDetails}
          onClose={() => setDialog(null)}
          onSaved={() => refresh()}
        />
      )}
    </>
  );
}

const keyFromName = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .replace(/_+$/, "")
    .slice(0, 41);

type RoleFields = { key: string; name: string; description: string };

/** Create a role (key, name, description; permissions are ticked in the matrix afterwards) or edit a custom role's details. */
function RoleDialog({
  role,
  taken,
  locked,
  create,
  saveDetails,
  onClose,
  onSaved,
}: {
  role: RoleDTO | null;
  taken: string[];
  locked: boolean;
  create: (draft: { key: string; name: string; description: string | null }) => Promise<string | undefined>;
  saveDetails: (roleKey: string, name: string, description: string | null) => Promise<void>;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { wsId } = useWorkspace();
  const { busy: sending, run } = useLock();
  const busy = sending || locked;
  const hkey = `${wsId}:role:${role?.key ?? "new"}`;
  const fresh: RoleFields = { key: role?.key ?? "", name: role?.name ?? "", description: role?.description ?? "" };
  // A restored draft follows what was saved meanwhile: fields the user did not touch come from the server.
  const [state, setState] = React.useState<{ base: RoleFields; draft: RoleFields }>(() => {
    const held = heldRole.get(hkey);
    return held ? { base: fresh, draft: rebaseFields(held.base, held.draft, fresh) } : { base: fresh, draft: fresh };
  });
  const { base, draft } = state;
  if (JSON.stringify(state.base) !== JSON.stringify(fresh)) setState({ base: fresh, draft: rebaseFields(state.base, state.draft, fresh) }); // re-seed during render
  const setDraft = (f: (d: RoleFields) => RoleFields) => setState((st) => ({ ...st, draft: f(st.draft) }));
  const [keyTouched, setKeyTouched] = React.useState(() => !!heldRole.get(hkey)?.draft.key);
  const [error, setError] = React.useState<string | null>(null);
  const dirty = draft.key !== base.key || draft.name !== base.name || draft.description !== base.description;
  React.useEffect(() => {
    heldRole.hold(hkey, dirty, { base, draft });
  }, [hkey, dirty, base, draft]);
  const errors = {
    name: draft.name.trim() ? undefined : "Required",
    key: role ? undefined : newKeyError(draft.key, taken),
  };
  const submit = () =>
    run(async () => {
      if (errors.name || errors.key) return;
      setError(null);
      const description = draft.description.trim() || null;
      try {
        if (role) await saveDetails(role.key, draft.name.trim(), description);
        else {
          const clash = await create({ key: draft.key, name: draft.name.trim(), description });
          if (clash) {
            setError(clash);
            return;
          }
        }
      } catch (e) {
        setError(e instanceof SupersededError ? e.message : refusal(e));
        return;
      }
      heldRole.drop(hkey);
      toast.success(role ? "Role saved" : "Role created");
      await onSaved();
      onClose();
    });

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="role-dialog">
        <DialogHeader>
          <DialogTitle>{role ? `Edit ${role.name}` : "New role"}</DialogTitle>
          <DialogDescription>{role ? "Tick its permissions in the matrix." : "Create the role, then tick its permissions in the matrix."}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field label="Name" htmlFor="role-name" error={dirty ? errors.name : undefined}>
            <Input
              id="role-name"
              disabled={locked}
              value={draft.name}
              onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value, key: role || keyTouched ? d.key : keyFromName(e.target.value) }))}
            />
          </Field>
          <Field label="Key" htmlFor="role-key" error={dirty ? errors.key : undefined} help={role ? undefined : "Used in transitions and access rules. Can't change later."}>
            <Input
              id="role-key"
              className="font-mono text-xs md:text-xs"
              value={draft.key}
              disabled={!!role || locked}
              onChange={(e) => {
                setKeyTouched(true);
                setDraft((d) => ({ ...d, key: e.target.value }));
              }}
            />
          </Field>
          <Field label="Description" htmlFor="role-description">
            <Textarea id="role-description" rows={2} disabled={locked} value={draft.description} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} />
          </Field>
          {error && (
            <p role="alert" className="text-xs text-destructive" data-testid="role-error">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                heldRole.drop(hkey);
                onClose();
              }}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy || !dirty || !!errors.name || !!errors.key}>
              {role ? "Save" : "Create role"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
