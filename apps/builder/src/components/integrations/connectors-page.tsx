"use client";

// Integrations home: the workspace's connectors and "New connector". A connector is a third-party API (base URL + auth);
// its operations can fill form fields, verify values and feed dropdowns.
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCardIcon, Loader2Icon, PlugIcon, PlusIcon } from "lucide-react";
import type { AuthType, ConnectorDTO, ConnectorInput } from "@wb/types";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { asPlatformError, describeError } from "@/lib/errors";
import { suggestKey } from "@/lib/keys";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { AUTH_TYPES, KEY_HINT, KEY_RE, authConfigOf, authLabel, normalizeBaseUrl, TIMEOUT_RANGE } from "./model";
import { Badge } from "@wb/ui/components/badge";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Label } from "@wb/ui/components/label";
import { ReadOnlyBanner, SecretBadge } from "./shared";

export function ConnectorsPage() {
  const platform = usePlatform();
  const { wsId, base, can } = useWorkspace();
  const router = useRouter();
  const manage = can("manage_integrations");
  const [creating, setCreating] = React.useState(false);
  const connectors = useQuery({ queryKey: qk.connectors(wsId), queryFn: () => platform.get<ConnectorDTO[]>(`/v1/workspaces/${wsId}/connectors`) });
  const newButton = manage && (
    <Button size="sm" onClick={() => setCreating(true)}>
      <PlusIcon />
      New connector
    </Button>
  );
  const headerActions = (
    <>
      <Button size="sm" variant="outline" asChild>
        <Link href={`${base}/integrations/payments`}>
          <CreditCardIcon />
          Payments
        </Link>
      </Button>
      {newButton}
    </>
  );
  const list = [...(connectors.data ?? [])].sort((a, b) => a.name.localeCompare(b.name));

  return (
    <>
      <PageHeader crumbs={[{ label: "API connectors" }]} actions={headerActions} />
      {!manage && <ReadOnlyBanner>Read-only: you need the Manage integrations permission to change connectors.</ReadOnlyBanner>}
      <div className="p-4">
        {connectors.isPending ? (
          <div className="space-y-2">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-9" />
            ))}
          </div>
        ) : connectors.isError ? (
          <p className="text-sm text-destructive">{describeError(connectors.error).title}</p>
        ) : list.length === 0 ? (
          <EmptyState
            icon={<PlugIcon />}
            title="No connectors yet"
            description="A connector is a third-party API (base URL + auth). Its operations can fill form fields, verify values and feed dropdowns."
            action={newButton || undefined}
          />
        ) : (
          <div className="overflow-hidden rounded-md border">
            <Table data-testid="connectors-table">
              <TableHeader>
                <TableRow>
                  <TableHead className="px-3">Name</TableHead>
                  <TableHead>Key</TableHead>
                  <TableHead>Base URL</TableHead>
                  <TableHead>Auth</TableHead>
                  <TableHead className="pr-3">Secret</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((c) => {
                  const href = `${base}/integrations/${c.id}`;
                  return (
                    <TableRow key={c.id} data-testid="connector-row" className="cursor-pointer" onClick={() => router.push(href)}>
                      <TableCell className="px-3 py-1.5">
                        <Link href={href} className="font-medium hover:underline" onClick={(e) => e.stopPropagation()}>
                          {c.name}
                        </Link>
                        {!c.enabled && (
                          <Badge variant="outline" className="ml-2 align-middle" data-testid="row-off">
                            Off
                          </Badge>
                        )}
                        {c.description && <p className="max-w-sm truncate text-xs text-muted-foreground">{c.description}</p>}
                      </TableCell>
                      <TableCell className="py-1.5 font-mono text-xs text-muted-foreground">{c.key}</TableCell>
                      <TableCell className="max-w-72 truncate py-1.5 font-mono text-xs">{c.baseUrl}</TableCell>
                      <TableCell className="py-1.5 text-xs">{authLabel(c.authType)}</TableCell>
                      <TableCell className="py-1.5 pr-3">{c.authType === "none" ? <span className="text-xs text-muted-foreground">-</span> : <SecretBadge set={c.hasSecret} data-testid="row-secret" />}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
      {manage && <NewConnectorDialog open={creating} onOpenChange={setCreating} />}
    </>
  );
}

function NewConnectorDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const platform = usePlatform();
  const { wsId, base } = useWorkspace();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [name, setName] = React.useState("");
  const [key, setKey] = React.useState("");
  const [keyTouched, setKeyTouched] = React.useState(false);
  const [baseUrl, setBaseUrl] = React.useState("https://");
  const [authType, setAuthType] = React.useState<AuthType>("none");
  const [tokenUrl, setTokenUrl] = React.useState("https://");
  const [clientId, setClientId] = React.useState("");
  const [startOff, setStartOff] = React.useState(false);
  const [errors, setErrors] = React.useState<{ key?: string; baseUrl?: string; general?: string }>({});
  const shownKey = keyTouched ? key : name.trim() ? suggestKey(name).slice(0, 41) : "";
  const keyError = shownKey && !KEY_RE.test(shownKey) ? KEY_HINT : undefined;
  const urlError = baseUrl.trim() !== "https://" && !/^https?:\/\/[^\s/]+/i.test(baseUrl.trim()) ? "Start with https:// (or http:// for local services)" : undefined;

  const reset = () => {
    setName("");
    setKey("");
    setKeyTouched(false);
    setBaseUrl("https://");
    setAuthType("none");
    setTokenUrl("https://");
    setClientId("");
    setStartOff(false);
    setErrors({});
  };

  const create = useMutation({
    mutationFn: (body: ConnectorInput) => platform.post<ConnectorDTO>(`/v1/workspaces/${wsId}/connectors`, body),
    onSuccess: (c) => {
      void queryClient.invalidateQueries({ queryKey: qk.connectors(wsId) });
      onOpenChange(false);
      reset();
      router.push(`${base}/integrations/${c.id}`);
    },
    onError: (e) => {
      const code = asPlatformError(e)?.code;
      if (code === "duplicate_key") setErrors({ key: "A connector with this key already exists" });
      else if (code === "invalid_url") setErrors({ baseUrl: describeError(e).title });
      else setErrors({ general: describeError(e).title });
    },
  });

  const oauth = authType === "oauth2_client_credentials";
  const tokenUrlError = oauth && tokenUrl.trim() !== "https://" && !/^https?:\/\/[^\s/]+/i.test(tokenUrl.trim()) ? "Start with https:// (or http:// for local services)" : undefined;
  const oauthReady = !oauth || (tokenUrl.trim() !== "https://" && !tokenUrlError && clientId.trim().length > 0);
  const canCreate = oauthReady && name.trim().length > 0 && KEY_RE.test(shownKey) && !urlError && baseUrl.trim() !== "https://" && !create.isPending;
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
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!canCreate) return;
            setErrors({});
            const draft = { authType, header: "X-API-Key", param: "api_key", username: "", tokenUrl, clientId, scope: "" };
            create.mutate({ key: shownKey, name: name.trim(), description: null, baseUrl: normalizeBaseUrl(baseUrl), authType, authConfig: authConfigOf(draft), defaultHeaders: {}, timeoutMs: Math.min(10_000, TIMEOUT_RANGE.max), ...(startOff ? { enabled: false } : {}) });
          }}
        >
          <DialogHeader>
            <DialogTitle>New connector</DialogTitle>
            <DialogDescription>A third-party API. Add operations and the secret after creating it.</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-[1fr_10rem] gap-2">
            <Field label="Name" htmlFor="conn-name">
              <Input id="conn-name" autoFocus autoComplete="off" placeholder="KYC provider" value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Key" htmlFor="conn-key" error={errors.key ?? keyError}>
              <Input id="conn-key" autoComplete="off" className="font-mono text-xs md:text-xs" value={shownKey} onChange={(e) => { setKey(e.target.value); setKeyTouched(true); }} />
            </Field>
          </div>
          <Field label="Base URL" htmlFor="conn-url" error={errors.baseUrl ?? urlError} help="Operations add their path to this.">
            <Input id="conn-url" autoComplete="off" spellCheck={false} className="font-mono text-xs md:text-xs" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
          </Field>
          <Field label="Authentication" htmlFor="conn-auth">
            <Select value={authType} onValueChange={(v) => setAuthType(v as AuthType)}>
              <SelectTrigger id="conn-auth" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {AUTH_TYPES.map((a) => (
                  <SelectItem key={a.value} value={a.value}>
                    {a.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {oauth && (
            <>
              <Field label="Token URL" htmlFor="conn-token-url" error={tokenUrlError}>
                <Input id="conn-token-url" autoComplete="off" spellCheck={false} className="font-mono text-xs md:text-xs" value={tokenUrl} onChange={(e) => setTokenUrl(e.target.value)} />
              </Field>
              <Field label="Client ID" htmlFor="conn-client-id">
                <Input id="conn-client-id" autoComplete="off" spellCheck={false} className="font-mono text-xs md:text-xs" value={clientId} onChange={(e) => setClientId(e.target.value)} />
              </Field>
            </>
          )}
          <div className="flex items-start gap-2">
            <Checkbox id="conn-start-off" className="-mt-0.5" aria-describedby="conn-start-off-help" checked={startOff} onCheckedChange={(v) => setStartOff(v === true)} />
            <div className="space-y-0.5">
              <Label htmlFor="conn-start-off" className="text-sm">
                Create it switched off
              </Label>
              <p id="conn-start-off-help" className="text-xs text-muted-foreground">Nothing can call it until you switch it on in its settings.</p>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Operations are called as <code className="font-mono">{shownKey || "key"}.&lt;operation&gt;</code> from forms.
          </p>
          {errors.general && <p role="alert" className="text-sm text-destructive">{errors.general}</p>}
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
