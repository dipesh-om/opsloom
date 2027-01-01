"use client";

import * as React from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { PencilIcon, PlugIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import type { InflowConnection, InflowConnectorManifest } from "@wb/types";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Button } from "@wb/ui/components/button";
import { useConnections, useConnectorTypes } from "@/components/tables/inflow/use-inflow-data";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { relativeTime } from "@wb/core/format";
import { useWorkspace } from "@/lib/workspace";
import { asPlatformError, describeError } from "@/lib/errors";
import { needsSecret, oauthLanding, oauthReasonText, inUseText, stripOauthParams, usesOauth } from "./config-form";
import { ConnectionDialog } from "./connection-dialog";
import { dropHeld, heldIds, heldKey } from "./held";

type Dialogs = { kind: "create" } | { kind: "edit"; id: string } | null;

const STATUS: Record<InflowConnection["status"], { label: string; className: string }> = {
  ok: { label: "OK", className: "bg-success-subtle text-success-foreground" },
  error: { label: "Failed", className: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300" },
  untested: { label: "Not tested", className: "bg-muted text-muted-foreground" },
};

/**
 * Inflow connections (02 §3): the list is readable with `view_inflow_runs` or `manage_inflow`; every write, the test, the
 * secret and the OAuth start need `manage_inflow`, so a view-only holder sees the list without controls and none of their
 * requests write. This page is also the landing of the OAuth callback (02 §7): it reads `oauth`, `connection`, `reason`.
 */
export function ConnectionsPage() {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { wsId, can } = useWorkspace();
  const canWrite = can("manage_inflow");
  const [dialog, setDialog] = React.useState<Dialogs>(null);
  const [deleting, setDeleting] = React.useState<string | null>(null);
  const [deleteError, setDeleteError] = React.useState<{ id: string; text: string } | null>(null);

  const connections = useConnections(wsId, true);
  const types = useConnectorTypes(true);
  const manifests = types.data ?? [];
  const manifestOf = (key: string): InflowConnectorManifest | undefined => manifests.find((m) => m.key === key);

  // OAuth landing: toast once, refresh the list, and strip the OAuth params (others stay). The reason comes from the URL,
  // so it is text only; nothing in it is ever followed.
  const handled = React.useRef<string | null>(null);
  React.useEffect(() => {
    const qs = searchParams.toString();
    if (!searchParams.has("oauth") || handled.current === qs) return;
    const landing = oauthLanding(searchParams);
    // Wait for the list before judging a "connected" landing.
    if (landing?.status === "connected" && !connections.isSuccess) return;
    handled.current = qs;
    // A "connected" landing is believed only when the connection is in the loaded list: the URL is untrusted text, so it
    // only ever triggers a refetch, never a state change.
    const known = landing?.status === "connected" && (connections.data ?? []).some((c) => c.id === landing.connectionId);
    if (landing?.status === "connected" && known) toast.success("Connected", { description: "The connection is now authorised." });
    else if (landing?.status === "error") toast.error("Could not connect", { description: oauthReasonText(landing.reason) });
    else toast.error("Could not connect", { description: "The provider's answer was not understood." });
    void queryClient.invalidateQueries({ queryKey: qk.connections(wsId) });
    const rest = stripOauthParams(new URLSearchParams(searchParams.toString()));
    router.replace(rest ? `${pathname}?${rest}` : pathname);
  }, [searchParams, pathname, router, queryClient, wsId, connections.data, connections.isSuccess]);

  // A held draft of a connection that is gone from a settled list is released (else the unload warning would stay on).
  React.useEffect(() => {
    if (!connections.isSuccess || connections.isFetching) return;
    const ids = new Set(connections.data.map((c) => c.id));
    for (const id of heldIds(wsId)) if (!ids.has(id)) dropHeld(heldKey(wsId, id));
  }, [connections.isSuccess, connections.isFetching, connections.data, wsId]);

  async function onDelete(c: InflowConnection) {
    const ok = await confirm({ title: `Delete ${c.name}?`, description: "Its stored secret is removed too. This can't be undone.", confirmLabel: "Delete", destructive: true });
    if (!ok) return;
    setDeleting(c.id);
    setDeleteError(null);
    try {
      await platform.del(`/v1/inflow/connections/${c.id}`);
      dropHeld(heldKey(wsId, c.id));
      toast.success("Connection deleted");
      await queryClient.invalidateQueries({ queryKey: qk.connections(wsId) });
    } catch (e) {
      // connection_in_use says how many syncs still use it; the server's own text is never shown.
      setDeleteError({ id: c.id, text: inUseText(e) });
      if (asPlatformError(e)?.code === "not_found") void queryClient.invalidateQueries({ queryKey: qk.connections(wsId) });
    } finally {
      setDeleting(null);
    }
  }

  const list = connections.data ?? [];
  const ready = connections.isSuccess && types.isSuccess;
  const editing = dialog?.kind === "edit" ? (list.find((c) => c.id === dialog.id) ?? null) : null;

  return (
    <>
      <PageHeader
        crumbs={[{ label: "Data sources" }]}
        // Not while the first load is in flight: a create finishing then would invalidate into that stale request.
        actions={
          canWrite && ready && (
            <Button size="sm" onClick={() => setDialog({ kind: "create" })}>
              <PlusIcon /> New connection
            </Button>
          )
        }
      />
      <div className="space-y-3 p-4">
        {!canWrite && <p className="text-sm text-muted-foreground">Creating, editing, testing and connecting need the manage_inflow permission.</p>}
        {connections.isPending ? (
          <p className="text-sm text-muted-foreground">Loading connections…</p>
        ) : connections.isError ? (
          <p className="text-sm text-destructive">{describeError(connections.error).title}</p>
        ) : list.length === 0 ? (
          <div className="rounded-lg border bg-background">
            <EmptyState
              icon={<PlugIcon />}
              title="No connections yet"
              description="A connection holds the address and credentials of a system that syncs pull from."
              action={
                canWrite &&
                ready && (
                  <Button size="sm" onClick={() => setDialog({ kind: "create" })}>
                    <PlusIcon /> New connection
                  </Button>
                )
              }
            />
          </div>
        ) : (
          <ul className="space-y-2">
            {list.map((c) => {
              const m = manifestOf(c.connectorKey);
              const status = STATUS[c.status] ?? STATUS.untested;
              const oauth = m ? usesOauth(m) : c.oauth !== null;
              const secret = m ? needsSecret(m) : c.hasSecret;
              return (
                <li key={c.id} data-testid="connection-row" className="rounded-lg border bg-background p-3">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{c.name}</p>
                      <p className="text-xs text-muted-foreground">{m?.name ?? c.connectorKey}</p>
                    </div>
                    <span data-testid="row-status" data-status={c.status} className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${status.className}`}>
                      {status.label}
                    </span>
                    {secret && (
                      <span data-testid="row-secret" className="text-xs text-muted-foreground">
                        {c.hasSecret ? "Secret set" : "No secret"}
                      </span>
                    )}
                    {oauth && (
                      <span data-testid="row-oauth" className="text-xs text-muted-foreground">
                        {c.oauth?.connected ? "OAuth connected" : "OAuth not connected"}
                      </span>
                    )}
                    {c.lastTestedAt && (
                      <span className="text-xs text-muted-foreground" title={c.lastTestedAt}>
                        Tested {relativeTime(c.lastTestedAt)}
                      </span>
                    )}
                    {canWrite && (
                      <div className="flex gap-1">
                        <Button size="sm" variant="outline" aria-label={`Edit ${c.name}`} disabled={!ready} onClick={() => setDialog({ kind: "edit", id: c.id })}>
                          <PencilIcon /> Edit
                        </Button>
                        <Button size="sm" variant="outline" aria-label={`Delete ${c.name}`} disabled={deleting !== null} onClick={() => void onDelete(c)}>
                          <Trash2Icon /> Delete
                        </Button>
                      </div>
                    )}
                  </div>
                  {deleteError?.id === c.id && (
                    <p role="alert" className="mt-2 text-sm text-destructive">
                      {deleteError.text}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {canWrite && dialog && (
        <ConnectionDialog
          // One dialog per target: another connection never inherits this one's form.
          key={dialog.kind === "edit" ? dialog.id : "new"}
          connection={editing}
          manifests={manifests}
          open
          onOpenChange={(o) => {
            if (!o) setDialog(null);
          }}
        />
      )}
    </>
  );
}
