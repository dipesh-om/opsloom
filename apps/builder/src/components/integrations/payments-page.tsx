"use client";

// Integrations > Payments (SP1-02): the workspace's Razorpay and Cashfree connectors. Install one (key id plus a write-only
// secret), replace its secret, rotate a Razorpay webhook secret, copy the webhook URL, see the last 20 webhook deliveries,
// remove it. A secret is typed into a password field and sent once; nothing the server returns carries one, except the
// freshly rotated or generated webhook secret, which lives only in the dialog state that asked (never the query cache).
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CreditCardIcon, Loader2Icon, PlusIcon, RefreshCwIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { formatDateTime, relativeTime } from "@wb/core/format";
import {
  PAYMENT_ENVIRONMENTS,
  PAYMENT_PROVIDERS,
  type InstallPaymentConnectorBody,
  type InstallPaymentConnectorResult,
  type PaymentConnectorDto,
  type PaymentEnvironment,
  type PaymentEventDto,
  type PaymentProvider,
} from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { cn } from "@wb/ui/lib/utils";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { CopyButton } from "@wb/ui/blocks/copy-button";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { useLock } from "../settings/use-lock";
import { ENVIRONMENT_LABEL, canManageLive, installFieldErrors, KEY_ID_HINT, OUTCOME_LABEL, OVERLAP_MINUTES, PROVIDER_LABEL, replaceSecretError, SECRET_LABEL } from "./payments-view";
import { ReadOnlyBanner } from "./shared";

/** A secret shown once: the rotated or generated webhook secret, with the URL it belongs to. */
interface WebhookReveal {
  name: string;
  url: string;
  secret: string;
}

export function PaymentsPage() {
  const platform = usePlatform();
  const { wsId, base, can } = useWorkspace();
  const manage = can("manage_integrations");
  const [installing, setInstalling] = React.useState(false);
  const [reveal, setReveal] = React.useState<WebhookReveal | null>(null);
  const connectors = useQuery({
    queryKey: qk.paymentConnectors(wsId),
    enabled: manage,
    queryFn: () => platform.get<PaymentConnectorDto[]>(`/v1/workspaces/${wsId}/payments/connectors`),
  });
  const crumbs = [{ label: "API connectors", href: `${base}/integrations` }, { label: "Payments" }];
  const installButton = manage && (
    <Button size="sm" onClick={() => setInstalling(true)}>
      <PlusIcon />
      Install provider
    </Button>
  );

  if (!manage) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <ReadOnlyBanner>You need the Manage integrations permission to see payment connectors.</ReadOnlyBanner>
      </>
    );
  }

  return (
    <>
      <PageHeader crumbs={crumbs} actions={installButton} />
      <div className="max-w-2xl space-y-4 p-4">
        {connectors.isPending ? (
          <div className="space-y-2">
            {[0, 1].map((i) => (
              <Skeleton key={i} className="h-24 w-full" />
            ))}
          </div>
        ) : connectors.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {describeError(connectors.error).title}
          </p>
        ) : connectors.data.length === 0 ? (
          <EmptyState
            icon={<CreditCardIcon />}
            title="No payment provider yet"
            description="Install Razorpay or Cashfree to collect payments from workflows. Secrets are write-only: they can be replaced, never read back."
            action={installButton || undefined}
          />
        ) : (
          connectors.data.map((c) => <ConnectorCard key={c.id} connector={c} onReveal={setReveal} />)
        )}
      </div>
      {installing && <InstallDialog onClose={() => setInstalling(false)} onReveal={setReveal} />}
      <Dialog open={!!reveal}>
        {/* a one-time secret: only "I have saved it" closes this, never Escape or a stray click outside */}
        <DialogContent showCloseButton={false} onEscapeKeyDown={(e) => e.preventDefault()} onInteractOutside={(e) => e.preventDefault()} className="min-w-0 sm:max-w-lg [&>*]:min-w-0">
          <DialogHeader>
            <DialogTitle>Webhook secret</DialogTitle>
            <DialogDescription className="[overflow-wrap:anywhere]">{reveal?.name}: paste this in the provider&apos;s webhook settings.</DialogDescription>
          </DialogHeader>
          {reveal && <WebhookSecretReveal reveal={reveal} />}
          <DialogFooter>
            <Button onClick={() => setReveal(null)}>I have saved it</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function WebhookSecretReveal({ reveal }: { reveal: WebhookReveal }) {
  return (
    <div className="min-w-0 space-y-3" data-testid="webhook-reveal">
      <p role="alert" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-subtle px-3 py-2 text-xs text-warning-foreground">
        <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span>Copy the secret now. It is shown once and cannot be shown again. A replaced secret keeps working for {OVERLAP_MINUTES} minutes.</span>
      </p>
      <ul className="min-w-0 divide-y rounded-md border text-sm">
        {[
          {
            label: "Webhook URL",
            value: reveal.url,
            testid: "webhook-reveal-url",
          },
          {
            label: "Webhook secret",
            value: reveal.secret,
            testid: "webhook-reveal-secret",
          },
        ].map((r) => (
          <li key={r.label} className="flex items-center gap-2 px-3 py-2">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-muted-foreground">{r.label}</p>
              <p className="break-all font-mono text-xs" data-testid={r.testid}>
                {r.value}
              </p>
            </div>
            <CopyButton text={r.value} label="Copy" size="xs" className="shrink-0" title={`Copy ${r.label.toLowerCase()}`} onCopied={() => toast.success(`${r.label} copied`)} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function ConnectorCard({ connector: c, onReveal }: { connector: PaymentConnectorDto; onReveal: (r: WebhookReveal) => void }) {
  const platform = usePlatform();
  const { wsId, me } = useWorkspace();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const { busy, run } = useLock();
  // a live connector is the workspace owner's: the server refuses everyone else, so the controls say so up front
  const locked = c.environment === "live" && !canManageLive(me.role);
  const [replacing, setReplacing] = React.useState(false);
  const [showEvents, setShowEvents] = React.useState(false);
  const url = `/v1/workspaces/${wsId}/payments/connectors/${c.id}`;
  const refresh = () => {
    void queryClient.invalidateQueries({
      queryKey: qk.paymentConnectors(wsId),
    });
    void queryClient.invalidateQueries({ queryKey: qk.connectors(wsId) });
  };

  const rotate = () =>
    run(async () => {
      try {
        const r = await platform.post<{ url: string; secret: string }>(`${url}/webhook-secret`, {});
        onReveal({ name: c.name, url: r.url, secret: r.secret });
      } catch (e) {
        toast.error(describeError(e).title);
      }
    });
  const remove = () =>
    run(async () => {
      try {
        await platform.del(url);
        toast.success(`${c.name} removed`);
      } catch (e) {
        toast.error(describeError(e).title);
      }
      refresh();
    });

  return (
    <section className="min-w-0 space-y-3 rounded-md border p-4" data-testid="payment-connector" data-name={c.name} data-provider={c.provider}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className={cn("min-w-0 truncate", sectionTitleClass)}>{c.name}</h2>
        <Badge variant="outline">{PROVIDER_LABEL[c.provider]}</Badge>
        <Badge
          variant="outline"
          data-testid="payment-env"
          className={c.environment === "live" ? "border-transparent bg-warning-subtle text-warning-foreground" : "border-transparent bg-muted text-muted-foreground"}
        >
          {ENVIRONMENT_LABEL[c.environment]}
        </Badge>
      </div>
      <dl className="grid gap-2 text-sm sm:grid-cols-[8rem_1fr]">
        <dt className="text-muted-foreground">{c.provider === "razorpay" ? "Key id" : "Client id"}</dt>
        <dd className="font-mono text-xs" data-testid="payment-key-hint">
          {c.keyIdHint ?? "-"}
        </dd>
        <dt className="text-muted-foreground">{SECRET_LABEL[c.provider]}</dt>
        <dd className="text-xs text-muted-foreground">Set, write-only</dd>
        <dt className="text-muted-foreground">Webhook URL</dt>
        <dd className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 break-all font-mono text-xs" data-testid="payment-webhook-url">
            {c.webhookUrl}
          </span>
          <CopyButton text={c.webhookUrl} size="icon-xs" variant="ghost" title="Copy webhook URL" onCopied={() => toast.success("Webhook URL copied")} />
        </dd>
      </dl>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy || locked} onClick={() => setReplacing(true)}>
          Replace {SECRET_LABEL[c.provider].toLowerCase()}
        </Button>
        {c.provider === "razorpay" && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || locked}
            onClick={async () => {
              if (
                await confirm({
                  title: `Rotate the webhook secret of ${c.name}?`,
                  description: `A new secret is shown once. The current one keeps working for ${OVERLAP_MINUTES} minutes, so update the provider's webhook settings in that time.`,
                  confirmLabel: "Rotate",
                })
              )
                void rotate();
            }}
          >
            <RefreshCwIcon />
            Rotate webhook secret
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => setShowEvents((v) => !v)} aria-expanded={showEvents}>
          {showEvents ? "Hide" : "Show"} recent webhooks
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto text-destructive hover:text-destructive"
          disabled={busy || locked}
          onClick={async () => {
            if (
              await confirm({
                title: `Remove ${c.name}?`,
                description: "Its stored secrets are deleted and its webhooks stop being accepted. Requests already made stay in the history.",
                confirmLabel: "Remove",
                destructive: true,
              })
            )
              void remove();
          }}
        >
          <Trash2Icon />
          Remove
        </Button>
      </div>
      {locked && (
        <p className="text-xs text-muted-foreground" data-testid="payment-live-locked">
          Only the workspace owner can change or remove a live connector.
        </p>
      )}
      {showEvents && <RecentEvents connectorId={c.id} />}
      {replacing && <ReplaceSecretDialog connector={c} onClose={() => setReplacing(false)} />}
    </section>
  );
}

function RecentEvents({ connectorId }: { connectorId: string }) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const events = useQuery({
    queryKey: qk.paymentEvents(wsId, connectorId),
    staleTime: 0,
    queryFn: () => platform.get<PaymentEventDto[]>(`/v1/workspaces/${wsId}/payments/connectors/${connectorId}/events?limit=20`),
  });
  if (events.isPending) return <Skeleton className="h-16 w-full" />;
  if (events.isError)
    return (
      <p role="alert" className="text-sm text-destructive">
        {describeError(events.error).title}
      </p>
    );
  if (events.data.length === 0)
    return (
      <p className="text-sm text-muted-foreground" data-testid="payment-events-empty">
        No webhooks received yet.
      </p>
    );
  return (
    <div className="space-y-2">
      <div className="flex justify-end">
        <Button size="xs" variant="ghost" disabled={events.isFetching} onClick={() => void events.refetch()}>
          <RefreshCwIcon />
          Refresh
        </Button>
      </div>
      <Table data-testid="payment-events">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Received</TableHead>
            <TableHead>Event</TableHead>
            <TableHead>Outcome</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {events.data.map((e) => (
            <TableRow key={e.id} data-testid="payment-event-row" data-outcome={e.outcome}>
              <TableCell className="py-1.5 text-xs text-muted-foreground" suppressHydrationWarning title={formatDateTime(e.receivedAt)}>
                {relativeTime(e.receivedAt)}
              </TableCell>
              <TableCell className="max-w-48 truncate py-1.5 font-mono text-xs" title={e.eventKey}>
                {e.eventKey}
              </TableCell>
              <TableCell className="py-1.5 text-xs">{OUTCOME_LABEL[e.outcome]}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/** `Field` wires its id and aria props onto the control, so every input prop passes through. */
function SecretInput({
  value,
  onChange,
  ...rest
}: Omit<React.ComponentProps<typeof Input>, "onChange" | "type" | "value"> & {
  value: string;
  onChange: (v: string) => void;
}) {
  // password type, no autofill, no spellcheck: the secret is typed once and never shown again
  return <Input {...rest} type="password" autoComplete="new-password" spellCheck={false} value={value} onChange={(e) => onChange(e.target.value)} data-testid="payment-secret-input" />;
}

function ReplaceSecretDialog({ connector: c, onClose }: { connector: PaymentConnectorDto; onClose: () => void }) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const { busy, run } = useLock();
  const [secret, setSecret] = React.useState("");
  const [shown, setShown] = React.useState(false);
  const [refused, setRefused] = React.useState<string | null>(null);
  const problem = replaceSecretError(secret);
  const submit = () =>
    run(async () => {
      setShown(true);
      if (problem) return;
      try {
        await platform.put(`/v1/workspaces/${wsId}/payments/connectors/${c.id}/secret`, { secret });
        toast.success(`${SECRET_LABEL[c.provider]} replaced`);
        onClose();
      } catch (e) {
        setRefused(describeError(e).title);
      }
    });
  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="min-w-0 sm:max-w-md [&>*]:min-w-0">
        <DialogHeader>
          <DialogTitle>Replace {SECRET_LABEL[c.provider].toLowerCase()}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {c.name}. {c.provider === "cashfree" ? `The old secret keeps working for ${OVERLAP_MINUTES} minutes.` : "The old secret stops working at once."}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-3" noValidate onSubmit={(e) => (e.preventDefault(), void submit())}>
          <Field label={`New ${SECRET_LABEL[c.provider].toLowerCase()}`} required error={shown ? (problem ?? undefined) : undefined}>
            <SecretInput value={secret} onChange={(v) => (setSecret(v), setRefused(null))} disabled={busy} autoFocus />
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
            <Button type="submit" disabled={busy}>
              {busy && <Loader2Icon className="animate-spin" />}
              Replace secret
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function InstallDialog({ onClose, onReveal }: { onClose: () => void; onReveal: (r: WebhookReveal) => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId, me } = useWorkspace();
  const { busy, run } = useLock();
  const environments = canManageLive(me.role) ? PAYMENT_ENVIRONMENTS : PAYMENT_ENVIRONMENTS.filter((e) => e !== "live");
  const [provider, setProvider] = React.useState<PaymentProvider>("razorpay");
  const [environment, setEnvironment] = React.useState<PaymentEnvironment>("sandbox");
  const [name, setName] = React.useState("");
  const [keyId, setKeyId] = React.useState("");
  const [secret, setSecret] = React.useState("");
  const [shown, setShown] = React.useState(false);
  const [refused, setRefused] = React.useState<string | null>(null);
  const fieldErrors = installFieldErrors({
    provider,
    environment,
    name,
    keyId,
    secret,
  });
  const hasProblem = Object.keys(fieldErrors).length > 0;
  const edit =
    <T,>(set: (v: T) => void) =>
    (v: T) => (set(v), setRefused(null));

  const install = () =>
    run(async () => {
      setShown(true);
      if (hasProblem) return;
      const body: InstallPaymentConnectorBody = {
        provider,
        environment,
        name: name.trim(),
        keyId: keyId.trim(),
        secret,
      };
      try {
        const out = await platform.post<InstallPaymentConnectorResult>(`/v1/workspaces/${wsId}/payments/connectors`, body);
        void queryClient.invalidateQueries({
          queryKey: qk.paymentConnectors(wsId),
        });
        void queryClient.invalidateQueries({ queryKey: qk.connectors(wsId) });
        toast.success(`${PROVIDER_LABEL[provider]} installed`);
        // Razorpay: the generated webhook secret is in the answer, once
        if (out.webhook?.secret)
          onReveal({
            name: out.name,
            url: out.webhook.url,
            secret: out.webhook.secret,
          });
        onClose();
      } catch (e) {
        setRefused(describeError(e).title);
      }
    });

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="min-w-0 sm:max-w-lg [&>*]:min-w-0">
        <DialogHeader>
          <DialogTitle>Install payment provider</DialogTitle>
          <DialogDescription>The secret is stored encrypted and can only be replaced afterwards, never read.</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" noValidate onSubmit={(e) => (e.preventDefault(), void install())}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Provider" htmlFor="pay-provider">
              <Select value={provider} onValueChange={(v) => edit(setProvider)(v as PaymentProvider)} disabled={busy}>
                <SelectTrigger id="pay-provider" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PAYMENT_PROVIDERS.map((p) => (
                    <SelectItem key={p} value={p}>
                      {PROVIDER_LABEL[p]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field
              label="Environment"
              htmlFor="pay-environment"
              help={canManageLive(me.role) ? (environment === "live" ? "Live needs the server to allow live payments." : undefined) : "Only the workspace owner can install a live connector."}
            >
              <Select value={environment} onValueChange={(v) => edit(setEnvironment)(v as PaymentEnvironment)} disabled={busy}>
                <SelectTrigger id="pay-environment" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {environments.map((e) => (
                    <SelectItem key={e} value={e}>
                      {ENVIRONMENT_LABEL[e]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <Field label="Name" required error={shown ? fieldErrors.name : undefined}>
            <Input value={name} maxLength={80} autoFocus disabled={busy} onChange={(e) => edit(setName)(e.target.value)} placeholder="Razorpay main" />
          </Field>
          <Field label={provider === "razorpay" ? "Key id" : "Client id"} required help={KEY_ID_HINT[provider]} error={shown ? fieldErrors.keyId : undefined}>
            <Input value={keyId} maxLength={128} disabled={busy} autoComplete="off" spellCheck={false} onChange={(e) => edit(setKeyId)(e.target.value)} />
          </Field>
          <Field label={SECRET_LABEL[provider]} required error={shown ? fieldErrors.secret : undefined}>
            <SecretInput value={secret} onChange={edit(setSecret)} disabled={busy} />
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
            <Button type="submit" disabled={busy}>
              {busy && <Loader2Icon className="animate-spin" />}
              Install
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
