"use client";

// Settings > Email (A7): the workspace's own outgoing mail server. Needs `manage_integrations`, as the server does.
// The password is write-only: it is never shown, only "set" / "not set" with a way to replace or remove it, and the
// username comes back masked. Saving never connects (the server only stores it); the test slot below is for part 2.
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2Icon } from "lucide-react";
import { type EmailSettings, type EmailSettingsSecurity } from "@wb/types";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@wb/ui/components/alert-dialog";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Field } from "@wb/ui/blocks/field";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { PORTS, SECURITY_LABEL, draftOf, failureOf, firstInvalid, isUnsaved, lastTestLabel, putBodyOf, sourceLabel, validate, type EmailDraft, type EmailErrors } from "./email-settings-view";
import { NoAccess, SettingsTabs } from "./shared";
import { useLock } from "./use-lock";

const FIELD_ID: Record<keyof EmailErrors, string> = { host: "email-host", port: "email-port", security: "email-security", from: "email-from", username: "email-username", password: "email-password" };

export function EmailSettingsPage() {
  const platform = usePlatform();
  const { wsId, can, base } = useWorkspace();
  const allowed = can("manage_integrations");
  const q = useQuery({ queryKey: qk.emailSettings(wsId), enabled: allowed, queryFn: () => platform.get<EmailSettings>(`/v1/workspaces/${wsId}/email-settings`) });
  const crumbs = [{ label: "Settings", href: `${base}/settings/email` }, { label: "Email" }];
  return (
    <>
      <PageHeader crumbs={crumbs} />
      <SettingsTabs />
      {!allowed ? (
        <NoAccess what="Email settings" needs="manage_integrations" />
      ) : q.isPending ? (
        <div className="max-w-3xl space-y-3 p-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-12" />
          ))}
        </div>
      ) : q.isError ? (
        <p className="p-4 text-sm text-destructive">{describeError(q.error).title}</p>
      ) : (
        <EmailForm key={wsId} stored={q.data} />
      )}
    </>
  );
}

function EmailForm({ stored }: { stored: EmailSettings }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const { busy, run } = useLock();
  const [draft, setDraft] = React.useState<EmailDraft>(() => draftOf(stored));
  const [shown, setShown] = React.useState(false);
  const [serverError, setServerError] = React.useState<{ field?: keyof EmailErrors; message: string } | null>(null);
  // the caller lost the permission (403): nothing here can be saved any more
  const [locked, setLocked] = React.useState(false);
  // where focus goes next (after a refused save, Replace password, a removal); `n` makes a repeat request fire again
  const [focus, setFocus] = React.useState<{ id: string; n: number } | null>(null);
  const focusOn = (id: string) => setFocus((f) => ({ id, n: (f?.n ?? 0) + 1 }));
  // a disabled fieldset (while a request is in flight) cannot take focus: wait for it to settle, and act once per request
  const focused = React.useRef(0);
  React.useEffect(() => {
    if (!focus || busy || focused.current === focus.n) return;
    focused.current = focus.n;
    document.getElementById(focus.id)?.focus();
  }, [focus, busy]);
  const [replacing, setReplacing] = React.useState(!stored.hasPassword);
  const [confirmRemove, setConfirmRemove] = React.useState(false);
  // a refetched revision (another admin, another tab) re-seeds the form, unless this user has edits in progress
  const [seeded, setSeeded] = React.useState(stored);
  const seen = `${stored.revision ?? "none"}:${stored.source}`;
  const [seenKey, setSeenKey] = React.useState(seen);
  if (seen !== seenKey) {
    setSeenKey(seen);
    if (!isUnsaved(seeded, draft)) reseed(stored);
  }
  function reseed(next: EmailSettings) {
    setSeeded(next);
    setDraft(draftOf(next));
    setReplacing(!next.hasPassword);
    setShown(false);
    setServerError(null);
  }
  const edit = (patch: Partial<EmailDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setServerError(null);
  };
  const local = shown ? validate(stored, draft) : {};
  const errors: EmailErrors = { ...local, ...(serverError?.field ? { [serverError.field]: serverError.message } : {}) };
  const unsaved = isUnsaved(stored, draft);
  const own = stored.source === "workspace";

  const refuse = (e: unknown) => {
    const f = failureOf(e);
    setServerError({ field: f.field, message: f.message });
    if (f.locked) setLocked(true);
    if (f.field === "password") setReplacing(true);
    focusOn(f.field ? FIELD_ID[f.field] : "email-error");
  };
  const done = (saved: EmailSettings, message: string) => {
    reseed(saved);
    queryClient.setQueryData(qk.emailSettings(wsId), saved);
    toast.success(message);
  };
  const save = () =>
    run(async () => {
      setShown(true);
      const invalid = validate(stored, draft);
      const first = firstInvalid(invalid);
      if (first) {
        if (first === "password") setReplacing(true);
        focusOn(FIELD_ID[first]);
        return;
      }
      try {
        done(await platform.put<EmailSettings>(`/v1/workspaces/${wsId}/email-settings`, putBodyOf(draft)), "Email settings saved");
      } catch (e) {
        refuse(e);
      }
    });
  const remove = () =>
    run(async () => {
      try {
        done(await platform.del<EmailSettings>(`/v1/workspaces/${wsId}/email-settings`), "Back to the platform sender");
        focusOn("email-sender");
      } catch (e) {
        refuse(e);
      }
    });

  return (
    <form
      className="max-w-3xl"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      data-testid="email-settings-form"
    >
      <fieldset disabled={busy || locked} className="divide-y">
        <Row title="Sender" description="Where this workspace's email goes out from.">
          <div id="email-sender" tabIndex={-1} className="flex flex-wrap items-center gap-2 outline-none">
            <StatusBadge tone={stored.source === "none" ? "warning" : "success"} data-testid="email-source">
              {stored.source === "workspace" ? "Own server" : stored.source === "deployment" ? "Platform sender" : "Not configured"}
            </StatusBadge>
            <p className="text-sm">{sourceLabel(stored.source)}</p>
          </div>
          {stored.updatedAt && (
            <p className="text-xs text-muted-foreground">
              Last changed {new Date(stored.updatedAt).toLocaleString()}
            </p>
          )}
        </Row>
        <Row title="Mail server" description="Saving stores these; it does not connect. Private and internal addresses are refused in production.">
          <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
            <Field label="Host" htmlFor="email-host" error={errors.host}>
              <Input id="email-host" autoComplete="off" maxLength={253} placeholder="smtp.yourcompany.com" value={draft.host} onChange={(e) => edit({ host: e.target.value })} />
            </Field>
            <Field label="Port" htmlFor="email-port" error={errors.port}>
              <Select value={draft.port} onValueChange={(v) => edit({ port: v })}>
                <SelectTrigger id="email-port" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PORTS.map((p) => (
                    <SelectItem key={p} value={String(p)}>
                      {p}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <Field label="Security" htmlFor="email-security" error={errors.security}>
            <Select value={draft.security} onValueChange={(v) => edit({ security: v as EmailSettingsSecurity })}>
              <SelectTrigger id="email-security" className="w-full sm:w-72">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(["tls", "starttls"] as const).map((s) => (
                  <SelectItem key={s} value={s}>
                    {SECURITY_LABEL[s]}
                  </SelectItem>
                ))}
                {stored.security === "plain-local" && <SelectItem value="plain-local">{SECURITY_LABEL["plain-local"]}</SelectItem>}
              </SelectContent>
            </Select>
          </Field>
          <Field label="From" htmlFor="email-from" error={errors.from} help="The address mail is sent from. It must be on your own domain, not the platform's.">
            <Input id="email-from" type="text" inputMode="email" autoComplete="off" placeholder="ops@yourcompany.com" value={draft.from} onChange={(e) => edit({ from: e.target.value })} />
          </Field>
        </Row>
        <Row title="Sign-in" description="Stored sealed. Neither is ever shown again in full.">
          <Field
            label="Username"
            htmlFor="email-username"
            error={errors.username}
            help={stored.username && !draft.clearUsername ? `Current: ${stored.username}. Leave empty to keep it.` : draft.clearUsername ? "Will be removed on save." : "No username set."}
          >
            <Input id="email-username" autoComplete="off" maxLength={256} disabled={draft.clearUsername} placeholder={stored.username ? "Type a new one to replace it" : ""} value={draft.username} onChange={(e) => edit({ username: e.target.value })} />
          </Field>
          {stored.username && (
            <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
              <Checkbox checked={draft.clearUsername} onCheckedChange={(on) => edit({ clearUsername: on === true, username: "" })} />
              Remove the username
            </label>
          )}
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">Password</span>
              <Badge variant="secondary" className="font-normal" data-testid="email-password-state">
                {draft.clearPassword ? "Will be removed" : stored.hasPassword ? "Set" : "Not set"}
              </Badge>
            </div>
            {replacing && !draft.clearPassword ? (
              <Field label={<span className="sr-only">New password</span>} htmlFor="email-password" error={errors.password}>
                <Input id="email-password" type="password" autoComplete="new-password" maxLength={1024} value={draft.password} onChange={(e) => edit({ password: e.target.value })} />
              </Field>
            ) : (
              <div className="flex flex-wrap gap-2">
                {!draft.clearPassword && (
                  <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-0" onClick={() => {
                      setReplacing(true);
                      focusOn("email-password");
                    }}>
                    Replace password
                  </Button>
                )}
                {stored.hasPassword && (
                  <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-0" onClick={() => edit({ clearPassword: !draft.clearPassword, password: "" })}>
                    {draft.clearPassword ? "Keep password" : "Remove password"}
                  </Button>
                )}
              </div>
            )}
            {errors.password && !(replacing && !draft.clearPassword) && (
              <p role="alert" className="text-xs text-destructive">
                {errors.password}
              </p>
            )}
          </div>
        </Row>
        <Row title="Test" description="Sends a message to your own verified address through this server.">
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-0" disabled aria-describedby="email-test-help" data-testid="email-test">
              Send a test to me
            </Button>
            <p id="email-test-help" className="text-xs text-muted-foreground">
              Sending a test isn&apos;t available yet. {lastTestLabel(stored.lastTest)}
            </p>
          </div>
        </Row>
      </fieldset>
      {serverError && !serverError.field && (
        <p id="email-error" tabIndex={-1} role="alert" className="px-4 pb-2 text-xs text-destructive outline-none" data-testid="email-error">
          {serverError.message}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t px-4 py-2">
        {unsaved && (
          <Badge variant="secondary" className="mr-auto font-normal">
            Unsaved changes
          </Badge>
        )}
        {own && (
          <Button type="button" variant="outline" size="sm" className={`min-h-11 sm:min-h-0${unsaved ? "" : " mr-auto"}`} disabled={busy} onClick={() => setConfirmRemove(true)}>
            Use the platform sender
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 sm:min-h-0"
          disabled={!unsaved || busy}
          onClick={() => reseed(stored)}
        >
          Reset
        </Button>
        <Button type="submit" size="sm" className="min-h-11 sm:min-h-0" disabled={busy || locked || !unsaved}>
          {busy && <Loader2Icon className="animate-spin" />}
          Save
        </Button>
      </div>
      <AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Use the platform sender?</AlertDialogTitle>
            <AlertDialogDescription>This removes the workspace&apos;s mail server and its stored password. Email goes out through the platform&apos;s shared sender from now on. Unsaved edits on this page are discarded.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel variant="outline">Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void remove()}>Use the platform sender</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </form>
  );
}

function Row({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-3 border-b px-4 py-4 md:grid-cols-[13rem_1fr]">
      <div>
        <h3 className={sectionTitleClass}>{title}</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="min-w-0 space-y-3">{children}</div>
    </section>
  );
}
