"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PlusIcon, Trash2Icon } from "lucide-react";
import type { InflowSync, InvokerDTO, InvokerInput, TypeSchema } from "@wb/types";
import { CopyButton } from "@wb/ui/blocks/copy-button";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Switch } from "@wb/ui/components/switch";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { useBuilder } from "./context";
import { useBoundTable, useEventTypes, useInvokers, useTableOptions } from "./data";
import { payloadTokens } from "./invoker-payload-tokens";
import { EventTypePicker } from "./event-type-picker";
import { failText } from "./fail-text";
import { useHeldDraft, useSyncHeld } from "./held-drafts";
import { JsonField } from "../integrations/shared";
import { defaultDraft, draftOfInvoker, invokerInputFrom, KIND_LABEL, KINDS, MODE_LABEL, MODES_BY_KIND, needsTable, tableHint, webhookUrlOf, withKind, type InflowOp, type InvokerDraft } from "./invoker-form";
import { isValidCron } from "../inflow/schedule";
import { issuesByField } from "./pipeline-forms";
import { TemplateRowsEditor } from "./template-rows-editor";
import { stableJson, without } from "./template-rows";
import { SaveHint } from "./transition-inspector/shared";
import { useSaveChannel } from "./transition-inspector/use-serial-save";
import { ErrorState } from "@wb/ui/blocks/error-state";

// The workflow's initiators (invokers). They are not versioned: they target the live version, so they stay editable on a
// published workflow, and what gates them is the design permission (02 §3: invokers need `design_workflows`; the
// per-workflow `can_design` right is not exposed to the caller, so the UI gates on the global permission only).
//
// INTERFACE NOTES (frozen 02, nothing changed): D's `PATCH /v1/invokers/:id` takes an `InvokerInput`; this panel always
// sends the whole input. The mapping editors offer the `{{payload.…}}` tokens the payload of the kind really holds
// (`invoker-payload-tokens.ts`); `$.payload.…` is also accepted by D's `renderMapping`.

/** Drafts an initiator card holds back because they are not valid yet, by invoker id: a card that unmounts comes back showing them. */
const heldDrafts = new Map<string, InvokerDraft>();
/** The unsaved "new initiator" form, by workflow id (kept above unmounts). */
const newDrafts = new Map<string, InvokerDraft>();

const PLATFORM_URL = process.env.NEXT_PUBLIC_PLATFORM_URL;

/** The Initiators section of the workflow inspector. `active`: it is the visible tab; a secret shown here is cleared when it is not. */
export function InvokersPanel({ active }: { active: boolean }) {
  const b = useBuilder();
  const { canEdit } = useWorkspace();
  const canDesign = canEdit("design_workflows");
  const workflowId = b.graph.workflow.id;
  const invokers = useInvokers(workflowId, canDesign);
  // Webhook secrets are shown once, only here in component state (never in the query cache, a URL or the console), and
  // cleared as soon as the panel is not the thing on screen.
  const [secrets, setSecrets] = React.useState<Record<string, string>>({});
  const showing = active && (!b.selection || b.selection.kind === "workflow");
  // Each time the secret view is cleared (or the panel unmounts) the epoch moves on; a Generate or Rotate answer that started in
  // an older epoch is dropped, so a secret can never reappear after the person left.
  const epoch = React.useRef(0);
  React.useEffect(() => () => void (epoch.current += 1), []);
  React.useEffect(() => {
    // Leaving the panel (another tab, a state or transition selected) forgets every secret: this is state synchronised to
    // what is on screen, not derived data.
    if (!showing) {
      epoch.current += 1;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSecrets((s) => (Object.keys(s).length === 0 ? s : {}));
    }
  }, [showing]);
  const setSecret = React.useCallback((id: string, secret: string | null, ticket?: number) => {
    if (ticket !== undefined && ticket !== epoch.current) return;
    setSecrets((s) => {
      const rest = without(s, id) as Record<string, string>;
      return secret === null ? rest : { ...rest, [id]: secret };
    });
  }, []);

  const [unsaved, setUnsaved] = React.useState<Record<string, boolean>>({});
  const held = Object.values(unsaved).filter(Boolean).length;
  React.useEffect(() => {
    if (held === 0) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [held]);
  const markUnsaved = React.useCallback((id: string, on: boolean) => setUnsaved((u) => (u[id] === on ? u : { ...u, [id]: on })), []);

  return (
    <div className="space-y-3" data-testid="invokers-panel">
      <p className="text-xs text-muted-foreground">
        Initiators start runs or signal waiting ones from outside: a start button, a webhook, a schedule, an event, a table row or an Inflow sync. They apply to the published version straight away, without a new draft.
      </p>
      {!canDesign ? (
        <p className="text-xs text-muted-foreground" data-testid="invokers-forbidden">
          Initiators can be listed and changed by people who can design workflows.
        </p>
      ) : invokers.isPending ? (
        <p className="text-xs text-muted-foreground">Loading initiators…</p>
      ) : invokers.isError ? (
        <ErrorState variant="inline" title="Couldn&apos;t load this workflow&apos;s initiators" description={describeError(invokers.error).title} onRetry={() => void invokers.refetch()} retrying={invokers.isRefetching} />
      ) : (
        <>
          {invokers.data.length === 0 && <p className="text-xs text-muted-foreground">No initiators yet.</p>}
          {invokers.data.map((i, n) => (
            <InvokerCard key={i.id} invoker={i} label={`${i.kind} ${invokers.data.slice(0, n + 1).filter((x) => x.kind === i.kind).length}`} secret={secrets[i.id]} onSecret={(s, ticket) => setSecret(i.id, s, ticket)} epoch={epoch} onUnsaved={(on) => markUnsaved(i.id, on)} />
          ))}
          {held > 0 && (
            <p role="status" data-testid="invokers-unsaved" className="rounded-md border border-warning/40 bg-warning-subtle px-2 py-1.5 text-xs text-warning-foreground">
              Not saved: fix the highlighted initiators. These edits are lost if you leave the page.
            </p>
          )}
          <NewInvoker key={workflowId} workflowId={workflowId} />
        </>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ saved initiator

function InvokerCard({ invoker, label, secret, onSecret, epoch, onUnsaved }: { invoker: InvokerDTO; /** Accessible-name prefix, e.g. "webhook 2" (never the id). */ label: string; secret: string | undefined; onSecret: (s: string | null, ticket?: number) => void; epoch: React.RefObject<number>; onUnsaved: (on: boolean) => void }) {
  const b = useBuilder();
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const workflowId = b.graph.workflow.id;
  const ctx = { boundTableId: b.graph.workflow.tableId };
  const [refusal, setRefusal] = React.useState<ReturnType<typeof describeError> | null>(null);

  const { channel, snapshot } = useSaveChannel<InvokerInput>(`invoker:${invoker.id}`, {
    save: async (body) => {
      await platform.patch(`/v1/invokers/${invoker.id}`, body);
      setRefusal(null);
      await queryClient.invalidateQueries({ queryKey: qk.invokers(workflowId) });
      b.reportStale();
    },
    onError: (e) => setRefusal(describeError(e)),
  });

  const [draft, setDraft] = useHeldDraft<InvokerDraft>(heldDrafts, invoker.id, () => draftOfInvoker(channel.pendingValue() ?? invoker));
  // Editors that hold their own rows are remounted (new key) when a different server value replaces the draft.
  const [seed, setSeed] = React.useState(0);
  const built = invokerInputFrom(draft, ctx);
  // Free-form parts (JSON text, mapping rows) that hold an unfinished edit back: the parent must say "Not saved".
  const [partsBad, setPartsBad] = React.useState<Record<string, boolean>>({});
  const blocked = !built.ok || Object.values(partsBad).some(Boolean);
  const errored = snapshot.status === "error";
  // The server's value, in the shape a draft builds, to tell a newer server value from our own save.
  const canon = (() => {
    const r = invokerInputFrom(draftOfInvoker(invoker), ctx);
    return r.ok ? stableJson(r.value) : "";
  })();
  const heldJson = React.useRef(built.ok ? stableJson(built.value) : canon);
  // Someone else's change (or a save of ours that came back different): adopt it unless an edit is waiting, saving or held back.
  React.useEffect(() => {
    if (canon === "" || canon === heldJson.current || blocked || errored || channel.busy()) return;
    heldJson.current = canon;
    setDraft(draftOfInvoker(invoker));
    setSeed((n) => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canon]);
  const unsaved = blocked || errored;
  React.useEffect(() => {
    onUnsaved(unsaved);
    return () => onUnsaved(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unsaved]);
  useSyncHeld(heldDrafts, invoker.id, unsaved, draft);

  const edit = (p: Partial<InvokerDraft>) => {
    const next = { ...draft, ...p };
    setDraft(next);
    const r = invokerInputFrom(next, ctx);
    if (r.ok) {
      heldJson.current = stableJson(r.value);
      channel.push(r.value);
    }
  };
  const errors = built.ok ? {} : built.errors;
  const issues = refusal?.issues ?? [];

  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<unknown>(null);
  async function remove() {
    // The pending edit is not dropped until the delete succeeds (a failed delete keeps it).
    channel.flush();
    await channel.idle();
    try {
      await platform.del(`/v1/invokers/${invoker.id}`);
      channel.discard();
      heldDrafts.delete(invoker.id);
      onSecret(null);
      await queryClient.invalidateQueries({ queryKey: qk.invokers(workflowId) });
      b.reportStale();
    } catch (e) {
      setDeleteError(e);
      setConfirmDelete(false);
    }
  }

  return (
    <div data-testid="invoker-card" data-kind={invoker.kind} className="space-y-2 rounded-md border p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">
          {KIND_LABEL[invoker.kind]} <span className="font-normal text-muted-foreground">· {MODE_LABEL[draft.mode]}</span>
        </span>
        <div className="flex items-center gap-1.5">
          <Switch id={`inv-enabled-${invoker.id}`} aria-label={`${label} initiator enabled`} checked={draft.enabled ?? true} onCheckedChange={(v) => edit({ enabled: v })} />
          <Label htmlFor={`inv-enabled-${invoker.id}`} className="text-xs">
            Enabled
          </Label>
          {confirmDelete ? (
            <>
              <Button type="button" size="xs" variant="destructive" onClick={() => void remove()}>
                Confirm delete
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={() => setConfirmDelete(false)}>
                Keep
              </Button>
            </>
          ) : (
            <Button type="button" size="xs" variant="ghost" className="text-destructive hover:text-destructive" aria-label={`Delete ${label} initiator`} onClick={() => setConfirmDelete(true)}>
              <Trash2Icon />
              Delete
            </Button>
          )}
        </div>
      </div>
      {deleteError !== null && (
        <p role="alert" className="text-xs text-destructive">
          {failText(deleteError)}
        </p>
      )}
      <InvokerFields key={seed} draft={draft} kindLocked errors={errors} issues={issues} onChange={edit} onValidity={(part, ok) => setPartsBad((p) => (p[part] === !ok ? p : { ...p, [part]: !ok }))} idPrefix={label} heldPrefix={invoker.id} />
      {invoker.kind === "webhook" && <WebhookSecret invoker={invoker} secret={secret} onSecret={onSecret} epoch={epoch} />}
      {unsaved && errored && (
        <p role="alert" data-testid="invoker-not-saved" className="text-xs text-destructive">
          Not saved: {failText(snapshot.error)}. Fix it or leaving loses this edit.
          {(refusal?.issues ?? []).length === 0 && (
            <Button
              size="xs"
              variant="outline"
              className="ml-2"
              onClick={() => {
                const r = invokerInputFrom(draft, ctx);
                if (r.ok) channel.push(r.value);
              }}
            >
              Retry
            </Button>
          )}
        </p>
      )}
      {blocked && (
        <p role="status" data-testid="invoker-incomplete" className="text-xs text-destructive">
          Not saved: fix the highlighted fields.
        </p>
      )}
      {!errored && <SaveHint snapshot={snapshot} />}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ webhook secret

/**
 * The webhook URL and its secret. The secret is only ever known right after Generate or Rotate (the server keeps a hash),
 * so it is shown once here with a copy button; it is not fetched again and disappears on reload, on hide, or when the
 * panel is left. `InvokerDTO.hasSecret` says whether one exists.
 */
function WebhookSecret({ invoker, secret, onSecret, epoch }: { invoker: InvokerDTO; secret: string | undefined; onSecret: (s: string | null, ticket?: number) => void; epoch: React.RefObject<number> }) {
  const b = useBuilder();
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<unknown>(null);
  const [confirm, setConfirm] = React.useState(false);
  // A secret generated here in this session exists even if the list has not refetched yet: always confirm before replacing it.
  const [generated, setGenerated] = React.useState(false);
  const exists = invoker.hasSecret || generated;
  const url = webhookUrlOf(invoker, PLATFORM_URL);

  async function generate() {
    setBusy(true);
    setError(null);
    const ticket = epoch.current;
    try {
      const res = await platform.post<{ secret: string }>(`/v1/invokers/${invoker.id}/secret`);
      setGenerated(true);
      onSecret(res.secret, ticket);
      setConfirm(false);
      await queryClient.invalidateQueries({ queryKey: qk.invokers(b.graph.workflow.id) });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-1.5 rounded-md border bg-muted/20 p-2" data-testid="webhook-info">
      <p className="text-xs font-medium text-muted-foreground">Webhook</p>
      {url ? (
        <div className="flex items-center gap-1.5" data-testid="webhook-url">
          <code className="min-w-0 flex-1 font-mono text-xs break-all">POST {url}</code>
          <CopyButton size="xs" variant="ghost" text={url} label="Copy URL" />
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">The URL is not known yet.</p>
      )}
      <p className="text-xs text-muted-foreground">
        Send the JSON payload with the header <code className="font-mono">x-invoker-secret</code>; add an <code className="font-mono">Idempotency-Key</code> header so a retry never starts twice.
      </p>
      {secret !== undefined ? (
        <div className="space-y-1" data-testid="webhook-secret">
          <div className="flex items-center gap-1.5">
            <code className="min-w-0 flex-1 rounded-sm bg-background px-1.5 py-1 font-mono text-xs break-all" data-testid="webhook-secret-value">
              {secret}
            </code>
            <CopyButton size="xs" variant="outline" text={secret} label="Copy secret" />
          </div>
          <p className="text-xs text-warning-foreground">Copy it now: it is shown only once and cannot be looked up again.</p>
          <Button type="button" size="xs" variant="ghost" onClick={() => onSecret(null)}>
            Hide secret
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted-foreground" data-testid="secret-state">
            {exists ? "A secret is set (hidden)." : "No secret yet: the webhook refuses every call until you generate one."}
          </span>
          {!exists || !confirm ? (
            <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => (exists ? setConfirm(true) : void generate())}>
              {exists ? "Rotate secret" : "Generate secret"}
            </Button>
          ) : (
            <>
              <Button type="button" size="xs" variant="destructive" disabled={busy} onClick={() => void generate()}>
                Confirm rotate
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={() => setConfirm(false)}>
                Keep the current secret
              </Button>
            </>
          )}
          {confirm && <span className="text-xs text-muted-foreground">Callers using the old secret will be refused.</span>}
        </div>
      )}
      {error !== null && (
        <p role="alert" className="text-xs text-destructive">
          {failText(error)}
        </p>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ new initiator

function NewInvoker({ workflowId }: { workflowId: string }) {
  const b = useBuilder();
  const ctx = { boundTableId: b.graph.workflow.tableId };
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const initial = React.useMemo(() => {
    const d = defaultDraft("manual");
    return { ...d, tableId: b.graph.workflow.tableId };
  }, [b.graph.workflow.tableId]);
  const [draft, setDraftState] = React.useState<InvokerDraft>(() => newDrafts.get(workflowId) ?? initial);
  const [open, setOpen] = React.useState(() => newDrafts.has(workflowId));
  const [touched, setTouched] = React.useState(false);
  const [note, setNote] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [refusal, setRefusal] = React.useState<ReturnType<typeof describeError> | null>(null);
  const [partsBad, setPartsBad] = React.useState<Record<string, boolean>>({});
  const setDraft = (d: InvokerDraft) => {
    setDraftState(d);
    newDrafts.set(workflowId, d);
    setRefusal(null);
  };
  const dirty = open;
  React.useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const built = invokerInputFrom(draft, ctx);
  const errors = built.ok ? {} : built.errors;

  async function create() {
    setTouched(true);
    if (!built.ok) return setNote("Fix the highlighted fields first.");
    if (Object.values(partsBad).some(Boolean)) return setNote("Finish or fix the highlighted rows or JSON first.");
    setNote(null);
    setBusy(true);
    setRefusal(null);
    try {
      await platform.post<InvokerDTO>(`/v1/workflows/${workflowId}/invokers`, built.value);
      newDrafts.delete(workflowId);
      setOpen(false);
      setTouched(false);
      setDraftState(initial);
      await queryClient.invalidateQueries({ queryKey: qk.invokers(workflowId) });
      b.reportStale();
    } catch (e) {
      setRefusal(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        <PlusIcon />
        Add initiator
      </Button>
    );
  }
  return (
    <div data-testid="new-invoker" className="space-y-2 rounded-md border border-dashed p-3">
      <p className="text-xs font-medium">New initiator</p>
      <InvokerFields draft={draft} errors={touched ? errors : {}} issues={refusal?.issues ?? []} onChange={(p) => setDraft({ ...draft, ...p })} onKind={(kind) => setDraft(withKind(draft, kind))} onValidity={(part, ok) => setPartsBad((p) => (p[part] === !ok ? p : { ...p, [part]: !ok }))} idPrefix="new" heldPrefix={`new:${workflowId}`} />
      {note && (
        <p role="alert" data-testid="invoker-create-note" className="text-xs text-destructive">
          {note}
        </p>
      )}
      {refusal && (
        <p role="alert" data-testid="invoker-create-error" className="text-xs text-destructive">
          {refusal.title}
          {(refusal.problems ?? []).map((p) => ` · ${p.message}`).join("")}
        </p>
      )}
      <p role="status" className="text-xs text-muted-foreground">
        Not added yet: nothing is saved until you press Add. Leaving loses this form.
      </p>
      <div className="flex gap-1.5">
        <Button type="button" size="xs" disabled={busy} onClick={() => void create()}>
          Add
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            newDrafts.delete(workflowId);
            setOpen(false);
            setTouched(false);
            setDraftState(initial);
          }}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ shared fields

const OPS: { op: InflowOp; label: string }[] = [
  { op: "inserted", label: "New rows" },
  { op: "updated", label: "Changed rows" },
];

/** Every field an initiator has. `kindLocked`: a saved initiator keeps its kind. */
function InvokerFields({
  draft,
  onChange,
  onKind,
  kindLocked,
  errors,
  issues,
  onValidity,
  idPrefix,
  heldPrefix,
}: {
  draft: InvokerDraft;
  onChange: (p: Partial<InvokerDraft>) => void;
  onKind?: (kind: InvokerDraft["kind"]) => void;
  kindLocked?: boolean;
  errors: Record<string, string>;
  issues: { path: string; message: string; expected?: string | undefined }[];
  onValidity: (part: string, ok: boolean) => void;
  idPrefix: string;
  /** Key part under which unfinished editor rows and JSON text are held above unmounts. */
  heldPrefix: string;
}) {
  const b = useBuilder();
  const { canEdit } = useWorkspace();
  const disabled = !canEdit("design_workflows");
  const boundTableId = b.graph.workflow.tableId;
  const tables = useTableOptions();
  const table = useBoundTable(draft.tableId ?? null).data ?? null;
  const showTable = needsTable(draft.kind, draft.mode);
  // only what the server's payload really holds for this kind (see invoker-payload-tokens.ts)
  const eventTypes = useEventTypes();
  const payloadSchema = draft.kind === "event" ? (eventTypes.data?.find((e) => e.key === draft.eventType)?.payloadSchema ?? null) : ((draft.extra?.inputSchema as TypeSchema | undefined) ?? null);
  const tokens = payloadTokens({ kind: draft.kind, columns: table?.columns, schema: payloadSchema, schedulePayload: draft.extra?.payload });
  // Only a workflow bound to a table can create a row and start a run on it (D), and only in its own table.
  const modes = MODES_BY_KIND[draft.kind].filter((m) => m !== "create_row_and_start" || boundTableId !== null || draft.mode === m);
  const ownTable = draft.mode === "create_row_and_start";
  const transitions = b.graph.transitions;
  const mapped = Object.keys(draft.inputMapping ?? {});
  const byField = issuesByField(issues as never, mapped);
  const otherIssues = issues.filter((i) => !i.path.split(".").some((s) => mapped.includes(s)));
  const [mappingValid, setMappingValid] = React.useState(true);
  const mappingValidity = (ok: boolean) => {
    setMappingValid(ok);
    onValidity("mapping", ok);
  };

  return (
    <fieldset disabled={disabled} className="space-y-2">
      {!kindLocked && onKind && (
        <Field label="Trigger" error={undefined}>
          <Select value={draft.kind} onValueChange={(v) => onKind(v as InvokerDraft["kind"])}>
            <SelectTrigger className="w-full" aria-label="Initiator kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {KINDS.map((k) => (
                <SelectItem key={k} value={k}>
                  {KIND_LABEL[k]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      )}
      {modes.length > 1 && (
        <Field label="What it does" error={errors.mode}>
          <Select value={draft.mode} onValueChange={(v) => onChange({ mode: v as InvokerDraft["mode"], ...(v === "signal" ? {} : { signalTransitionKey: null }), ...(v === "create_row_and_start" && boundTableId ? { tableId: boundTableId } : {}) })}>
            <SelectTrigger className="w-full" aria-label={`${idPrefix} initiator mode`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {modes.map((m) => (
                <SelectItem key={m} value={m}>
                  {MODE_LABEL[m]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      )}

      {showTable && ownTable && (
        <Field label="Table" error={errors.tableId} help={tableHint(draft.kind, draft.mode)}>
          <p className="text-sm" data-testid="own-table">
            {tables.options.find((t) => t.id === boundTableId)?.name ?? "The workflow's table"}
          </p>
        </Field>
      )}
      {showTable && !ownTable && (
        <Field label="Table" error={errors.tableId} help={tableHint(draft.kind, draft.mode)}>
          <Select value={draft.tableId ?? ""} onValueChange={(v) => onChange({ tableId: v, columns: [] })}>
            <SelectTrigger className="w-full" aria-label={`${idPrefix} initiator table`}>
              <SelectValue placeholder={tables.isPending ? "Loading…" : "Pick a table"} />
            </SelectTrigger>
            <SelectContent>
              {tables.options.map((t) => (
                <SelectItem key={t.id} value={t.id}>
                  {t.name} ({t.module})
                </SelectItem>
              ))}
              {draft.tableId && !tables.options.some((t) => t.id === draft.tableId) && <SelectItem value={draft.tableId}>Unknown table</SelectItem>}
            </SelectContent>
          </Select>
        </Field>
      )}

      {draft.kind === "schedule" && (
        <>
          <Field label="Cron" error={errors.cron} help="Minute, hour, day of month, month, day of week. For example 0 9 * * 1-5 is weekdays at 09:00. Times are UTC.">
            <Input aria-label={`${idPrefix} initiator cron`} className="h-8 font-mono text-xs" aria-invalid={!isValidCron(draft.cron ?? "")} value={draft.cron ?? ""} onChange={(e) => onChange({ cron: e.target.value })} />
          </Field>
          <InvokerJson heldKey={`${heldPrefix}:payload`} label="Payload sent to each run (JSON)" idPrefix={idPrefix} value={draft.extra?.payload} onChange={(v) => onChange({ extra: withExtra(draft.extra, "payload", v) })} onValidity={(ok) => onValidity("json", ok)} />
        </>
      )}
      {draft.kind === "manual" && (
        <InvokerJson heldKey={`${heldPrefix}:defaults`} label="Default input values (JSON)" idPrefix={idPrefix} value={draft.extra?.defaults} onChange={(v) => onChange({ extra: withExtra(draft.extra, "defaults", v) })} onValidity={(ok) => onValidity("json", ok)} />
      )}
      {draft.kind === "event" && (
        <Field label="Event type" error={errors.eventType}>
          <EventTypePicker value={draft.eventType ?? ""} onChange={(eventType) => onChange({ eventType })} label={`${idPrefix} initiator event type`} />
        </Field>
      )}
      {draft.kind === "row_updated" && (
        <Field label="Only when one of these columns changes" help="Leave all unticked to start on any change.">
          {!table ? (
            <p className="text-xs text-muted-foreground">Pick the table first.</p>
          ) : (
            <div className="grid grid-cols-2 gap-1" data-testid="column-filter">
              {table.columns
                .filter((c) => !c.deletedAt && !c.isSystem && !c.statusWorkflowId)
                .map((c) => (
                  <label key={c.id} className="flex items-center gap-1.5 text-xs">
                    <Checkbox
                      aria-label={`Column ${c.label}`}
                      checked={(draft.columns ?? []).includes(c.key)}
                      onCheckedChange={(v) => onChange({ columns: v === true ? [...(draft.columns ?? []), c.key] : (draft.columns ?? []).filter((k) => k !== c.key) })}
                    />
                    {c.label}
                  </label>
                ))}
              {(draft.columns ?? []).filter((k) => !table.columns.some((c) => c.key === k && !c.deletedAt)).map((k) => (
                <label key={k} className="flex items-center gap-1.5 text-xs text-destructive">
                  <Checkbox aria-label={`Column ${k} (missing)`} checked onCheckedChange={() => onChange({ columns: (draft.columns ?? []).filter((x) => x !== k) })} />
                  {k} (missing)
                </label>
              ))}
            </div>
          )}
          {draft.extra?.condition !== undefined && draft.extra.condition !== null && <p className="mt-1 text-xs text-muted-foreground">A condition is also set on this initiator; it is kept as it is.</p>}
        </Field>
      )}
      {draft.kind === "inflow_event" && <InflowFields draft={draft} onChange={onChange} idPrefix={idPrefix} />}

      {draft.mode === "signal" && (
        <div className="space-y-2 rounded-md border bg-muted/20 p-2">
          <Field label="Fires transition" error={errors.signalTransitionKey} help="Fired on the newest running run whose correlation key matches; no match is retried with backoff.">
            <Select value={draft.signalTransitionKey ?? ""} onValueChange={(v) => onChange({ signalTransitionKey: v })}>
              <SelectTrigger className="w-full" aria-label={`${idPrefix} initiator transition`}>
                <SelectValue placeholder="Pick a transition" />
              </SelectTrigger>
              <SelectContent>
                {transitions.map((t) => (
                  <SelectItem key={t.id} value={t.key}>
                    {t.name}
                  </SelectItem>
                ))}
                {draft.signalTransitionKey && !transitions.some((t) => t.key === draft.signalTransitionKey) && <SelectItem value={draft.signalTransitionKey}>{draft.signalTransitionKey} (missing)</SelectItem>}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Correlation key in the payload" error={errors.correlationPath} help="Where the payload carries the key that names the run, for example $.order_id.">
            <Input aria-label={`${idPrefix} initiator correlation path`} className="h-8 font-mono text-xs" placeholder="$.order_id" value={draft.correlationPath ?? ""} onChange={(e) => onChange({ correlationPath: e.target.value })} />
          </Field>
        </div>
      )}

      {draft.mode === "create_row_and_start" && (
        <Field
          label="Row values"
          error={errors.inputMapping}
          help="What each column of the new row gets, as {{payload.field}} or $.payload.field. Leave empty to use the payload as the row's values. The server checks the types."
        >
          <TemplateRowsEditor
            key="rowvalues"
            heldKey={`${heldPrefix}:rowvalues`}
            value={draft.inputMapping ?? {}}
            label={`${idPrefix} row value`}
            names={(table?.columns ?? []).filter((c) => !c.deletedAt && !c.isSystem && !c.statusWorkflowId).map((c) => ({ key: c.key, label: `${c.label} (${c.type})` }))}
            tokens={tokens}
            namePlaceholder="Pick a column"
            opts={{ types: Object.fromEntries((table?.columns ?? []).map((c) => [c.key, c.type])), nameMessage: "Pick the column" }}
            errors={byField}
            addLabel="Add column value"
            onValidity={mappingValidity}
            onChange={(inputMapping) => onChange({ inputMapping })}
          />
          {!mappingValid && <p className="text-xs text-destructive">Finish or remove the highlighted rows; nothing is saved until they are valid.</p>}
        </Field>
      )}
      {draft.mode !== "signal" && (
        <Field
          label="Run input"
          error={draft.mode === "start" ? errors.inputMapping : undefined}
          help={
            draft.mode === "start"
              ? "Which value of the incoming payload goes into each field of the run's input, as $.payload.field or {{payload.field}}. Leave empty to pass the payload as it is."
              : "The run's own input fields, as $.payload.field or {{payload.field}}. Leave empty for no input."
          }
        >
          {draft.mode === "start" ? (
            <TemplateRowsEditor
              key="startinput"
              heldKey={`${heldPrefix}:startinput`}
              value={draft.inputMapping ?? {}}
              label={`${idPrefix} input`}
              tokens={tokens}
              namePlaceholder="input field"
              errors={byField}
              addLabel="Add input"
              onValidity={mappingValidity}
              onChange={(inputMapping) => onChange({ inputMapping })}
            />
          ) : (
            <TemplateRowsEditor
              key="runinput"
              heldKey={`${heldPrefix}:runinput`}
              value={draft.runInput ?? {}}
              label={`${idPrefix} run input`}
              tokens={tokens}
              namePlaceholder="input field"
              addLabel="Add input"
              onValidity={(ok) => onValidity("runinput", ok)}
              onChange={(runInput) => onChange({ runInput })}
            />
          )}
          {!mappingValid && draft.mode === "start" && <p className="text-xs text-destructive">Finish or remove the highlighted rows; nothing is saved until they are valid.</p>}
        </Field>
      )}
      {otherIssues.map((i) => (
        <p key={`${i.path}:${i.message}`} role="alert" className="text-xs text-destructive">
          Type error{i.path ? ` · ${i.path}` : ""}: {i.expected ? `expected ${i.expected}: ` : ""}
          {i.message}
        </p>
      ))}
    </fieldset>
  );
}

const withExtra = (extra: Record<string, unknown> | undefined, key: string, value: Record<string, unknown> | undefined): Record<string, unknown> => {
  const rest = without(extra ?? {}, key);
  return value === undefined || Object.keys(value).length === 0 ? rest : { ...rest, [key]: value };
};

const objectOnly = (v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? null : 'Enter a JSON object, for example {"region": "south"}');

/**
 * A JSON object in a text area (schedule payload, manual defaults): the shared JSON field, holding an invalid text above
 * unmounts under `heldKey`. Only a valid object (or empty) is passed up, and an invalid text is flagged so the parent holds
 * the save back. It reports its validity when it appears and that it is fine again when it goes away.
 */
function InvokerJson({ heldKey, label, idPrefix, value, onChange, onValidity }: { heldKey: string; label: string; idPrefix: string; value: unknown; onChange: (v: Record<string, unknown> | undefined) => void; onValidity: (ok: boolean) => void }) {
  // The parent hands a new callback every render; the field's effect needs a stable one.
  const report = React.useRef(onValidity);
  React.useEffect(() => {
    report.current = onValidity;
  });
  const invalid = React.useCallback((bad: boolean) => report.current(!bad), []);
  const full = `${idPrefix} ${label}`;
  return (
    <Field label={label}>
      <JsonField
        holdKey={heldKey}
        label={full}
        value={value}
        rows={3}
        accept={objectOnly}
        onInvalid={invalid}
        onCommit={(v) => onChange(v === null || Object.keys(v as object).length === 0 ? undefined : (v as Record<string, unknown>))}
      />
    </Field>
  );
}

function InflowFields({ draft, onChange, idPrefix }: { draft: InvokerDraft; onChange: (p: Partial<InvokerDraft>) => void; idPrefix: string }) {
  const platform = usePlatform();
  const tableId = draft.tableId ?? "";
  // E's syncs list (read needs view_inflow_runs); when it is not there or not allowed, any sync is the only choice.
  const syncs = useQuery({ queryKey: qk.syncs(tableId), enabled: tableId !== "", retry: false, queryFn: () => platform.get<InflowSync[]>(`/v1/tables/${tableId}/inflow/syncs`) });
  const list = syncs.data ?? [];
  return (
    <div className="space-y-2">
      <Field label="Sync" help="Leave on any sync to start for every Inflow sync of this table.">
        <Select value={draft.syncId || "__any"} disabled={!tableId} onValueChange={(v) => onChange({ syncId: v === "__any" ? "" : v })}>
          <SelectTrigger className="w-full" aria-label={`${idPrefix} initiator sync`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__any">Any sync of the table</SelectItem>
            {list.map((s) => (
              <SelectItem key={s.id} value={s.id}>
                {s.name}
              </SelectItem>
            ))}
            {draft.syncId && !list.some((s) => s.id === draft.syncId) && <SelectItem value={draft.syncId}>{draft.syncId} (not listed)</SelectItem>}
          </SelectContent>
        </Select>
      </Field>
      <Field label="Start for" help="Leave both unticked for new and changed rows.">
        <div className="flex gap-3">
          {OPS.map(({ op, label }) => (
            <label key={op} className="flex items-center gap-1.5 text-xs">
              <Checkbox aria-label={label} checked={(draft.ops ?? []).includes(op)} onCheckedChange={(v) => onChange({ ops: v === true ? [...(draft.ops ?? []), op] : (draft.ops ?? []).filter((o) => o !== op) })} />
              {label}
            </label>
          ))}
        </div>
      </Field>
    </div>
  );
}
