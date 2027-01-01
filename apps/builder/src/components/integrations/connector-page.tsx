"use client";

// One connector: Operations (list, editor, test console), Settings (base URL, auth, secret, headers, timeout) and its
// Calls ledger.
import * as React from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2Icon, PlugIcon, PlusIcon, WaypointsIcon } from "lucide-react";
import type { ConnectorDTO, IntegrationOperation } from "@wb/types";
import { cn } from "@wb/ui/lib/utils";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import { asPlatformError, describeError } from "@/lib/errors";
import { suggestKey } from "@/lib/keys";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { useBusy } from "./busy";
import { CallsTable } from "./calls-table";
import { ConnectorSettings } from "./connector-settings";
import { KEY_HINT, KEY_RE, METHODS, authLabel, newOperationInput } from "./model";
import { OperationEditor } from "./operation-editor";
import { Badge } from "@wb/ui/components/badge";
import { MethodBadge, ReadOnlyBanner, SecretBadge } from "./shared";
import { TestPanel } from "./test-panel";
import { eyebrowClass } from "@wb/ui/lib/typography";

type Tab = "operations" | "settings" | "calls";

export function ConnectorPage({ connectorId, initialOp }: { connectorId: string; initialOp?: string }) {
  const platform = usePlatform();
  const { base, can } = useWorkspace();
  const connector = useQuery({ queryKey: qk.connector(connectorId), queryFn: () => platform.get<ConnectorDTO>(`/v1/connectors/${connectorId}`) });
  const crumbs = [{ label: "API connectors", href: `${base}/integrations` }];

  if (connector.isPending) {
    return (
      <>
        <PageHeader crumbs={[...crumbs, { label: "..." }]} />
        <div className="space-y-2 p-4">
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-40" />
        </div>
      </>
    );
  }
  if (connector.isError && !connector.data) {
    return (
      <>
        <PageHeader crumbs={[...crumbs, { label: "Connector" }]} />
        <EmptyState className="py-24" icon={<PlugIcon />} title="Couldn't open this connector" description={describeError(connector.error).title} />
      </>
    );
  }
  return <ConnectorWorkspace connector={connector.data!} manage={can("manage_integrations")} initialOp={initialOp} />;
}

function ConnectorWorkspace({ connector, manage: allowed, initialOp }: { connector: ConnectorDTO; manage: boolean; initialOp?: string }) {
  // a pack connector (Payments, vendor packs) is managed elsewhere: the server refuses every edit of it, so the console does not offer one
  const manage = allowed && !connector.managed;
  const platform = usePlatform();
  const { base, can } = useWorkspace();
  const router = useRouter();
  const [tab, setTab] = React.useState<Tab>("operations");
  const { busy, run } = useBusy();
  const operations = useQuery({ queryKey: qk.operations(connector.id), queryFn: () => platform.get<IntegrationOperation[]>(`/v1/connectors/${connector.id}/operations`) });
  const [selectedId, setSelectedId] = React.useState<string | null>(initialOp ?? null);
  const [dirty, setDirty] = React.useState(false);
  const [settingsDirty, setSettingsDirty] = React.useState(false);
  const [newOpen, setNewOpen] = React.useState(false);

  const list = [...(operations.data ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  const selected = list.find((o) => o.id === selectedId) ?? list[0] ?? null;

  const select = (id: string) => {
    if (busy) return;
    setDirty(false);
    setSelectedId(id);
    window.history.replaceState(window.history.state, "", `?op=${encodeURIComponent(id)}`);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader crumbs={[{ label: "API connectors", href: `${base}/integrations` }, { label: connector.name }]}>
        <code className="ml-1 rounded-sm bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">{connector.key}</code>
        {!connector.enabled && (
          <Badge variant="outline" className="ml-1" data-testid="connector-off">
            Off
          </Badge>
        )}
      </PageHeader>
      {!allowed && <ReadOnlyBanner>Read-only: you need the Manage integrations permission to change this connector.</ReadOnlyBanner>}
      {allowed && connector.managed && <ReadOnlyBanner>Read-only: this connector is managed by its pack (Payments or a vendor) and cannot be changed here.</ReadOnlyBanner>}
      <div className="flex h-10 shrink-0 items-center gap-3 border-b px-4">
        <Tabs value={tab} onValueChange={(t) => setTab(t as Tab)}>
          <TabsList className="h-7">
            <TabsTrigger value="operations" className="px-2.5 text-xs">
              Operations
              <span className="ml-1 text-muted-foreground">{list.length}</span>
            </TabsTrigger>
            <TabsTrigger value="settings" className="px-2.5 text-xs">Settings</TabsTrigger>
            {(allowed || can("monitor_runs")) && <TabsTrigger value="calls" className="px-2.5 text-xs">Calls</TabsTrigger>}
          </TabsList>
        </Tabs>
        <span className="ml-auto flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="truncate font-mono">{connector.baseUrl}</span>
          <span>·</span>
          <span className="shrink-0">{authLabel(connector.authType)}</span>
          {connector.authType !== "none" && <SecretBadge set={connector.hasSecret} data-testid="header-secret" />}
          <span>·</span>
          <span className="shrink-0 tabular-nums">{connector.timeoutMs} ms</span>
        </span>
      </div>

      {/* Panels stay mounted (hidden) so drafts and the JSON fields keep their state across tabs. */}
      <div hidden={tab !== "settings"} className="min-h-0 flex-1 overflow-y-auto bg-muted/30 p-4">
        <ConnectorSettings connector={connector} manage={manage} busy={busy} run={run} onDirtyChange={setSettingsDirty} onDeleted={() => router.push(`${base}/integrations`)} />
      </div>
      {tab === "calls" && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <CallsTable connectorId={connector.id} />
        </div>
      )}
      <div hidden={tab !== "operations"} className="min-h-0 flex-1">
        <div className="flex h-full min-h-0 flex-col overflow-y-auto xl:flex-row xl:overflow-visible">
          <aside className="flex max-h-44 w-full shrink-0 flex-col border-b xl:max-h-none xl:w-60 xl:border-r xl:border-b-0">
            <div className="flex h-9 shrink-0 items-center justify-between border-b px-3">
              <span className={eyebrowClass}>Operations</span>
              {manage && (
                <Button size="icon-xs" variant="ghost" aria-label="New operation" disabled={busy !== null} onClick={() => setNewOpen(true)}>
                  <PlusIcon />
                </Button>
              )}
            </div>
            <div className="min-h-0 flex-1 space-y-px overflow-y-auto p-1.5" data-testid="operations-list">
              {operations.isPending ? (
                [0, 1, 2].map((i) => <Skeleton key={i} className="h-10" />)
              ) : operations.isError ? (
                <p className="px-2 py-2 text-xs text-destructive">{describeError(operations.error).title}</p>
              ) : list.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted-foreground">No operations yet.</p>
              ) : (
                list.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    data-testid="operation-item"
                    disabled={busy !== null}
                    onClick={() => select(o.id)}
                    className={cn("flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring", selected?.id === o.id ? "bg-accent" : "hover:bg-accent/60")}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <MethodBadge method={o.method} className="w-11" />
                      <span className="truncate text-sm font-medium">{o.name}</span>
                    </span>
                    <span className="truncate pl-[3.25rem] font-mono text-[11px] text-muted-foreground">{o.path || "/"}</span>
                  </button>
                ))
              )}
            </div>
          </aside>
          {selected ? (
            <>
              <div className="flex min-w-0 shrink-0 flex-col xl:flex-1 xl:shrink">
                <OperationEditor
                  key={selected.id}
                  connector={connector}
                  operation={selected}
                  manage={manage}
                  busy={busy}
                  run={run}
                  onDirtyChange={setDirty}
                  onDeleted={() => {
                    setDirty(false);
                    setSelectedId(null);
                  }}
                />
              </div>
              <aside className="flex w-full shrink-0 flex-col border-t bg-muted/20 xl:w-[360px] xl:border-t-0 xl:border-l">
                <TestPanel
                  key={selected.id}
                  connector={connector}
                  operation={selected}
                  dirty={dirty}
                  settingsDirty={settingsDirty}
                  rev={JSON.stringify([selected, connector.key, connector.baseUrl, connector.authType, connector.authConfig, connector.defaultHeaders, connector.timeoutMs, connector.hasSecret])}
                  busy={busy}
                  run={run}
                  canTest={allowed}
                />
              </aside>
            </>
          ) : (
            !operations.isPending && (
              <div className="flex-1">
                <EmptyState
                  className="py-24"
                  icon={<WaypointsIcon />}
                  title="No operations"
                  description="An operation is one request on this connector (method, path, templates) that forms can call."
                  action={
                    manage ? (
                      <Button size="sm" onClick={() => setNewOpen(true)}>
                        <PlusIcon />
                        New operation
                      </Button>
                    ) : undefined
                  }
                />
              </div>
            )
          )}
        </div>
      </div>
      {manage && (
        <NewOperationDialog
          connector={connector}
          open={newOpen}
          onOpenChange={setNewOpen}
          taken={list.map((o) => o.key)}
          onCreated={(op) => {
            setDirty(false);
            setSelectedId(op.id);
            setTab("operations");
          }}
        />
      )}
    </div>
  );
}

function NewOperationDialog({ connector, open, onOpenChange, taken, onCreated }: {
  connector: ConnectorDTO;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  taken: string[];
  onCreated: (op: IntegrationOperation) => void;
}) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [name, setName] = React.useState("");
  const [key, setKey] = React.useState("");
  const [keyTouched, setKeyTouched] = React.useState(false);
  const [method, setMethod] = React.useState<IntegrationOperation["method"]>("GET");
  const [serverError, setServerError] = React.useState<string | null>(null);
  const effectiveKey = keyTouched ? key : name.trim() ? suggestKey(name).slice(0, 41) : "";
  const keyError = !effectiveKey ? null : !KEY_RE.test(effectiveKey) ? KEY_HINT : taken.includes(effectiveKey) ? "Already used on this connector" : null;

  const reset = () => {
    setName("");
    setKey("");
    setKeyTouched(false);
    setMethod("GET");
    setServerError(null);
  };

  const create = useMutation({
    mutationFn: () => platform.post<IntegrationOperation>(`/v1/connectors/${connector.id}/operations`, newOperationInput(effectiveKey, name.trim(), method)),
    onSuccess: (op) => {
      queryClient.setQueryData<IntegrationOperation[]>(qk.operations(connector.id), (old) => (old ? [...old, op] : old));
      void queryClient.invalidateQueries({ queryKey: qk.operations(connector.id) });
      onOpenChange(false);
      reset();
      onCreated(op);
    },
    onError: (e) => setServerError(asPlatformError(e)?.code === "duplicate_key" ? "Already used on this connector" : describeError(e).title),
  });

  const canCreate = name.trim().length > 0 && !!effectiveKey && !keyError && !create.isPending;
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) reset();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (canCreate) create.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>New operation</DialogTitle>
            <DialogDescription>
              Forms call it as <code className="font-mono">{connector.key}.{effectiveKey || "key"}</code>. Set the path, inputs and mapping next.
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-[6.5rem_1fr] gap-2">
            <Field label="Method" htmlFor="new-op-method">
              <Select value={method} onValueChange={(v) => setMethod(v as IntegrationOperation["method"])}>
                <SelectTrigger id="new-op-method" className="w-full font-mono text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {METHODS.map((m) => (
                    <SelectItem key={m} value={m} className="font-mono text-xs">
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Name" htmlFor="new-op-name">
              <Input id="new-op-name" autoFocus autoComplete="off" placeholder="Look up PIN code" value={name} onChange={(e) => { setName(e.target.value); setServerError(null); }} />
            </Field>
          </div>
          <Field label="Key" htmlFor="new-op-key" error={keyError ?? serverError}>
            <Input id="new-op-key" autoComplete="off" className="font-mono text-xs md:text-xs" value={effectiveKey} onChange={(e) => { setKeyTouched(true); setKey(e.target.value); setServerError(null); }} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canCreate}>
              {create.isPending && <Loader2Icon className="animate-spin" />}
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
