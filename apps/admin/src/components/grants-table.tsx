"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AccessGrantDTOSchema, type AccessGrantDTO, type PlatformMeDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { usePlatform } from "@wb/core/platform/react";
import { errorMessage } from "@/lib/errors";
import { formatDateTime } from "@/lib/format";
import { ALL, canRevokeGrant, hiddenColumnsLabel } from "@/lib/jobs";
import { usePagedList } from "@/lib/paged";
import { ReasonConfirmDialog } from "./reason-confirm-dialog";

const STATE_VARIANT = { active: "secondary", expired: "outline", revoked: "destructive" } as const;

/** All break-glass grants with a state filter, the hidden-columns state, and Revoke for the holder or `request_break_glass`. */
export function GrantsTable({ me }: { me: PlatformMeDTO }) {
  const client = usePlatform();
  const router = useRouter();
  const qc = useQueryClient();
  const [state, setState] = React.useState<string>(ALL);
  const [revoking, setRevoking] = React.useState<AccessGrantDTO | null>(null);
  const list = usePagedList("/v1/platform/access-grants", state === ALL ? {} : { state }, AccessGrantDTOSchema);

  return (
    <div className="grid gap-3 p-3 sm:p-4">
      <Select value={state} onValueChange={setState}>
        <SelectTrigger className="w-40 pointer-coarse:min-h-11" aria-label="State filter">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>All states</SelectItem>
          <SelectItem value="active">Active</SelectItem>
          <SelectItem value="expired">Expired</SelectItem>
          <SelectItem value="revoked">Revoked</SelectItem>
        </SelectContent>
      </Select>
      {list.error ? <p role="alert" className="text-sm text-destructive">{errorMessage(list.error)}</p> : null}
      {!list.loading && list.items.length === 0 ? (
        <EmptyState title="No grants" description="No break-glass grants match this filter." />
      ) : (
        <Table scrollShadow aria-label="Access grants" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Access grants, scrollable" }}>
          <TableHeader>
            <TableRow>
              <TableHead>Workspace</TableHead>
              <TableHead>Holder</TableHead>
              <TableHead>Reason</TableHead>
              <TableHead>Ticket</TableHead>
              <TableHead>State</TableHead>
              <TableHead>Expires</TableHead>
              <TableHead>Hidden columns</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.items.map((g) => (
              <TableRow key={g.id} data-testid={`grant-${g.id}`} data-state-value={g.state}>
                <TableCell className="font-mono text-xs">{g.workspaceSlug}</TableCell>
                <TableCell>{g.userEmail}</TableCell>
                <TableCell className="max-w-xs whitespace-normal">{g.reason}</TableCell>
                <TableCell>{g.ticket ?? "-"}</TableCell>
                <TableCell>
                  <Badge variant={STATE_VARIANT[g.state]} data-grant-state={g.state}>
                    {g.state}
                  </Badge>
                </TableCell>
                <TableCell>{formatDateTime(g.revokedAt ?? g.expiresAt)}</TableCell>
                <TableCell>
                  <Badge variant="outline" data-hidden-state={g.includeHidden}>
                    {hiddenColumnsLabel(g.includeHidden)}
                  </Badge>
                </TableCell>
                <TableCell className="text-right">
                  {canRevokeGrant(me, g) && (
                    <Button variant="ghost" size="sm" onClick={() => setRevoking(g)}>
                      Revoke
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {list.hasMore && (
        <div>
          <Button variant="outline" size="sm" onClick={list.loadMore} disabled={list.loadingMore}>
            {list.loadingMore ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
      <ReasonConfirmDialog
        open={revoking !== null}
        onOpenChange={(o) => !o && setRevoking(null)}
        title={revoking ? `Revoke access to ${revoking.workspaceSlug}` : "Revoke access"}
        description="The grant ends now. The reason is saved in the audit log."
        confirmLabel="Revoke"
        destructive
        onConfirm={async ({ reason }) => {
          if (!revoking) return;
          await client.post(`/v1/platform/access-grants/${revoking.id}/revoke`, { reason });
          toast.success("Grant revoked");
          await qc.invalidateQueries({ queryKey: ["platform", "/v1/platform/access-grants"] });
          router.refresh();
        }}
      />
    </div>
  );
}
