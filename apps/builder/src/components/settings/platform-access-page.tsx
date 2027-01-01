"use client";

// Settings > Platform access: the platform administrators' break-glass grants on this workspace, so the workspace can
// see them. Revoke: owner or Manage workspace. A hidden-columns request is decided (Approve / Refuse / Withdraw) by the
// workspace OWNER only, with a reason for refuse and withdraw. Pending requests are pinned at the top. Everything that
// came over the wire (emails, reasons, tickets) is rendered as React text.
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ShieldAlertIcon } from "lucide-react";
import type { AccessGrantDTO, HiddenColumnsDecisionRequest, IncludeHiddenState, Page } from "@wb/types";
import { cn } from "@wb/ui/lib/utils";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { Textarea } from "@wb/ui/components/textarea";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { RelTime } from "@/components/runs/rel-time";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { canRevokeGrant, hiddenColumnActions, orderGrants, type HiddenColumnAction } from "@/lib/platform-access-rules";
import { useWorkspace } from "@/lib/workspace";
import { NoAccess, SettingsTabs } from "./shared";
import { useLock } from "./use-lock";

const STATE_STYLE: Record<AccessGrantDTO["state"], string> = {
  active: "bg-warning-subtle text-warning-foreground",
  expired: "bg-muted text-muted-foreground",
  revoked: "bg-muted text-muted-foreground",
};

const HIDDEN_LABEL: Record<IncludeHiddenState, string> = {
  none: "Not requested",
  pending: "Requested",
  approved: "Included",
  refused: "Not included",
};
const HIDDEN_STYLE: Record<IncludeHiddenState, string> = {
  none: "bg-muted text-muted-foreground",
  pending: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
  approved: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  refused: "bg-muted text-muted-foreground",
};

const ACTION_LABEL: Record<HiddenColumnAction, string> = { approve: "Approve", refuse: "Refuse", withdraw: "Withdraw" };

type Pending = { grant: AccessGrantDTO; kind: "revoke" | "refuse" | "withdraw" };

export function PlatformAccessPage() {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId, base, can, me } = useWorkspace();
  const allowed = can("view_audit");
  const { busy, run } = useLock();
  const [dialog, setDialog] = React.useState<Pending | null>(null);
  const [reason, setReason] = React.useState("");

  const key = ["platformAccess", wsId] as const;
  const grants = useQuery({
    queryKey: key,
    enabled: allowed,
    queryFn: () => platform.get<Page<AccessGrantDTO>>(`/v1/workspaces/${wsId}/platform-access`, { limit: 100 }),
    refetchInterval: 15_000,
  });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: key });
  const path = (g: AccessGrantDTO) => `/v1/workspaces/${wsId}/platform-access/${g.id}`;

  const decide = (g: AccessGrantDTO, body: HiddenColumnsDecisionRequest, done: string) =>
    run(async () => {
      try {
        await platform.post(`${path(g)}/hidden-columns`, body);
        toast.success(done);
        setDialog(null);
      } catch (e) {
        toast.error(describeError(e).title);
      } finally {
        refresh();
      }
    });

  const revoke = (g: AccessGrantDTO, why: string) =>
    run(async () => {
      try {
        await platform.post(`${path(g)}/revoke`, why.trim() ? { reason: why.trim() } : {});
        toast.success("Platform access revoked");
        setDialog(null);
      } catch (e) {
        toast.error(describeError(e).title);
      } finally {
        refresh();
      }
    });

  const crumbs = [{ label: "Settings", href: `${base}/settings/audit` }, { label: "Platform access" }];
  if (!allowed) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <SettingsTabs />
        <NoAccess what="platform access" needs="View audit log" />
      </>
    );
  }

  const rows = orderGrants(grants.data?.items ?? []);
  const open = (d: Pending) => {
    setReason("");
    setDialog(d);
  };
  const needsReason = dialog?.kind === "refuse" || dialog?.kind === "withdraw";
  const submit = () => {
    if (!dialog) return;
    if (dialog.kind === "revoke") void revoke(dialog.grant, reason);
    else void decide(dialog.grant, { decision: dialog.kind, reason: reason.trim() }, dialog.kind === "refuse" ? "Hidden columns refused" : "Hidden columns withdrawn");
  };

  return (
    <>
      <PageHeader crumbs={crumbs} />
      <SettingsTabs />
      <p className="border-b bg-muted/50 px-4 py-1.5 text-xs text-muted-foreground">
        Platform administrators can open this workspace read-only for a limited time, with a reason. Every grant is listed here and in the audit log.
        {me.role !== "owner" && " Only the workspace owner can approve access to hidden columns."}
      </p>
      {grants.isPending ? (
        <div className="space-y-2 p-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : grants.isError ? (
        <EmptyState icon={<ShieldAlertIcon />} title="Couldn't load platform access" description={describeError(grants.error).title} />
      ) : rows.length === 0 ? (
        <EmptyState icon={<ShieldAlertIcon />} title="No platform access" description="Nobody from the platform team has opened this workspace." />
      ) : (
        <Table className="table-fixed" data-testid="platform-access-table">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-56 pl-4">Administrator</TableHead>
              <TableHead>Reason</TableHead>
              <TableHead className="w-40">Granted</TableHead>
              <TableHead className="w-44">Access</TableHead>
              <TableHead className="w-72">Hidden columns</TableHead>
              <TableHead className="w-28 pr-4" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((g) => {
              const actions = hiddenColumnActions(me, g);
              const pending = g.state === "active" && g.includeHidden === "pending";
              return (
                <TableRow key={g.id} data-testid="platform-access-row" data-state={g.state} data-hidden-state={g.includeHidden} className={cn(pending && "bg-sky-50/60 dark:bg-sky-950/20")}>
                  <TableCell className="truncate py-2 pl-4 text-sm">{g.userEmail}</TableCell>
                  <TableCell className="py-2 text-xs whitespace-normal">
                    <span>{g.reason}</span>
                    {g.ticket && <span className="ml-1 font-mono text-muted-foreground">{g.ticket}</span>}
                  </TableCell>
                  <TableCell className="py-2 text-xs text-muted-foreground" suppressHydrationWarning>
                    <RelTime iso={g.createdAt} />
                  </TableCell>
                  <TableCell className="py-2 text-xs">
                    <Badge variant="outline" className={cn("border-transparent font-normal capitalize", STATE_STYLE[g.state])} data-testid="grant-state">
                      {g.state}
                    </Badge>
                    <span className="ml-1.5 text-muted-foreground" suppressHydrationWarning>
                      {g.state === "revoked" && g.revokedAt ? <RelTime iso={g.revokedAt} /> : `until ${new Date(g.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`}
                    </span>
                  </TableCell>
                  <TableCell className="py-2 text-xs whitespace-normal">
                    <Badge variant="outline" className={cn("border-transparent font-normal", HIDDEN_STYLE[g.includeHidden])} data-testid="hidden-state">
                      {HIDDEN_LABEL[g.includeHidden]}
                    </Badge>
                    {g.includeHiddenReason && <span className="ml-1.5 text-muted-foreground">{g.includeHiddenReason}</span>}
                    {actions.length > 0 && (
                      <span className="mt-1.5 flex gap-1.5">
                        {actions.map((a) => (
                          <Button
                            key={a}
                            size="xs"
                            variant={a === "approve" ? "default" : "outline"}
                            disabled={busy}
                            data-testid={`hidden-${a}`}
                            onClick={() => (a === "approve" ? void decide(g, { decision: "approve" }, "Hidden columns approved") : open({ grant: g, kind: a }))}
                          >
                            {ACTION_LABEL[a]}
                          </Button>
                        ))}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="py-2 pr-4 text-right">
                    {canRevokeGrant(me, g) && (
                      <Button size="xs" variant="outline" disabled={busy} data-testid="revoke-grant" onClick={() => open({ grant: g, kind: "revoke" })}>
                        Revoke
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      <Dialog open={!!dialog} onOpenChange={(o) => !o && setDialog(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {dialog?.kind === "revoke" ? "Revoke platform access" : dialog?.kind === "refuse" ? "Refuse hidden columns" : "Withdraw hidden columns"}
            </DialogTitle>
            <DialogDescription>
              {dialog?.kind === "revoke"
                ? `${dialog.grant.userEmail} loses access on their next request.`
                : dialog?.kind === "refuse"
                  ? `${dialog?.grant.userEmail} keeps read-only access without hidden columns. They can't ask again for this grant.`
                  : `${dialog?.grant.userEmail} stops seeing hidden columns on their next request. They can't ask again for this grant.`}
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={500}
            placeholder={needsReason ? "Reason (required, shown in the audit log)" : "Reason (optional)"}
            aria-label="Reason"
            data-testid="decision-reason"
          />
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setDialog(null)}>
              Cancel
            </Button>
            <Button size="sm" variant={dialog?.kind === "revoke" ? "destructive" : "default"} disabled={busy || (needsReason && reason.trim().length === 0)} data-testid="decision-submit" onClick={submit}>
              {dialog?.kind === "revoke" ? "Revoke" : dialog ? ACTION_LABEL[dialog.kind] : ""}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
