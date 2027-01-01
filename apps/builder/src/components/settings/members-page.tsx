"use client";

// Settings > Members: the workspace's people with their roles and attributes. Row actions follow `memberActions`
// (the server's anti-escalation rules); every change goes through one lock so two cannot be in flight at once.
import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CrownIcon, KeyRoundIcon, MoreHorizontalIcon, PauseCircleIcon, PencilIcon, PlayCircleIcon, SearchIcon, UserMinusIcon, UsersIcon } from "lucide-react";
import type { AttributeDefinitionDTO, MemberDTO, MemberStatus, WorkspaceDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { Input } from "@wb/ui/components/input";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { UserAvatar } from "@wb/ui/blocks/user-avatar";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { heldMember, memberKey } from "./held";
import { attributeSearchText } from "./attribute-values";
import { useAttributeLabels } from "./use-row-labels";
import { InviteDialog } from "./invite-dialog";
import { MemberDialog } from "./member-dialog";
import { memberActions } from "./member-rules";
import { twoStepCell } from "./mfa-policy-view";
import { AttributeChips, BaseRoleBadge, NoAccess, ReadOnlyBanner, RoleBadges, SettingsTabs, StatusDot } from "./shared";
import { useLock } from "./use-lock";
import { useMembers, useRoles } from "@wb/core/table-grid/use-table-query";
import { tk } from "@wb/core/table-grid/keys";
import { formatInstantDate } from "@wb/core/format";

const ROLE_ORDER: Record<string, number> = { owner: 0, admin: 1, member: 2 };
const nameOf = (m: MemberDTO) => m.fullName || m.email;

export function MembersPage() {
  const platform = usePlatform();
  const { wsId, base, me, can } = useWorkspace();
  const router = useRouter();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const { busy, run } = useLock();
  const canManage = can("manage_members");
  const canInvite = can("invite_members");
  const allowed = canManage || canInvite;
  const [q, setQ] = React.useState("");
  const [editingId, setEditingId] = React.useState<string | null>(null);

  const members = useMembers(wsId, { enabled: allowed });
  const roles = useRoles(wsId, { enabled: allowed });
  const attributes = useQuery({ queryKey: qk.attributes(wsId), enabled: allowed, queryFn: () => platform.get<AttributeDefinitionDTO[]>(`/v1/workspaces/${wsId}/attributes`) });
  const defs = attributes.data ?? [];
  const sourceLabels = useAttributeLabels(attributes.data, (members.data ?? []).map((m) => m.attributes));
  // A held draft for a member who is no longer in the list has nothing to apply to.
  React.useEffect(() => {
    if (!members.data) return;
    const present = new Set(members.data.map((m) => memberKey(wsId, m.userId)));
    for (const k of heldMember.keys()) if (k.startsWith(`${wsId}:`) && !present.has(k)) heldMember.drop(k);
  }, [members.data, wsId]);
  const editing = (editingId && members.data?.find((m) => m.userId === editingId)) || null; // always the fresh row

  const list = [...(members.data ?? [])].sort((a, b) => (ROLE_ORDER[a.role] ?? 3) - (ROLE_ORDER[b.role] ?? 3) || nameOf(a).localeCompare(nameOf(b)));
  const showTwoStep = list.some((m) => m.twoFactorEnabled !== undefined); // the server sends the flag only to callers who manage members
  const needle = q.trim().toLowerCase();
  const rows = needle
    ? list.filter((m) =>
        [nameOf(m), m.email, m.role, ...m.roleKeys.map((k) => roles.data?.find((r) => r.key === k)?.name ?? k), ...Object.entries(m.attributes).map(([k, v]) => attributeSearchText(attributes.data, k, v, sourceLabels[k]))]
          .join(" ")
          .toLowerCase()
          .includes(needle),
      )
    : list;

  const changed = () => void queryClient.invalidateQueries({ queryKey: tk.members(wsId) });
  /** Runs one change under the lock; a refusal is a toast with the catalog text, and the list is refetched. */
  const act = (fn: () => Promise<void>) =>
    run(async () => {
      try {
        await fn();
      } catch (e) {
        toast.error(describeError(e).title);
        changed();
      }
    });

  const setStatus = (m: MemberDTO, status: MemberStatus) =>
    act(async () => {
      await platform.post<MemberDTO>(`/v1/workspaces/${wsId}/members/${m.userId}/status`, { status });
      toast.success(status === "suspended" ? "Member suspended" : "Member reactivated");
      changed();
    });
  const remove = (m: MemberDTO) =>
    act(async () => {
      await platform.del(`/v1/workspaces/${wsId}/members/${m.userId}`);
      if (m.userId === me.userId) {
        router.push("/");
        return;
      }
      toast.success("Member removed");
      changed();
    });
  // No mail on the server: the admin gets a one-time reset link on screen to hand over (NEXT_PUBLIC_AUTH_EMAIL=true turns this off)
  const resetLink = (m: MemberDTO) =>
    act(async () => {
      const { link } = await platform.post<{ link: string }>(`/v1/workspaces/${wsId}/members/${m.userId}/password-reset-link`, {});
      await navigator.clipboard?.writeText(link).catch(() => undefined);
      toast.success(`Reset link for ${nameOf(m)} (copied)`, { description: link, duration: 60_000, closeButton: true });
    });
  const transfer = (m: MemberDTO) =>
    act(async () => {
      await platform.post<WorkspaceDTO>(`/v1/workspaces/${wsId}/transfer-ownership`, { userId: m.userId });
      toast.success("Ownership transferred. You're now an admin.");
      changed();
      void queryClient.invalidateQueries({ queryKey: qk.workspace(wsId) });
      router.refresh(); // the layout's MeDTO carries the caller's role
    });

  const crumbs = [{ label: "Settings", href: `${base}/settings/members` }, { label: "Members" }];
  if (!allowed) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <SettingsTabs />
        <NoAccess what="members" needs="Manage members or Invite members" />
      </>
    );
  }

  return (
    <>
      <PageHeader crumbs={crumbs} actions={canInvite && <InviteDialog defs={defs} roles={roles.data ?? []} />}>
        {members.data && (
          <Badge variant="secondary" className="rounded-sm px-1.5 font-normal tabular-nums">
            {members.data.length}
          </Badge>
        )}
      </PageHeader>
      <SettingsTabs />
      {!canManage && <ReadOnlyBanner>Read-only: changing members needs the Manage members permission.</ReadOnlyBanner>}
      <div className="flex items-center gap-2 border-b px-4 py-2">
        <div className="relative w-72 max-w-full">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, email, role, attribute" aria-label="Search members" className="h-7 pl-7 text-xs md:text-xs" />
        </div>
      </div>
      {members.isPending ? (
        <div className="space-y-2 p-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : members.isError ? (
        <EmptyState icon={<UsersIcon />} title="Couldn't load members" description={describeError(members.error).title} />
      ) : rows.length === 0 ? (
        <EmptyState icon={<UsersIcon />} title={q ? "No one matches" : "No members yet"} />
      ) : (
        <Table scrollShadow stickyFirstColumn className="min-w-[56rem]" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Members" }} data-testid="members-table">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="pl-4">Member</TableHead>
              <TableHead>Base role</TableHead>
              <TableHead>Custom roles</TableHead>
              <TableHead>Attributes</TableHead>
              <TableHead>Status</TableHead>
              {showTwoStep && <TableHead>Two-step</TableHead>}
              <TableHead>Joined</TableHead>
              <TableHead className="w-10" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((m) => {
              const self = m.userId === me.userId;
              const a = memberActions(me, m);
              const hasMenu = a.editRoles || a.remove || a.transfer;
              return (
                <TableRow key={m.userId} data-testid="member-row" data-email={m.email} className={m.status === "suspended" ? "opacity-60" : undefined}>
                  <TableCell className="max-w-72 py-1.5 pl-4">
                    <div className="flex items-center gap-2">
                      <UserAvatar user={{ id: m.userId, full_name: m.fullName, email: m.email, avatar_url: m.avatarUrl }} size={26} />
                      <div className="min-w-0">
                        <p className="truncate font-medium">
                          {nameOf(m)}
                          {self && <span className="ml-1 text-xs font-normal text-muted-foreground">(you)</span>}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">{m.email}</p>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="py-1.5">
                    <BaseRoleBadge role={m.role} />
                  </TableCell>
                  <TableCell className="py-1.5">
                    <RoleBadges keys={m.roleKeys} roles={roles.data} />
                  </TableCell>
                  <TableCell className="py-1.5">
                    <AttributeChips attributes={m.attributes} defs={attributes.data} defsFailed={attributes.isError} />
                  </TableCell>
                  <TableCell className="py-1.5 whitespace-nowrap" data-testid="member-status">
                    <StatusDot status={m.status} />
                  </TableCell>
                  {showTwoStep && (
                    <TableCell className="py-1.5 text-xs text-muted-foreground" data-testid="member-two-step">
                      {twoStepCell(m.twoFactorEnabled)}
                    </TableCell>
                  )}
                  <TableCell className="py-1.5 text-xs whitespace-nowrap text-muted-foreground" suppressHydrationWarning>
                    {formatInstantDate(m.joinedAt)}
                  </TableCell>
                  <TableCell className="py-1.5 pr-3 text-right">
                    {hasMenu && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${nameOf(m)}`} disabled={busy}>
                            <MoreHorizontalIcon />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-52">
                          {a.editRoles && (
                            <DropdownMenuItem onSelect={() => setEditingId(m.userId)}>
                              <PencilIcon />
                              Edit roles &amp; attributes
                            </DropdownMenuItem>
                          )}
                          {a.suspend && !self && process.env.NEXT_PUBLIC_AUTH_EMAIL !== "true" && (
                            <DropdownMenuItem onSelect={() => void resetLink(m)}>
                              <KeyRoundIcon />
                              Password reset link
                            </DropdownMenuItem>
                          )}
                          {a.suspend &&
                            (m.status === "active" ? (
                              <DropdownMenuItem
                                onSelect={async () => {
                                  if (await confirm({ title: `Suspend ${nameOf(m)}?`, description: "They keep their membership but lose access until reactivated.", confirmLabel: "Suspend", destructive: true })) void setStatus(m, "suspended");
                                }}
                              >
                                <PauseCircleIcon />
                                Suspend
                              </DropdownMenuItem>
                            ) : (
                              <DropdownMenuItem onSelect={() => void setStatus(m, "active")}>
                                <PlayCircleIcon />
                                Reactivate
                              </DropdownMenuItem>
                            ))}
                          {a.transfer && (
                            <DropdownMenuItem
                              onSelect={async () => {
                                if (await confirm({ title: `Make ${nameOf(m)} the owner?`, description: "You become an admin. Only the new owner can undo this.", confirmLabel: "Transfer ownership", destructive: true })) void transfer(m);
                              }}
                            >
                              <CrownIcon />
                              Transfer ownership
                            </DropdownMenuItem>
                          )}
                          {a.remove && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                variant="destructive"
                                onSelect={async () => {
                                  if (
                                    await confirm({
                                      title: self ? "Leave this workspace?" : `Remove ${nameOf(m)}?`,
                                      description: self ? "You lose access right away." : "They lose access right away. Their records and history stay.",
                                      confirmLabel: self ? "Leave" : "Remove",
                                      destructive: true,
                                    })
                                  )
                                    void remove(m);
                                }}
                              >
                                <UserMinusIcon />
                                {self ? "Leave workspace" : "Remove"}
                              </DropdownMenuItem>
                            </>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      <MemberDialog member={editing} data={roles.isError || attributes.isError ? "error" : roles.isSuccess && attributes.isSuccess ? "ready" : "loading"} onClose={() => setEditingId(null)} roles={roles.data ?? []} defs={defs} />
    </>
  );
}
