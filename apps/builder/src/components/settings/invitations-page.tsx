"use client";

// Settings > Invitations: pending, expired, accepted and revoked invitations. Resend makes a new link (the server
// stores links hashed) and shows it once, with whether the email went out; nothing about a link is cached.
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Ban, MailIcon, SendIcon } from "lucide-react";
import type { AttributeDefinitionDTO, CreateInvitationResultDTO, InvitationDTO, InvitationState } from "@wb/types";
import { cn } from "@wb/ui/lib/utils";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { ToggleGroup, ToggleGroupItem } from "@wb/ui/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@wb/ui/components/tooltip";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { InviteDialog } from "./invite-dialog";
import { InviteResults } from "./invite-links";
import { AttributeChips, BaseRoleBadge, NoAccess, RoleBadges, SettingsTabs } from "./shared";
import { useLock } from "./use-lock";
import { useMembers, useRoles } from "@wb/core/table-grid/use-table-query";
import { formatInstantDate } from "@wb/core/format";

const STATE_STYLE: Record<InvitationState, string> = {
  pending: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
  expired: "bg-warning-subtle text-warning-foreground",
  accepted: "bg-success-subtle text-success-foreground",
  revoked: "bg-muted text-muted-foreground",
};
type Filter = InvitationState | "all";
const FILTERS: Filter[] = ["pending", "expired", "accepted", "revoked", "all"];
const day = formatInstantDate;

export function InvitationsPage() {
  const platform = usePlatform();
  const { wsId, base, can } = useWorkspace();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const { busy, run } = useLock();
  const allowed = can("invite_members");
  const [filter, setFilter] = React.useState<Filter>("pending");
  // The link of a resend, held here only until the dialog closes.
  const [resent, setResent] = React.useState<CreateInvitationResultDTO | null>(null);

  const invitations = useQuery({ queryKey: qk.invitations(wsId), enabled: allowed, queryFn: () => platform.get<InvitationDTO[]>(`/v1/workspaces/${wsId}/invitations`) });
  const roles = useRoles(wsId, { enabled: allowed });
  const attributes = useQuery({ queryKey: qk.attributes(wsId), enabled: allowed, queryFn: () => platform.get<AttributeDefinitionDTO[]>(`/v1/workspaces/${wsId}/attributes`) });
  // Members give inviter names; a caller who can't list them just sees no name (GET members needs only membership).
  const members = useMembers(wsId, { enabled: allowed });

  const all = invitations.data ?? [];
  const counts = all.reduce<Record<string, number>>((c, i) => ({ ...c, [i.state]: (c[i.state] ?? 0) + 1 }), {});
  const rows = all.filter((i) => filter === "all" || i.state === filter);
  const inviter = (id: string | null) => {
    const m = members.data?.find((x) => x.userId === id);
    return m ? m.fullName || m.email : "-";
  };
  const refresh = () => void queryClient.invalidateQueries({ queryKey: qk.invitations(wsId) });

  const resend = (inv: InvitationDTO) =>
    run(async () => {
      try {
        const r = await platform.post<CreateInvitationResultDTO>(`/v1/workspaces/${wsId}/invitations/${inv.id}/resend`);
        setResent(r);
        refresh();
      } catch (e) {
        toast.error(describeError(e).title);
        refresh();
      }
    });
  const revoke = (inv: InvitationDTO) =>
    run(async () => {
      try {
        await platform.post<InvitationDTO>(`/v1/workspaces/${wsId}/invitations/${inv.id}/revoke`);
        toast.success("Invitation revoked");
      } catch (e) {
        toast.error(describeError(e).title);
      }
      refresh();
    });

  const crumbs = [{ label: "Settings", href: `${base}/settings/invitations` }, { label: "Invitations" }];
  if (!allowed) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <SettingsTabs />
        <NoAccess what="invitations" needs="Invite members" />
      </>
    );
  }

  return (
    <>
      <PageHeader crumbs={crumbs} actions={<InviteDialog defs={attributes.data ?? []} roles={roles.data ?? []} />} />
      <SettingsTabs />
      <div className="flex items-center gap-2 border-b px-4 py-2">
        <ToggleGroup type="single" size="sm" variant="outline" value={filter} onValueChange={(v) => v && setFilter(v as Filter)} aria-label="Filter invitations">
          {FILTERS.map((f) => (
            <ToggleGroupItem key={f} value={f} className="h-7 px-2.5 text-xs capitalize">
              {f}
              {f !== "all" && counts[f] ? <span className="ml-1 tabular-nums text-muted-foreground">{counts[f]}</span> : null}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      {invitations.isPending ? (
        <div className="space-y-2 p-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : invitations.isError ? (
        <EmptyState icon={<MailIcon />} title="Couldn't load invitations" description={describeError(invitations.error).title} />
      ) : rows.length === 0 ? (
        <EmptyState icon={<MailIcon />} title={filter === "all" ? "No invitations yet" : `No ${filter} invitations`} description="Invite people by email; they join when they accept." />
      ) : (
        <Table data-testid="invitations-table">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="pl-4">Email</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Attributes</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Invited by</TableHead>
              <TableHead>Sent</TableHead>
              <TableHead>Expires</TableHead>
              <TableHead className="w-0" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((inv) => {
              const open = inv.state === "pending" || inv.state === "expired";
              return (
                <TableRow key={inv.id} data-testid="invitation-row" data-email={inv.email}>
                  <TableCell className="py-1.5 pl-4 font-medium">{inv.email}</TableCell>
                  <TableCell className="py-1.5">
                    <span className="flex items-center gap-1">
                      <BaseRoleBadge role={inv.role} />
                      {inv.roleKeys.length > 0 && <RoleBadges keys={inv.roleKeys} roles={roles.data} />}
                    </span>
                  </TableCell>
                  <TableCell className="py-1.5" data-testid="invitation-attributes">
                    <AttributeChips attributes={inv.attributes} defs={attributes.data} defsFailed={attributes.isError} />
                  </TableCell>
                  <TableCell className="py-1.5">
                    <Badge variant="outline" data-testid="invitation-state" className={cn("border-transparent capitalize", STATE_STYLE[inv.state])}>
                      {inv.state}
                    </Badge>
                  </TableCell>
                  <TableCell className="py-1.5 text-xs text-muted-foreground">{inviter(inv.invitedBy)}</TableCell>
                  <TableCell className="py-1.5 text-xs text-muted-foreground" suppressHydrationWarning>
                    {day(inv.createdAt)}
                  </TableCell>
                  <TableCell className="py-1.5 text-xs text-muted-foreground" suppressHydrationWarning>
                    {inv.state === "accepted" || inv.state === "revoked" ? "-" : day(inv.expiresAt)}
                  </TableCell>
                  <TableCell className="py-1.5 pr-3">
                    {open && (
                      <div className="flex justify-end gap-1">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button variant="ghost" size="icon-sm" aria-label={`Resend to ${inv.email}`} disabled={busy} onClick={() => void resend(inv)}>
                              <SendIcon />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>Resend (new link, more days)</TooltipContent>
                        </Tooltip>
                        {inv.state === "pending" && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={`Revoke for ${inv.email}`}
                                className="text-destructive hover:text-destructive"
                                disabled={busy}
                                onClick={async () => {
                                  if (await confirm({ title: `Revoke the invitation for ${inv.email}?`, description: "The link stops working.", confirmLabel: "Revoke", destructive: true })) void revoke(inv);
                                }}
                              >
                                <Ban />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>Revoke</TooltipContent>
                          </Tooltip>
                        )}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      <Dialog open={!!resent} onOpenChange={(o) => !o && setResent(null)}>
        <DialogContent className="min-w-0 sm:max-w-lg [&>*]:min-w-0">
          <DialogHeader>
            <DialogTitle>New invitation link</DialogTitle>
            <DialogDescription>The previous link no longer works. This link is shown once.</DialogDescription>
          </DialogHeader>
          {resent && <InviteResults results={[resent]} />}
          <DialogFooter>
            <Button onClick={() => setResent(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
