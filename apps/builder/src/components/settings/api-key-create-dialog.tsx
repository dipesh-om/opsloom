"use client";

// "Create key" button and dialog: a name, the scopes, an expiry and the signing mode. The result shows the key (and the
// signing secret when signing is on) once; closing the dialog discards them. Closing mid-request is blocked so a created
// key's secret is never lost.
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { KeyRoundIcon, Loader2Icon } from "lucide-react";
import { API_KEY_DEFAULT_EXPIRY_DAYS, API_KEY_MAX_EXPIRY_DAYS, API_KEY_SCOPES, API_KEY_SIGNING_MODES, type ApiKeyScope, type ApiKeySigningMode, type CreateApiKeyRequest, type CreatedApiKeyDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Field } from "@wb/ui/blocks/field";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { ApiKeySecrets } from "./api-key-secrets";
import { createKeyError, parseExpiryDays, SCOPE_LABEL, SIGNING_HELP, SIGNING_LABEL } from "./api-keys-view";
import { useLock } from "./use-lock";

export function ApiKeyCreateDialog() {
  const [open, setOpen] = React.useState(false);
  const [sending, setSending] = React.useState(false);
  return (
    <Dialog open={open} onOpenChange={(o) => (o || !sending) && setOpen(o)}>
      <DialogTrigger asChild>
        <Button size="sm">
          <KeyRoundIcon />
          Create key
        </Button>
      </DialogTrigger>
      <DialogContent className="min-w-0 sm:max-w-lg [&>*]:min-w-0">{open && <CreateForm onDone={() => setOpen(false)} onSending={setSending} />}</DialogContent>
    </Dialog>
  );
}

function CreateForm({ onDone, onSending }: { onDone: () => void; onSending: (b: boolean) => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const { busy, run } = useLock();
  React.useEffect(() => {
    onSending(busy);
    return () => onSending(false);
  }, [busy, onSending]);
  const [name, setName] = React.useState("");
  const [scopes, setScopes] = React.useState<ApiKeyScope[]>([]);
  const [days, setDays] = React.useState(String(API_KEY_DEFAULT_EXPIRY_DAYS));
  const [signing, setSigning] = React.useState<ApiKeySigningMode>("off");
  const [shown, setShown] = React.useState(false);
  const [refused, setRefused] = React.useState<string | null>(null);
  // The secrets live only here: this form unmounting on close discards them.
  const [created, setCreated] = React.useState<CreatedApiKeyDTO | null>(null);
  const expiresInDays = parseExpiryDays(days);
  const problem = createKeyError({ name, scopes, expiresInDays });

  const toggle = (s: ApiKeyScope, on: boolean) => {
    setScopes((cur) => API_KEY_SCOPES.filter((x) => x !== "migration:write").filter((x) => (x === s ? on : cur.includes(x))));
    setRefused(null);
  };

  const create = () =>
    run(async () => {
      setShown(true);
      if (problem || expiresInDays === null) return;
      const body: CreateApiKeyRequest = { name: name.trim(), scopes, expiresInDays, signing };
      try {
        const out = await platform.post<CreatedApiKeyDTO>(`/v1/workspaces/${wsId}/api-keys`, body);
        void queryClient.invalidateQueries({ queryKey: qk.apiKeys(wsId) });
        toast.success("API key created");
        setCreated(out);
      } catch (e) {
        setRefused(describeError(e).title);
      }
    });

  if (created) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{created.name}</DialogTitle>
          <DialogDescription>Send the key as <code className="font-mono">Authorization: Bearer &lt;key&gt;</code>. It cannot be shown again.</DialogDescription>
        </DialogHeader>
        <ApiKeySecrets secrets={[{ label: "API key", value: created.key }, ...(created.signingSecret ? [{ label: "Signing secret", value: created.signingSecret }] : [])]} />
        <DialogFooter>
          <Button onClick={onDone}>I have saved {created.signingSecret ? "them" : "it"}</Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Create API key</DialogTitle>
        <DialogDescription>A key belongs to this workspace and holds a fixed set of scopes. The secret is shown once, after you create it.</DialogDescription>
      </DialogHeader>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
        noValidate
      >
        <Field label="Name" required error={shown && !name.trim() ? "Give the key a name" : undefined}>
          <Input value={name} maxLength={80} autoFocus disabled={busy} onChange={(e) => (setName(e.target.value), setRefused(null))} placeholder="Partner CRM" />
        </Field>
        <fieldset className="min-w-0 space-y-2" aria-describedby={shown && scopes.length === 0 ? "api-key-scopes-error" : undefined}>
          <legend className="text-sm font-medium">Scopes</legend>
          {API_KEY_SCOPES.filter((s) => s !== "migration:write").map((s) => (
            <div key={s} className="flex min-h-11 items-center gap-2">
              <Checkbox id={`scope-${s}`} checked={scopes.includes(s)} disabled={busy} onCheckedChange={(v) => toggle(s, v === true)} />
              <Label htmlFor={`scope-${s}`} className="min-h-11 flex-1 items-center text-sm font-normal">
                {SCOPE_LABEL[s]} <span className="font-mono text-xs text-muted-foreground">{s}</span>
              </Label>
            </div>
          ))}
          {shown && scopes.length === 0 && (
            <p id="api-key-scopes-error" className="text-xs text-destructive">
              Pick at least one scope
            </p>
          )}
        </fieldset>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Expires in (days)" help={`1 to ${API_KEY_MAX_EXPIRY_DAYS}`} error={shown && expiresInDays === null ? "Enter whole days" : shown && problem?.startsWith("Expiry") ? problem : undefined}>
            <Input inputMode="numeric" value={days} disabled={busy} onChange={(e) => (setDays(e.target.value), setRefused(null))} />
          </Field>
          <Field label="Request signing" help={SIGNING_HELP[signing]} htmlFor="api-key-signing">
            <Select value={signing} onValueChange={(v) => setSigning(v as ApiKeySigningMode)} disabled={busy}>
              <SelectTrigger id="api-key-signing" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {API_KEY_SIGNING_MODES.map((m) => (
                  <SelectItem key={m} value={m}>
                    {SIGNING_LABEL[m]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
        {refused && (
          <p role="alert" className="text-sm text-destructive">
            {refused}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onDone} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy && <Loader2Icon className="animate-spin" />}
            Create key
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
