"use client";

// Connector settings: identity, base URL, auth (type + config), default headers, timeout, and the write-only secret.
// Edits are a draft saved with an explicit Save. The draft is held above unmounts while unsaved. Changing the host of
// a connector that has a secret asks first (the server drops the secret when the origin changes) and the page then
// shows the refetched state. The secret never enters a draft, the query cache, a URL, a toast or a log.
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { KeyRoundIcon, Loader2Icon, SaveIcon, Trash2Icon } from "lucide-react";
import type { AuthType, ConnectorDTO } from "@wb/types";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Switch } from "@wb/ui/components/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Textarea } from "@wb/ui/components/textarea";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import type { RunBusy } from "./busy";
import { connectorKey, dropHeld, getHeld, holdDraft } from "./held";
import { saveToast, secretClearReason, type SecretClearReason } from "./host-change";
import { refusalText } from "./refusal";
import { AUTH_TYPES, connectorDirty, connectorDraftOf, connectorIssues, connectorPatchOf, normalizeBaseUrl, stringMap, type ConnectorDraft } from "./model";
import { JsonField, PanelSection, SecretBadge } from "./shared";
import { sectionTitleClass } from "@wb/ui/lib/typography";

type Props = { connector: ConnectorDTO; manage: boolean; busy: string | null; run: RunBusy; onDirtyChange: (dirty: boolean) => void; onDeleted: () => void };

export function ConnectorSettings({ connector, manage, busy, run, onDirtyChange, onDeleted }: Props) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const { wsId } = useWorkspace();
  const key = connectorKey(connector.id);

  const [draft, setDraft] = React.useState<ConnectorDraft>(() => getHeld<ConnectorDraft>(key) ?? connectorDraftOf(connector));
  const [restored] = React.useState(() => getHeld(key) !== undefined);
  const [invalidBy, setInvalidBy] = React.useState<Record<string, boolean>>({});
  const invalid = Object.values(invalidBy).some(Boolean);
  const markInvalid = React.useMemo(() => ({ headers: (v: boolean) => setInvalidBy((m) => (m.headers === v ? m : { ...m, headers: v })) }), []);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [saveError, setSaveError] = React.useState<string | null>(null);
  // Bumped when the secret becomes cleared by a save: the secret box remounts, empty.
  const [secretBox, setSecretBox] = React.useState(0);
  // Bumped on Discard: JSON fields drop their text, even invalid text that equals nothing in the draft.
  const [resetKey, setResetKey] = React.useState(0);
  const saving = React.useRef(false);

  const dirty = connectorDirty(connector, draft) || invalid;
  const locked = !manage || busy !== null;

  // The server copy changed (a save, the secret cleared or set, another tab) and there are no local edits: follow it.
  const serverText = JSON.stringify(connector);
  const [seen, setSeen] = React.useState(serverText);
  if (seen !== serverText) {
    setSeen(serverText);
    if (!connectorDirty(connector, draft) && !invalid) setDraft(connectorDraftOf(connector));
  }

  React.useEffect(() => {
    holdDraft(key, dirty, draft);
  }, [key, dirty, draft]);
  React.useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  const edit = (change: Partial<ConnectorDraft>) => {
    if (locked) return;
    setDraft((d) => ({ ...d, ...change }));
    setErrors({});
    setSaveError(null);
  };

  async function save() {
    if (locked || !dirty || saving.current) return;
    saving.current = true;
    try {
      await saveInner();
    } finally {
      saving.current = false;
    }
  }

  async function saveInner() {
    if (invalid) {
      setSaveError("Fix the highlighted fields first");
      return;
    }
    const found = connectorIssues(draft);
    if (Object.keys(found).length > 0) {
      setErrors(found);
      return;
    }
    const patch = connectorPatchOf(connector, draft);
    if (!patch) return;
    // The server also clears the secret when the auth type or config changes. Ask with the freshest hasSecret: the
    // cached copy may be stale (another tab set or cleared it), so refetch first and read it from the cache.
    let reason: SecretClearReason | null = null;
    if (patch.baseUrl !== undefined || patch.authType !== undefined || patch.authConfig !== undefined) {
      let copy: ConnectorDTO = connector;
      try {
        copy = await queryClient.fetchQuery({ queryKey: qk.connector(connector.id), queryFn: () => platform.get<ConnectorDTO>(`/v1/connectors/${connector.id}`), staleTime: 0 });
      } catch {
        // Offline or refused: fall back to what is cached.
        copy = queryClient.getQueryData<ConnectorDTO>(qk.connector(connector.id)) ?? connector;
      }
      reason = secretClearReason(copy.baseUrl, patch, copy.hasSecret);
    }
    if (reason !== null) {
      const ok = await confirm({
        title: reason === "host" ? "Change the host?" : "Change the authentication?",
        description:
          reason === "host"
            ? "The saved secret is only sent to the host it was set for, so changing the host clears it. You will need to set it again."
            : "Changing the authentication type or its settings clears the saved secret. You will need to set it again.",
        confirmLabel: "Save and clear secret",
        destructive: true,
      });
      if (!ok) return;
    }
    if (patch.key !== undefined) {
      const ok = await confirm({
        title: `Rename the key to "${patch.key}"?`,
        description: `Forms call operations as ${connector.key}.<operation>. Update every form that uses this connector, or they stop working.`,
        confirmLabel: "Rename",
      });
      if (!ok) return;
    }
    const snapshot = draft;
    await run("save", async () => {
      try {
        const saved = await platform.patch<ConnectorDTO>(`/v1/connectors/${connector.id}`, patch);
        queryClient.setQueryData(qk.connector(connector.id), saved);
        queryClient.setQueryData<ConnectorDTO[]>(qk.connectors(wsId), (old) => old?.map((c) => (c.id === saved.id ? saved : c)));
        // The server is the judge of the secret (it drops it when the origin changed): refetch and show that.
        void queryClient.invalidateQueries({ queryKey: qk.connector(connector.id) });
        void queryClient.invalidateQueries({ queryKey: qk.connectors(wsId) });
        setSaveError(null);
        setErrors({});
        setDraft((cur) => (cur === snapshot ? connectorDraftOf(saved) : cur));
        const note = saveToast(reason, connector.hasSecret, saved.hasSecret);
        if (note.level === "warning") {
          setSecretBox((n) => n + 1);
          toast.warning(note.text);
        } else toast.success(note.text);
      } catch (e) {
        const err = asPlatformError(e);
        if (err?.code === "duplicate_key") setErrors({ key: describeError(e).title });
        else if (err?.code === "invalid_url") setErrors({ baseUrl: describeError(e).title });
        else setSaveError(refusalText(e));
      }
    });
  }

  async function remove() {
    if (locked) return;
    const ok = await confirm({
      title: `Delete "${connector.name}"?`,
      description: "Its operations and secret are deleted too. Forms that call them will fail. Past calls stay in the log.",
      confirmLabel: "Delete connector",
      destructive: true,
    });
    if (!ok) return;
    await run("delete", async () => {
      try {
        await platform.del(`/v1/connectors/${connector.id}`);
        dropHeld(key);
        void queryClient.invalidateQueries({ queryKey: qk.connectors(wsId) });
        toast.success("Connector deleted");
        onDeleted();
      } catch (e) {
        toast.error(describeError(e).title);
      }
    });
  }

  const secretLabel = draft.authType === "basic" ? "Password" : draft.authType === "bearer" ? "Token" : draft.authType === "oauth2_client_credentials" ? "Client secret" : "API key";
  const authChanged = draft.authType !== connector.authType;
  return (
    <div className="mx-auto w-full max-w-2xl space-y-3" data-testid="connector-settings">
      {restored && dirty && (
        <p data-testid="draft-restored" className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
          Your earlier unsaved changes are back. Discard drops them.
        </p>
      )}
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        className="overflow-hidden rounded-lg border bg-background"
      >
        <PanelSection title="Connector">
          <div className="grid grid-cols-[minmax(0,1fr)_12rem] gap-3">
            <Field label="Name" htmlFor="cs-name" error={errors.name}>
              <Input id="cs-name" disabled={locked} autoComplete="off" aria-invalid={!!errors.name} value={draft.name} onChange={(e) => edit({ name: e.target.value })} />
            </Field>
            <Field label="Key" htmlFor="cs-key" error={errors.key}>
              <Input id="cs-key" disabled={locked} autoComplete="off" className="font-mono text-xs md:text-xs" aria-invalid={!!errors.key} value={draft.key} onChange={(e) => edit({ key: e.target.value })} />
            </Field>
          </div>
          <div className="flex items-start gap-2">
            <Switch id="cs-enabled" aria-describedby="cs-enabled-help" disabled={locked} checked={draft.enabled} onCheckedChange={(v) => edit({ enabled: v })} data-testid="connector-enabled" />
            <div className="space-y-0.5">
              <Label htmlFor="cs-enabled" className="text-sm">
                Active
              </Label>
              <p id="cs-enabled-help" className="text-xs text-muted-foreground">When off, forms and workflows that call this connector are refused. Its operations and secret are kept.</p>
            </div>
          </div>
          <Field label="Description" htmlFor="cs-desc">
            <Textarea id="cs-desc" rows={2} className="min-h-0" disabled={locked} value={draft.description} onChange={(e) => edit({ description: e.target.value })} />
          </Field>
          <div className="grid grid-cols-[minmax(0,1fr)_9rem] gap-3">
            <Field label="Base URL" htmlFor="cs-url" error={errors.baseUrl} help="https:// is required outside local development.">
              <Input id="cs-url" disabled={locked} autoComplete="off" spellCheck={false} className="font-mono text-xs md:text-xs" aria-invalid={!!errors.baseUrl} value={draft.baseUrl} onChange={(e) => edit({ baseUrl: e.target.value })} />
            </Field>
            <Field label="Timeout (ms)" htmlFor="cs-timeout" error={errors.timeoutMs}>
              <Input id="cs-timeout" disabled={locked} inputMode="numeric" className="tabular-nums" aria-invalid={!!errors.timeoutMs} value={draft.timeoutMs} onChange={(e) => edit({ timeoutMs: e.target.value })} />
            </Field>
          </div>
        </PanelSection>

        <PanelSection title="Authentication">
          <div className="grid grid-cols-2 gap-3">
            <Field label="Type" htmlFor="cs-auth">
              <Select value={draft.authType} disabled={locked} onValueChange={(v) => edit({ authType: v as AuthType })}>
                <SelectTrigger id="cs-auth" className="w-full" data-testid="auth-type">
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
            {draft.authType === "api_key_header" && (
              <Field label="Header name" htmlFor="cs-header">
                <Input id="cs-header" disabled={locked} autoComplete="off" className="font-mono text-xs md:text-xs" placeholder="X-API-Key" value={draft.header} onChange={(e) => edit({ header: e.target.value })} />
              </Field>
            )}
            {draft.authType === "api_key_query" && (
              <Field label="Query parameter" htmlFor="cs-param">
                <Input id="cs-param" disabled={locked} autoComplete="off" className="font-mono text-xs md:text-xs" placeholder="api_key" value={draft.param} onChange={(e) => edit({ param: e.target.value })} />
              </Field>
            )}
            {draft.authType === "oauth2_client_credentials" && (
              <>
                <Field className="col-span-2" label="Token URL" htmlFor="cs-token-url" error={errors.tokenUrl} help={draft.clientIdLink ? "Locked while the client id is linked to a secret: change it with a config apply." : "Where the client id and secret are exchanged for an access token."}>
                  <Input id="cs-token-url" disabled={locked || draft.clientIdLink !== ""} autoComplete="off" spellCheck={false} className="font-mono text-xs md:text-xs" placeholder="https://auth.example.com/oauth/token" value={draft.tokenUrl} onChange={(e) => edit({ tokenUrl: e.target.value })} />
                </Field>
                <Field label="Client ID" htmlFor="cs-client-id" error={errors.clientId}>
                  {draft.clientIdLink ? (
                    <Input id="cs-client-id" readOnly disabled autoComplete="off" className="font-mono text-xs md:text-xs" value={`linked to secret ${draft.clientIdLink}`} />
                  ) : (
                    <Input id="cs-client-id" disabled={locked} autoComplete="off" spellCheck={false} className="font-mono text-xs md:text-xs" value={draft.clientId} onChange={(e) => edit({ clientId: e.target.value })} />
                  )}
                </Field>
                <Field label="Scope (optional)" htmlFor="cs-scope" help="Space-separated.">
                  <Input id="cs-scope" disabled={locked} autoComplete="off" spellCheck={false} className="font-mono text-xs md:text-xs" value={draft.scope} onChange={(e) => edit({ scope: e.target.value })} />
                </Field>
              </>
            )}
            {draft.authType === "basic" && (
              <Field label="Username" htmlFor="cs-user">
                <Input id="cs-user" disabled={locked} autoComplete="off" value={draft.username} onChange={(e) => edit({ username: e.target.value })} />
              </Field>
            )}
          </div>
          {authChanged && <p className="text-xs text-muted-foreground">Save to apply the new authentication type.</p>}
        </PanelSection>

        <PanelSection title="Default headers" description="Sent with every operation (operations can override them). Values are text templates.">
          <JsonField
            holdKey={key}
            resetKey={resetKey}
            label="Default headers"
            value={draft.defaultHeaders}
            disabled={locked}
            placeholder={'{"Accept": "application/json"}'}
            onInvalid={markInvalid.headers}
            accept={(v) => (stringMap(v) === null ? "An object with text values" : null)}
            onCommit={(v) => edit({ defaultHeaders: stringMap(v) ?? {} })}
          />
        </PanelSection>

        {manage && (
          <div className="flex items-center gap-2 border-t bg-muted/30 px-4 py-3">
            <Button type="button" size="sm" variant="ghost" className="text-destructive hover:text-destructive" disabled={busy !== null} onClick={() => void remove()}>
              <Trash2Icon />
              Delete connector
            </Button>
            <span data-testid="settings-state" role="status" className="ml-auto text-xs text-muted-foreground">{dirty ? "Unsaved changes" : ""}</span>
            {dirty && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onClick={() => {
                  setDraft(connectorDraftOf(connector));
                  setResetKey((n) => n + 1);
                  setErrors({});
                  setSaveError(null);
                  dropHeld(key);
                }}
              >
                Discard
              </Button>
            )}
            <Button type="submit" size="sm" disabled={busy !== null || !dirty} data-testid="connector-save">
              {busy === "save" ? <Loader2Icon className="animate-spin" /> : <SaveIcon />}
              Save
            </Button>
          </div>
        )}
        {saveError && <p role="alert" className="border-t px-4 py-2 text-sm text-destructive">{saveError}</p>}
      </form>

      {connector.authType !== "none" && draft.authType !== "none" && (
        // The key changes on every host/auth keystroke on purpose: the typed secret must not survive a target change.
        <SecretSection key={`${secretBox}|${normalizeBaseUrl(draft.baseUrl)}|${draft.authType}`} connector={connector} label={secretLabel} manage={manage} blocked={dirty || authChanged} busy={busy} run={run} />
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------------------ secret

/**
 * The connector secret: write-only. The typed value is component state only (never a draft, the query cache, a URL, a
 * toast or a log), the box is emptied after a save, and a refusal shows the catalog title, never the server's text.
 * Blocked while the settings above have unsaved edits (a host change would race the secret) and while anything else runs.
 */
function SecretSection({ connector, label, manage, blocked, busy, run }: { connector: ConnectorDTO; label: string; manage: boolean; blocked: boolean; busy: string | null; run: RunBusy }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const { wsId } = useWorkspace();
  const [secret, setSecret] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const disabled = !manage || blocked || busy !== null;

  const refresh = (hasSecret: boolean) => {
    queryClient.setQueryData<ConnectorDTO>(qk.connector(connector.id), (old) => (old ? { ...old, hasSecret } : old));
    queryClient.setQueryData<ConnectorDTO[]>(qk.connectors(wsId), (old) => old?.map((c) => (c.id === connector.id ? { ...c, hasSecret } : c)));
    void queryClient.invalidateQueries({ queryKey: qk.connector(connector.id) });
    void queryClient.invalidateQueries({ queryKey: qk.connectors(wsId) });
  };

  async function save() {
    if (disabled || secret.length === 0) return;
    const value = secret;
    setError(null);
    await run("secret", async () => {
      try {
        await platform.put(`/v1/connectors/${connector.id}/secret`, { secret: value });
        refresh(true);
        toast.success("Secret saved");
        if (mounted.current) setSecret("");
      } catch (e) {
        if (mounted.current) setError(describeError(e).title);
      }
    });
  }

  async function clear() {
    if (disabled) return;
    const ok = await confirm({ title: "Clear the secret?", description: "Calls go out without credentials until you set it again.", confirmLabel: "Clear", destructive: true });
    if (!ok) return;
    setError(null);
    await run("secret", async () => {
      try {
        await platform.del(`/v1/connectors/${connector.id}/secret`);
        refresh(false);
        toast.success("Secret cleared");
      } catch (e) {
        if (mounted.current) setError(describeError(e).title);
      }
    });
  }

  return (
    <section className="space-y-2 rounded-lg border bg-background p-4" aria-label="Connector secret">
      <div className="flex items-center gap-2">
        <KeyRoundIcon className="size-4 text-muted-foreground" />
        <h3 className={sectionTitleClass}>{label}</h3>
        <SecretBadge set={connector.hasSecret} data-testid="secret-state" />
      </div>
      {manage && (
        <Field label={`New ${label.toLowerCase()}`} htmlFor="connector-secret" help={blocked ? "Save the settings above first." : "Stored encrypted and never shown again. Saving replaces the old one."} error={error ?? undefined}>
          <div className="flex gap-2">
            <Input
              id="connector-secret"
              type="password"
              autoComplete="new-password"
              autoCapitalize="off"
              spellCheck={false}
              placeholder={connector.hasSecret ? "Enter a new value to replace it" : undefined}
              value={secret}
              disabled={disabled}
              onChange={(e) => {
                setSecret(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void save();
                }
              }}
            />
            <Button type="button" variant="outline" disabled={disabled || secret.length === 0} onClick={() => void save()}>
              {connector.hasSecret ? "Replace secret" : "Save secret"}
            </Button>
            {connector.hasSecret && (
              <Button type="button" variant="ghost" className="text-destructive hover:text-destructive" disabled={disabled} onClick={() => void clear()}>
                Clear
              </Button>
            )}
          </div>
        </Field>
      )}
    </section>
  );
}
