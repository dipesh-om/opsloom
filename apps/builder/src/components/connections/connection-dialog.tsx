"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { ConnectionTestResult, InflowConnection, InflowConnectionInput, InflowConnectorManifest, OAuthStartDTO } from "@wb/types";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Switch } from "@wb/ui/components/switch";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { relativeTime } from "@wb/core/format";
import { useWorkspace } from "@/lib/workspace";
import { useConnections } from "@/components/tables/inflow/use-inflow-data";
import {
  configFields,
  configHelp,
  draftDirty,
  draftFromConnection,
  emptyDraft,
  inputFromDraft,
  isLoopbackHost,
  needsSecret,
  oauthProviderFor,
  patchOf,
  refusalFields,
  safeOauthUrl,
  secretErrorText,
  secretWillClear,
  testView,
  usesOauth,
  withConnector,
  type ConfigField,
  type ConnectionDraft,
} from "./config-form";
import { dropHeld, getHeld, heldKey, holdDraft } from "./held";

const NONE = "__none__";
/** Used to check a connection whose connector this builder has no manifest for: everything else is left to the server. */
const ANY_OBJECT = { type: "object", "x-wb-type": "object" } as const;

/**
 * Create a connection (`connection` null) or edit one. Mounted only while open, so every opening starts clean, except
 * for a draft held above the last close (`held.ts`). Config is non-secret; the secret has its own write-only box.
 */
export function ConnectionDialog({
  connection,
  manifests,
  open,
  onOpenChange,
}: {
  connection: InflowConnection | null;
  manifests: InflowConnectorManifest[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <ConnectionForm initial={connection} manifests={manifests} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

type Errors = { title: string | null; fields: Record<string, string>; general: string[] };
const NO_ERRORS: Errors = { title: null, fields: {}, general: [] };

function ConnectionForm({ initial, manifests, onClose }: { initial: InflowConnection | null; manifests: InflowConnectorManifest[]; onClose: () => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const { wsId } = useWorkspace();
  const connections = useConnections(wsId, true);

  // The connection being edited: the one opened, or the one just created here. The list query is the live copy.
  const [savedId, setSavedId] = React.useState<string | null>(initial?.id ?? null);
  const [fallback, setFallback] = React.useState<InflowConnection | null>(initial);
  const live = (savedId !== null ? connections.data?.find((c) => c.id === savedId) : null) ?? (savedId !== null ? fallback : null);
  const manifestOf = (key: string) => manifests.find((m) => m.key === key);

  const key = heldKey(wsId, savedId);
  const [draft, setDraft] = React.useState<ConnectionDraft>(() => {
    const held = getHeld(heldKey(wsId, initial?.id ?? null));
    if (held) return held;
    const m = initial ? manifestOf(initial.connectorKey) : undefined;
    return initial ? draftFromConnection(initial, m ? configFields(m.configSchema) : []) : emptyDraft("", []);
  });
  const [restored] = React.useState(() => getHeld(heldKey(wsId, initial?.id ?? null)) !== undefined);
  const manifest = manifestOf(live?.connectorKey ?? draft.connectorKey);
  const fields = React.useMemo(() => (manifest ? configFields(manifest.configSchema) : []), [manifest]);
  const help = React.useMemo(() => (manifest ? configHelp(manifest.configSchema) : {}), [manifest]);
  const savedDraft = React.useMemo(() => (live ? draftFromConnection(live, fields) : emptyDraft(draft.connectorKey, fields)), [live, fields, draft.connectorKey]);
  const dirty = draftDirty(draft, savedDraft);

  const [errors, setErrors] = React.useState<Errors>(NO_ERRORS);
  // A refused or failed save counts as unsaved even when the draft equals the saved one again.
  const [failed, setFailed] = React.useState(false);
  const [saving, setSaving] = React.useState(false);

  // The draft is held above the unmount while it is unsaved; the page warns before it is left.
  // Never a draft of a saved connection whose manifest is unknown: its fields could not be shown, so it is not a draft.
  const holdable = manifest !== undefined || live === null;
  React.useEffect(() => {
    if (holdable) holdDraft(key, dirty || failed, draft);
  }, [key, dirty, failed, draft, holdable]);

  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // One counter for everything that makes a test answer stale (a save, a new secret): an answer that was asked for before
  // the counter moved is dropped, and a shown one disappears.
  const tickRef = React.useRef(0);
  const [tick, setTick] = React.useState(0);
  const bump = React.useCallback(() => {
    tickRef.current++;
    setTick(tickRef.current);
  }, []);

  const edit = (change: (d: ConnectionDraft) => ConnectionDraft) => {
    setDraft(change);
    setErrors(NO_ERRORS);
  };

  // A secret PUT in flight: the config cannot be saved meanwhile (its origin rule would race the secret).
  const [secretBusy, setSecretBusy] = React.useState(false);
  const secretBusyRef = React.useRef(false);
  const onSecretBusy = React.useCallback((b: boolean) => {
    secretBusyRef.current = b;
    setSecretBusy(b);
  }, []);
  // Bumped when a config save clears the secret: the secret box remounts, empty.
  const [secretBox, setSecretBox] = React.useState(0);

  const canSubmit = !saving && !secretBusy && (live !== null ? dirty : draft.connectorKey !== "");

  async function save() {
    if (saving || secretBusyRef.current) return;
    const m = manifest;
    const parsed = inputFromDraft(draft, fields, m?.configSchema ?? ANY_OBJECT);
    if (!parsed.ok) {
      setErrors({ title: null, fields: parsed.errors, general: parsed.general });
      return;
    }
    const input: InflowConnectionInput = parsed.input;
    const patch = live ? patchOf(live, input) : null;
    if (live && !patch) return;
    // A secret being saved counts as present, so the confirmation below cannot be skipped by racing it.
    const clears = !!live && !!patch?.config && secretWillClear({ ...live, hasSecret: live.hasSecret || secretBusyRef.current }, patch.config);
    if (live && patch?.config && clears) {
      const ok = await confirm({
        title: "Replace the base URL?",
        description: "The saved secret is only sent to the URL it was set for, so changing the address clears it. You will need to enter it again.",
        confirmLabel: "Save and clear secret",
        destructive: true,
      });
      if (!ok) return;
    }
    setSaving(true);
    bump();
    if (clears) setSecretBox((n) => n + 1);
    const snapshot = draft;
    const wasNew = live === null;
    try {
      const saved = live && patch ? await platform.patch<InflowConnection>(`/v1/inflow/connections/${live.id}`, patch) : await platform.post<InflowConnection>(`/v1/workspaces/${wsId}/inflow/connections`, input);
      // The list learns of it at once (no secret or oauth material is in a DTO), then refetches.
      queryClient.setQueryData<InflowConnection[]>(qk.connections(wsId), (old) => (old ? (old.some((c) => c.id === saved.id) ? old.map((c) => (c.id === saved.id ? saved : c)) : [...old, saved]) : old));
      void queryClient.invalidateQueries({ queryKey: qk.connections(wsId) });
      if (wasNew) dropHeld(heldKey(wsId, null));
      if (!mounted.current) return;
      setFallback(saved);
      setSavedId(saved.id);
      setFailed(false);
      setErrors(NO_ERRORS);
      // Typing that went on while the request ran stays; otherwise the form shows what the server saved.
      setDraft((cur) => (cur === snapshot ? draftFromConnection(saved, fields) : cur));
      toast.success(wasNew ? "Connection created" : "Connection saved");
    } catch (e) {
      if (!mounted.current) return;
      const r = refusalFields(e, fields);
      setFailed(true);
      setErrors({ title: r.title, fields: r.fields, general: r.general });
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  function cancel() {
    dropHeld(key);
    onClose();
  }

  const editing = live !== null;
  // A title that a field already shows (a duplicate name) is not said twice.
  const showTitle = errors.title !== null && !Object.values(errors.fields).includes(errors.title);
  return (
    <form
      className="space-y-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>{editing ? "Edit connection" : "New connection"}</DialogTitle>
        <DialogDescription>
          {editing
            ? "Settings are not secret and are shown as typed. The secret is set separately and never shown again."
            : "Pick a connector and fill in its settings. You can set the secret once it is created."}
        </DialogDescription>
      </DialogHeader>

      {restored && dirty && (
        <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground" data-testid="draft-restored">
          Your earlier unsaved changes are back. Cancel discards them.
        </p>
      )}

      <Field label="Connector" htmlFor="connection-connector" error={errors.fields.connectorKey}>
        {editing ? (
          <p id="connection-connector" className="text-sm">
            {manifest?.name ?? live.connectorKey}
          </p>
        ) : (
          <Select value={draft.connectorKey || undefined} onValueChange={(k) => edit((d) => withConnector(d, k, configFields(manifestOf(k)?.configSchema ?? ANY_OBJECT)))}>
            <SelectTrigger id="connection-connector" className="w-full">
              <SelectValue placeholder="Choose a connector" />
            </SelectTrigger>
            <SelectContent>
              {manifests.map((m) => (
                <SelectItem key={m.key} value={m.key}>
                  {m.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </Field>

      <Field label="Name" htmlFor="connection-name" error={errors.fields.name}>
        <Input id="connection-name" autoComplete="off" value={draft.name} onChange={(e) => edit((d) => ({ ...d, name: e.target.value }))} />
      </Field>

      {fields.map((f) => (
        <ConfigInput key={f.key} field={f} help={help[f.key]} value={draft.values[f.key]} error={errors.fields[f.key]} onChange={(v) => edit((d) => ({ ...d, values: { ...d.values, [f.key]: v } }))} />
      ))}

      {(showTitle || errors.general.length > 0) && (
        <div role="alert" className="space-y-1 text-sm text-destructive">
          {showTitle && <p>{errors.title}</p>}
          {errors.general.map((g, i) => (
            <p key={i} className="text-xs">
              {g}
            </p>
          ))}
        </div>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={cancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={!canSubmit}>
          {editing ? "Save changes" : "Create connection"}
        </Button>
      </DialogFooter>

      {live && manifest && (
        <div className="space-y-4 border-t pt-4">
          {needsSecret(manifest) && <SecretSection key={secretBox} connection={live} blocked={dirty || saving} bump={bump} onBusy={onSecretBusy} mounted={mounted} />}
          {usesOauth(manifest) && <OauthSection connection={live} blocked={dirty} mounted={mounted} />}
          <TestSection connection={live} blocked={dirty} tick={tick} tickRef={tickRef} mounted={mounted} />
        </div>
      )}
    </form>
  );
}

// ------------------------------------------------------------------------------------------------------- config input

function ConfigInput({ field, help, value, error, onChange }: { field: ConfigField; help: string | undefined; value: string | boolean | undefined; error: string | undefined; onChange: (v: string | boolean) => void }) {
  const id = `cfg-${field.key}`;
  const text = typeof value === "string" ? value : "";
  return (
    // The asterisk is decoration (aria-hidden), so the control's accessible name stays exactly the label.
    <Field label={<>{field.label}{field.required && <span aria-hidden="true" className="text-destructive">*</span>}</>} htmlFor={id} help={help} error={error}>
      {field.kind === "boolean" ? (
        <Switch id={id} checked={value === true} onCheckedChange={(v) => onChange(v)} />
      ) : field.kind === "select" ? (
        <Select value={text === "" ? undefined : text} onValueChange={(v) => onChange(v === NONE ? "" : v)}>
          <SelectTrigger id={id} className="w-full">
            <SelectValue placeholder="Choose…" />
          </SelectTrigger>
          <SelectContent>
            {!field.required && <SelectItem value={NONE}>None</SelectItem>}
            {(field.options ?? []).map((o) => (
              <SelectItem key={o} value={o}>
                {o}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <Input id={id} autoComplete="off" spellCheck={false} aria-required={field.required || undefined} inputMode={field.kind === "number" ? "decimal" : field.kind === "url" ? "url" : undefined} aria-invalid={error ? true : undefined} value={text} onChange={(e) => onChange(e.target.value)} />
      )}
    </Field>
  );
}

// ------------------------------------------------------------------------------------------------------------ secret

type Shared = { connection: InflowConnection; blocked: boolean; mounted: React.RefObject<boolean> };

/**
 * The connection secret: write-only. The typed value is component state only (never in the query cache, a mutation, a URL,
 * a toast or a log), the field is emptied after a save, and a refusal shows the catalog title, never the server's text.
 */
function SecretSection({ connection, blocked, bump, onBusy, mounted }: Shared & { bump: () => void; onBusy: (b: boolean) => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const [secret, setSecret] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function save() {
    if (pending || secret.length === 0 || blocked) return;
    const value = secret;
    onBusy(true);
    setPending(true);
    setError(null);
    bump();
    try {
      await platform.put(`/v1/inflow/connections/${connection.id}/secret`, { secret: value });
      queryClient.setQueryData<InflowConnection[]>(qk.connections(wsId), (old) => old?.map((c) => (c.id === connection.id ? { ...c, hasSecret: true } : c)));
      void queryClient.invalidateQueries({ queryKey: qk.connections(wsId) });
      toast.success("Secret saved");
      if (mounted.current) setSecret("");
    } catch (e) {
      if (mounted.current) setError(secretErrorText(e));
    } finally {
      onBusy(false);
      if (mounted.current) setPending(false);
    }
  }

  return (
    <section className="space-y-2" aria-label="Connection secret">
      <p className="text-sm font-medium" data-testid="secret-state">
        {connection.hasSecret ? "Secret set" : "No secret set"}
      </p>
      <Field label="Secret" htmlFor="connection-secret" help={blocked ? "Save the settings above first." : "Stored encrypted and never shown again. Saving replaces the old one."} error={error ?? undefined}>
        <div className="flex gap-2">
          <Input
            id="connection-secret"
            type="password"
            autoComplete="new-password"
            autoCapitalize="off"
            spellCheck={false}
            placeholder={connection.hasSecret ? "Enter a new secret to replace it" : undefined}
            value={secret}
            disabled={blocked}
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
          <Button type="button" variant="outline" disabled={pending || secret.length === 0 || blocked} onClick={() => void save()}>
            {connection.hasSecret ? "Replace secret" : "Save secret"}
          </Button>
        </div>
      </Field>
    </section>
  );
}

// ------------------------------------------------------------------------------------------------------------ OAuth

function OauthSection({ connection, blocked, mounted }: Shared) {
  const platform = usePlatform();
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const provider = oauthProviderFor(connection.connectorKey);
  const connected = connection.oauth?.connected === true;

  async function connect() {
    if (pending || provider === null || blocked) return;
    setPending(true);
    setError(null);
    try {
      const res = await platform.get<OAuthStartDTO>(`/v1/inflow/oauth/${encodeURIComponent(provider)}/start`, { connectionId: connection.id });
      if (!mounted.current) return; // the dialog was closed while waiting: do not leave the page after all
      // The service's answer is only followed when it is a plain https address (http for a loopback host in development).
      const dev = process.env.NODE_ENV !== "production" || isLoopbackHost(window.location.hostname);
      const url = safeOauthUrl(res.url, { dev });
      if (url === null) {
        setError("The connection service returned an unsafe address, so nothing was opened.");
        return;
      }
      window.location.assign(url);
    } catch (e) {
      if (mounted.current) setError(describeError(e).title);
    } finally {
      if (mounted.current) setPending(false);
    }
  }

  return (
    <section className="space-y-2" aria-label="OAuth connection">
      <p className="text-sm font-medium" data-testid="oauth-state">
        {connected ? `Connected${connection.oauth?.expiresAt ? `, token valid until ${connection.oauth.expiresAt.slice(0, 10)}` : ""}` : "Not connected"}
      </p>
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" disabled={pending || provider === null || blocked} onClick={() => void connect()}>
          {connected ? "Reconnect with OAuth" : "Connect with OAuth"}
        </Button>
        {(provider === null || blocked) && <span className="text-xs text-muted-foreground">{blocked ? "Save the settings first." : "This connector has no OAuth provider in this builder."}</span>}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}

// ------------------------------------------------------------------------------------------------------------- test

function TestSection({ connection, blocked, tick, tickRef, mounted }: Shared & { tick: number; tickRef: React.RefObject<number> }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const [pending, setPending] = React.useState(false);
  // A result is about the connection as it was tested: it is shown only while no save or secret change has happened since.
  const [answer, setAnswer] = React.useState<{ result: ConnectionTestResult; tick: number } | null>(null);
  const [error, setError] = React.useState<{ text: string; tick: number } | null>(null);
  const result = answer && answer.tick === tick ? answer.result : null;
  const shownError = error && error.tick === tick ? error.text : null;

  async function run() {
    if (pending || blocked) return;
    const ticket = tickRef.current;
    setPending(true);
    setError(null);
    setAnswer(null);
    try {
      const r = await platform.post<ConnectionTestResult>(`/v1/inflow/connections/${connection.id}/test`);
      // The server stores the outcome; this copy is only shown, and only if nothing changed since it was asked for.
      void queryClient.invalidateQueries({ queryKey: qk.connections(wsId) });
      if (mounted.current && ticket === tickRef.current) setAnswer({ result: r, tick: ticket });
    } catch (e) {
      if (mounted.current && ticket === tickRef.current) setError({ text: describeError(e).title, tick: ticket });
    } finally {
      if (mounted.current) setPending(false);
    }
  }

  const view = result ? testView(result) : null;
  return (
    <section className="space-y-2" aria-label="Connection test">
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" disabled={pending || blocked} onClick={() => void run()}>
          {pending ? "Testing…" : "Test connection"}
        </Button>
        {blocked && <span className="text-xs text-muted-foreground">Save the settings first: the test uses the saved ones.</span>}
        {!blocked && connection.lastTestedAt && !result && <span className="text-xs text-muted-foreground">Last tested {relativeTime(connection.lastTestedAt)}</span>}
      </div>
      {view && (
        <div data-testid="test-result" className="space-y-1 rounded-md border p-2 text-sm">
          <span
            data-testid="test-badge"
            data-tone={view.tone}
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${view.tone === "ok" ? "bg-success-subtle text-success-foreground" : "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300"}`}
          >
            {view.label}
          </span>
          {view.message && <p className="break-words">{view.message}</p>}
          <p className="text-xs text-muted-foreground">{view.detail}</p>
        </div>
      )}
      {shownError && (
        <p role="alert" className="text-sm text-destructive">
          {shownError}
        </p>
      )}
    </section>
  );
}
