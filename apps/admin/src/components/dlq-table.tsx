"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { PlatformDeadLetterDTOSchema, type PlatformDeadLetterDTO, type PlatformMeDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { usePlatform } from "@wb/core/platform/react";
import { errorMessage } from "@/lib/errors";
import { formatDateTime } from "@/lib/format";
import { canManageJobs, dlqFiltersToQuery } from "@/lib/jobs";
import { usePagedList } from "@/lib/paged";
import { ReasonConfirmDialog } from "./reason-confirm-dialog";

type Action = { kind: "replay" | "discard"; row: PlatformDeadLetterDTO };

/** Dead letters of one dead-letter queue, with a workspace filter. Replay and discard need `manage_platform_jobs` and a reason. */
export function DlqTable({ me, queue }: { me: PlatformMeDTO; queue: "wb_dlq" | "inflow_dlq" }) {
  const client = usePlatform();
  const router = useRouter();
  const qc = useQueryClient();
  const canManage = canManageJobs(me);
  const [workspace, setWorkspace] = React.useState("");
  const [debounced, setDebounced] = React.useState("");
  React.useEffect(() => {
    const t = setTimeout(() => setDebounced(workspace), 300);
    return () => clearTimeout(t);
  }, [workspace]);
  const [action, setAction] = React.useState<Action | null>(null);
  const list = usePagedList(`/v1/platform/dlq/${queue}`, dlqFiltersToQuery({ workspace: debounced }), PlatformDeadLetterDTOSchema);

  return (
    <div className="grid gap-3">
      <Input aria-label="Workspace id" className="w-64 pointer-coarse:min-h-11" placeholder="Workspace id" value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
      {list.error ? <p role="alert" className="text-sm text-destructive">{errorMessage(list.error)}</p> : null}
      {!list.loading && list.items.length === 0 ? (
        <EmptyState title="No dead letters" description={`${queue} is empty for these filters.`} />
      ) : (
        <Table scrollShadow aria-label={`Dead letters in ${queue}`} containerProps={{ role: "region", tabIndex: 0, "aria-label": `Dead letters in ${queue}, scrollable` }}>
          <TableHeader>
            <TableRow>
              <TableHead>Workspace</TableHead>
              <TableHead>Kind</TableHead>
              <TableHead>Reason</TableHead>
              <TableHead className="text-right">Attempts</TableHead>
              <TableHead>Dead at</TableHead>
              <TableHead>Error</TableHead>
              {canManage && <TableHead className="text-right">Actions</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.items.map((d) => (
              <TableRow key={d.msgId} data-testid={`dlq-${d.msgId}`}>
                <TableCell className="font-mono text-xs">{d.workspaceSlug}</TableCell>
                <TableCell className="font-mono text-xs">{d.kind}</TableCell>
                <TableCell>{d.reason ?? ""}</TableCell>
                <TableCell className="text-right tabular-nums">{d.attempts}</TableCell>
                <TableCell>{formatDateTime(d.deadAt)}</TableCell>
                <TableCell className="max-w-xs truncate text-xs">{d.errorExcerpt ?? d.errorCode ?? ""}</TableCell>
                {canManage && (
                  <TableCell className="text-right">
                    <Button variant="ghost" size="sm" onClick={() => setAction({ kind: "replay", row: d })}>
                      Replay
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setAction({ kind: "discard", row: d })}>
                      Discard
                    </Button>
                  </TableCell>
                )}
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
        open={action !== null}
        onOpenChange={(o) => !o && setAction(null)}
        title={action?.kind === "discard" ? "Discard dead letter" : "Replay dead letter"}
        description={
          action?.kind === "discard"
            ? "The message is removed for good. The reason is saved in the audit log."
            : "The job is queued again. The reason is saved in the audit log."
        }
        confirmLabel={action?.kind === "discard" ? "Discard" : "Replay"}
        destructive={action?.kind === "discard"}
        onConfirm={async ({ reason }) => {
          if (!action) return;
          await client.post(`/v1/platform/dlq/${queue}/${action.row.msgId}/${action.kind}`, { reason });
          toast.success(action.kind === "discard" ? "Dead letter discarded" : "Dead letter replayed");
          await qc.invalidateQueries({ queryKey: ["platform", `/v1/platform/dlq/${queue}`] });
          router.refresh();
        }}
      />
    </div>
  );
}
