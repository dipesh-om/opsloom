"use client";

// Settings > API keys (CE-I5): per-client keys of this workspace (create, list, rotate the signing secret, revoke). The key and
// signing secret are shown once, from the create/rotate result, and are never cached or re-fetched. Revoking takes effect
// at once on the server. Workspace owner and admins only (the server refuses everyone else).
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Ban, KeyRoundIcon, RefreshCwIcon } from "lucide-react";
import { isOwnerOrAdmin } from "@wb/core/permissions";
import { formatDateTime, formatInstantDate, relativeTime } from "@wb/core/format";
import type { ApiKeyDTO, RevokeApiKeyRequest, RotatedApiKeySigningSecretDTO } from "@wb/types";
import { cn } from "@wb/ui/lib/utils";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { Textarea } from "@wb/ui/components/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@wb/ui/components/tooltip";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { ApiKeyCreateDialog } from "./api-key-create-dialog";
import { ApiKeySecrets } from "./api-key-secrets";
import { canRotate, expiryNote, revokeReasonError, SCOPE_LABEL, SIGNING_LABEL, sortKeys } from "./api-keys-view";
import { SettingsTabs } from "./shared";
import { useLock } from "./use-lock";

const STATUS_STYLE: Record<ApiKeyDTO["status"], string> = {
  active: "bg-success-subtle text-success-foreground",
  expired: "bg-warning-subtle text-warning-foreground",
  revoked: "bg-muted text-muted-foreground",
};

export function ApiKeysPage() {
  const platform = usePlatform();
  const { wsId, base, me } = useWorkspace();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const { busy, run } = useLock();
  const allowed = isOwnerOrAdmin(me.role);
  // The new signing secret of a rotation, held here only until its dialog closes.
  const [rotated, setRotated] = React.useState<RotatedApiKeySigningSecretDTO | null>(null);
  const [revoking, setRevoking] = React.useState<ApiKeyDTO | null>(null);
  // the clock the expiry notes read: state (not Date.now() in render), refreshed each minute
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  const keys = useQuery({ queryKey: qk.apiKeys(wsId), enabled: allowed, queryFn: () => platform.get<ApiKeyDTO[]>(`/v1/workspaces/${wsId}/api-keys`) });
  const rows = sortKeys(keys.data ?? []);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: qk.apiKeys(wsId) });

  const rotate = (k: ApiKeyDTO) =>
    run(async () => {
      try {
        const r = await platform.post<RotatedApiKeySigningSecretDTO>(`/v1/workspaces/${wsId}/api-keys/${k.id}/rotate-signing-secret`);
        setRotated(r);
      } catch (e) {
        toast.error(describeError(e).title);
      }
      refresh();
    });

  const crumbs = [{ label: "Settings", href: `${base}/settings/api-keys` }, { label: "API keys" }];
  if (!allowed) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <SettingsTabs />
        <EmptyState className="py-24" icon={<KeyRoundIcon />} title="You can't open API keys" description="API keys are managed by the workspace owner and admins. Ask one of them." />
      </>
    );
  }

  return (
    <>
      <PageHeader crumbs={crumbs} actions={<ApiKeyCreateDialog />} />
      <SettingsTabs />
      {keys.isPending ? (
        <div className="space-y-2 p-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : keys.isError ? (
        <EmptyState icon={<KeyRoundIcon />} title="Couldn't load API keys" description={describeError(keys.error).title} />
      ) : rows.length === 0 ? (
        <EmptyState icon={<KeyRoundIcon />} title="No API keys yet" description="Create a key to let another system call this workspace's API with fixed scopes." />
      ) : (
        <Table data-testid="api-keys-table" containerProps={{ role: "region", tabIndex: 0, "aria-label": "API keys" }}>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="pl-4">Name</TableHead>
              <TableHead>Scopes</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Signing</TableHead>
              <TableHead>Last used</TableHead>
              <TableHead>Expires</TableHead>
              <TableHead className="w-0" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((k) => (
              <TableRow key={k.id} data-testid="api-key-row" data-name={k.name} data-status={k.status}>
                <TableCell className="py-1.5 pl-4">
                  <p className="font-medium">{k.name}</p>
                  <p className="font-mono text-[11px] text-muted-foreground" data-testid="api-key-prefix">
                    {k.prefix}…
                  </p>
                </TableCell>
                <TableCell className="py-1.5">
                  <span className="flex flex-wrap gap-1">
                    {k.scopes.map((s) => (
                      <Badge key={s} variant="outline" className="font-normal" title={s}>
                        {SCOPE_LABEL[s]}
                      </Badge>
                    ))}
                  </span>
                </TableCell>
                <TableCell className="py-1.5">
                  <Badge variant="outline" data-testid="api-key-status" className={cn("border-transparent capitalize", STATUS_STYLE[k.status])}>
                    {k.status}
                  </Badge>
                  {k.status === "revoked" && k.revokedReason && (
                    <p className="mt-0.5 max-w-48 truncate text-[11px] text-muted-foreground" title={k.revokedReason}>
                      {k.revokedReason}
                    </p>
                  )}
                </TableCell>
                <TableCell className="py-1.5 text-xs text-muted-foreground">
                  {SIGNING_LABEL[k.signing]}
                  {k.signingRotatedAt && <span className="block text-[11px]" suppressHydrationWarning>rotated {formatInstantDate(k.signingRotatedAt)}</span>}
                </TableCell>
                <TableCell className="py-1.5 text-xs text-muted-foreground" suppressHydrationWarning title={k.lastUsedAt ? formatDateTime(k.lastUsedAt) : undefined}>
                  {k.lastUsedAt ? relativeTime(k.lastUsedAt) : "Never"}
                </TableCell>
                <TableCell className="py-1.5 text-xs text-muted-foreground" suppressHydrationWarning>
                  {k.status === "revoked" ? "-" : formatInstantDate(k.expiresAt)}
                  <span className="block text-[11px]">{expiryNote(k, now)}</span>
                </TableCell>
                <TableCell className="py-1.5 pr-3">
                  {canRotate(k) && (
                    <div className="flex justify-end gap-1">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Rotate the signing secret of ${k.name}`}
                            disabled={busy}
                            onClick={async () => {
                              if (await confirm({ title: `Rotate the signing secret of ${k.name}?`, description: "The current secret stops working at once. The new one is shown once.", confirmLabel: "Rotate" })) void rotate(k);
                            }}
                          >
                            <RefreshCwIcon />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>Rotate signing secret</TooltipContent>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button variant="ghost" size="icon-sm" aria-label={`Revoke ${k.name}`} className="text-destructive hover:text-destructive" disabled={busy} onClick={() => setRevoking(k)}>
                            <Ban />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>Revoke</TooltipContent>
                      </Tooltip>
                    </div>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <Dialog open={!!rotated} onOpenChange={(o) => !o && setRotated(null)}>
        <DialogContent className="min-w-0 sm:max-w-lg [&>*]:min-w-0">
          <DialogHeader>
            <DialogTitle>New signing secret</DialogTitle>
            <DialogDescription>{rotated?.name}: the previous secret no longer works.</DialogDescription>
          </DialogHeader>
          {rotated && <ApiKeySecrets secrets={[{ label: "Signing secret", value: rotated.signingSecret }]} />}
          <DialogFooter>
            <Button onClick={() => setRotated(null)}>I have saved it</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {revoking && <RevokeDialog apiKey={revoking} onClose={() => setRevoking(null)} onRevoked={refresh} />}
    </>
  );
}

function RevokeDialog({ apiKey, onClose, onRevoked }: { apiKey: ApiKeyDTO; onClose: () => void; onRevoked: () => void }) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const { busy, run } = useLock();
  const [reason, setReason] = React.useState("");
  const [shown, setShown] = React.useState(false);
  const [refused, setRefused] = React.useState<string | null>(null);
  const problem = revokeReasonError(reason);

  const revoke = () =>
    run(async () => {
      setShown(true);
      if (problem) return;
      const body: RevokeApiKeyRequest = { reason: reason.trim() };
      try {
        await platform.post<ApiKeyDTO>(`/v1/workspaces/${wsId}/api-keys/${apiKey.id}/revoke`, body);
        toast.success(`${apiKey.name} revoked`);
        onRevoked();
        onClose();
      } catch (e) {
        setRefused(describeError(e).title);
        onRevoked();
      }
    });

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="min-w-0 sm:max-w-md [&>*]:min-w-0">
        <DialogHeader>
          <DialogTitle>Revoke {apiKey.name}?</DialogTitle>
          <DialogDescription>Calls with this key stop working at once. This cannot be undone.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void revoke();
          }}
        >
          <Field label="Reason" required help="Kept in the audit log." error={shown ? problem ?? undefined : undefined}>
            <Textarea value={reason} maxLength={500} autoFocus disabled={busy} onChange={(e) => (setReason(e.target.value), setRefused(null))} />
          </Field>
          {refused && (
            <p role="alert" className="text-sm text-destructive">
              {refused}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" variant="destructive" disabled={busy}>
              Revoke key
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
