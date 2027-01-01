"use client";

import * as React from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { Trash2Icon, WandSparklesIcon } from "lucide-react";
import { TypeSchemaSchema, type InflowSync, type InflowSyncInput, type TableDTO, type TypeSchema } from "@wb/types";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Switch } from "@wb/ui/components/switch";
import { assumePresent, FIELD_TYPE_CHOICES, filterPaths, withFieldType, writableColumns } from "@/components/inflow/mapping";
import {
  diffSync,
  draftFromInput,
  draftFromSync,
  draftKey,
  draftIssues,
  emptyDraft,
  inferRequestFrom,
  inputOfSync,
  paramsOf,
  refusalOf,
  resetsCursor,
  rowErrorKey,
  syncInputFrom,
  withConnection,
  withMode,
  withStream,
  withTrigger,
  type Refusal,
  type SyncDraft,
} from "@/components/inflow/sync-form";
import { triggerLabel } from "@/components/inflow/sync-list";
import { RuleConditionEditor } from "@/components/rules/rule-condition";
import { stableJson } from "@/components/workflow/template-rows";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import type { LiveStatus } from "@/lib/runs-channel";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { dropHeld, getHeld, getInferred, heldKey, holdDraft, setInferred, type Inferred } from "./held";
import { MappingEditor } from "./mapping-editor";
import { ParamsEditor } from "./params-editor";
import { SchedulePicker } from "./schedule-picker";
import { SyncOps } from "./sync-ops";
import { useConnections, useConnectorTypes, useTransformOutputs } from "./use-inflow-data";
import { eyebrowClass, sectionTitleClass } from "@wb/ui/lib/typography";

const NONE = "__none__";
const TRIGGERS = ["schedule", "manual", "webhook"] as const;

/**
 * Creates or edits one sync. Below the form, a saved sync also shows its run history, dry-run preview, webhook and CSV import (`SyncOps`). The whole form is a draft that is saved with the Save button (a half-finished mapping must
 * not reach the server). The draft is held above unmounts (`held.ts`) while it differs from what is saved, or a save was
 * refused or failed, and the tab warns before the page is left. A server refusal (type_mismatch on a mapping row,
 * upsert_key_not_ready, invalid_config on a field, ...) is shown where it belongs and the draft stays as typed.
 *
 * INTERFACE NOTES (frozen 02, nothing changed): (1) the server checks a mapping's types only against the connector
 * manifest's `recordSchema`; an inferred schema is not stored, so types inferred here are checked in the builder only
 * (UX). (2) JSONLogic `filters` run over the source record itself: paths are `status`, `owner.name`, not `record.status`
 * as the plan's wording says; the `length` toggle of the condition editor is not an operator the server allows.
 * (3) `params` for REST are E's `RestSyncParams`; the manifest `configSchema` is the connection's, not the sync's.
 * (4) An inferred `TypeSchema` has no `required` (absence is nullability), so inferred schemas are treated as all-present
 * (`assumePresent`) and their type issues are warnings; only a connector's own schema blocks a save. (5) The sync list reads
 * each sync's newest run from `GET /v1/inflow/syncs/:id/runs`, which 02 gates on `view_inflow_runs`; the list itself also
 * allows `manage_inflow`, so a manage-only user sees "Unknown" as the last run. (6) The plan's five schedule presets differ
 * from 02 §5's frozen `INFLOW_SCHEDULE_PRESETS`; sync schedules run in UTC (E) while 02 says `settings.timezone`.
 */
export function SyncEditor({
  table,
  sync,
  canEdit,
  canImport = false,
  live,
  onCreated,
  onClose,
  onDeleted,
}: {
  table: TableDTO;
  /** The saved sync, or null for a new one. */
  sync: InflowSync | null;
  canEdit: boolean;
  /** `run_inflow_import`: the import panel of a CSV sync is offered although the sync itself is read-only. */
  canImport?: boolean;
  /** The Inflow tab's realtime state, for the run history below the form. */
  live: LiveStatus;
  onCreated: (sync: InflowSync) => void;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const { wsId, base } = useWorkspace();
  const key = heldKey(table.id, sync?.id ?? null);
  const types = useConnectorTypes(true);
  const connections = useConnections(wsId, true);

  // The draft, and the server version it started from (`base`; a restored held draft brings its own). A PATCH sends only what
  // the draft changed relative to that base, so a stale draft never undoes someone else's edit of another field.
  const held0 = getHeld(key);
  const [origin, setOrigin] = React.useState<InflowSyncInput | null>(() => (held0 ? held0.base : sync ? inputOfSync(sync) : null));
  const baseKey = React.useMemo(() => draftKey(origin ? draftFromInput(origin) : emptyDraft()), [origin]);
  const [draft, setDraftState] = React.useState<SyncDraft>(() => held0?.draft ?? (origin ? draftFromInput(origin) : emptyDraft()));
  const setDraft = React.useCallback((fn: (d: SyncDraft) => SyncDraft) => setDraftState(fn), []);
  const currentKey = draftKey(draft);
  const latestKey = React.useRef(currentKey);
  React.useEffect(() => {
    latestKey.current = currentKey;
  });
  const [attempted, setAttempted] = React.useState(false);
  // Expression transforms whose text does not parse (their edit is held back): saving would keep the previous expression.
  const [badFormulas, setBadFormulas] = React.useState<ReadonlySet<number>>(new Set());
  const setFormulaValid = React.useCallback((uid: number, ok: boolean) => {
    setBadFormulas((cur) => {
      if (cur.has(uid) === !ok) return cur;
      const next = new Set(cur);
      if (ok) next.delete(uid);
      else next.add(uid);
      return next;
    });
  }, []);
  const formulaBad = badFormulas.size > 0;
  const [saving, setSaving] = React.useState(false);
  const savingRef = React.useRef(false);
  const [refusal, setRefusal] = React.useState<{ key: string; refusal: Refusal } | null>(null);
  // The server's sync changed (a refetch, someone else): if it already says what the draft says (a save that did land), the
  // draft is saved; if the draft has no edits, take the server's version; otherwise keep the edits over the older base.
  const [seenSync, setSeenSync] = React.useState(sync);
  if (seenSync !== sync) {
    setSeenSync(sync);
    if (sync) {
      const input = inputOfSync(sync);
      if (draftKey(draftFromInput(input)) === currentKey) {
        setOrigin(input);
        setRefusal(null);
      } else if (currentKey === baseKey) {
        setOrigin(input);
        setDraftState(draftFromInput(input));
      }
    }
  }
  const dirty = currentKey !== baseKey;
  // What the server said applies to the value that was sent; once the draft changes, only "Not saved" remains.
  const active = refusal && refusal.key === currentKey ? refusal.refusal : null;
  const failed = refusal !== null && !refusal.refusal.refused && dirty;
  React.useEffect(() => {
    holdDraft(key, dirty, draft, origin);
  }, [key, dirty, draft, origin]);

  const conn = connections.data?.find((c) => c.id === draft.connectionId);
  const manifest = types.data?.find((t) => t.key === conn?.connectorKey);
  const streams = manifest?.streams ?? [];
  const stream = streams.find((s) => s.key === draft.stream);
  const connectorKey = manifest?.key ?? conn?.connectorKey;

  // Record schema: from the manifest, else inferred from a sample and confirmed by the builder.
  const paramsRes = paramsOf(draft, connectorKey);
  const inferKey = stableJson([draft.connectionId, draft.stream, paramsRes.value ?? null]);
  const [inferredState, setInferredState] = React.useState<Inferred | undefined>(() => getInferred(key));
  const inferred = inferredState && inferredState.key === inferKey ? inferredState : undefined;
  const changeInferred = (v: Inferred | null) => {
    setInferredState(v ?? undefined);
    setInferred(key, v);
  };
  // Inference emits no `required`: absence is nullability, so every inferred field counts as present.
  const recordSchema: TypeSchema | null = stream?.recordSchema ?? (inferred?.confirmed ? assumePresent(inferred.schema) : null);
  const schemaSource = stream?.recordSchema ? "manifest" : inferred?.confirmed ? "inferred" : undefined;
  const suggestSchema: TypeSchema | null = stream?.recordSchema ?? inferred?.schema ?? null;
  const fnOutputs = useTransformOutputs(draft.mapping.flatMap((r) => (r.transform && "functionId" in r.transform ? [r.transform] : [])));
  const ctx = { columns: table.columns, recordSchema, schemaSource, connectorKey, fnOutputs } as const;
  const built = syncInputFrom(draft, ctx);
  const errors = built.ok ? {} : built.errors;
  const warnings = built.warnings;
  const shown = (field: string): string | undefined => active?.fields[field] ?? (attempted ? errors[field] : undefined);

  // Row messages: what a row is missing waits for a save attempt; its other blocking problems show at once.
  const rowMessages: Record<number, string> = {};
  const rowWarnings: Record<number, string> = {};
  for (const r of draft.mapping) {
    const m = errors[rowErrorKey(r.uid)];
    if (m && (attempted || !/^(Enter a source|Pick a column)/.test(m))) rowMessages[r.uid] = m;
    if (warnings[rowErrorKey(r.uid)]) rowWarnings[r.uid] = warnings[rowErrorKey(r.uid)]!;
  }

  async function save() {
    setAttempted(true);
    if (!built.ok || formulaBad || savingRef.current || !canEdit) return;
    const input = built.value;
    const body = diffSync(sync ? origin : null, input);
    const sentKey = currentKey;
    savingRef.current = true;
    setSaving(true);
    try {
      if (sync && Object.keys(body).length === 0) {
        // Nothing differs from the server's version (only spelling, e.g. spaces in the cron): nothing to send.
        setOrigin(input);
        setDraftState((cur) => (draftKey(cur) === sentKey ? draftFromInput(input) : cur));
        setRefusal(null);
        setAttempted(false);
        return;
      }
      const saved = sync ? await platform.patch<InflowSync>(`/v1/inflow/syncs/${sync.id}`, body) : await platform.post<InflowSync>(`/v1/tables/${table.id}/inflow/syncs`, input);
      setRefusal(null);
      setAttempted(false);
      queryClient.setQueryData<InflowSync[]>(qk.syncs(table.id), (list) => (list ? (sync ? list.map((s) => (s.id === saved.id ? saved : s)) : [...list.filter((s) => s.id !== saved.id), saved]) : [saved]));
      if (latestKey.current === sentKey) {
        // Nothing was typed meanwhile: take the server's version (pinned function versions, the trimmed cron); the held copy goes.
        setDraftState(draftFromSync(saved));
        setOrigin(inputOfSync(saved));
      } else {
        // More was typed while it saved: keep it, over a base that now includes what was sent.
        setOrigin(sync ? ({ ...(origin as InflowSyncInput), ...body } as InflowSyncInput) : inputOfSync(saved));
      }
      void queryClient.invalidateQueries({ queryKey: qk.syncs(table.id) });
      void queryClient.invalidateQueries({ queryKey: qk.syncLastRun(saved.id) });
      if (!sync) {
        const carried = inferredState;
        dropHeld(key);
        if (carried) setInferred(heldKey(table.id, saved.id), carried);
        onCreated(saved);
      }
    } catch (e) {
      setRefusal({ key: sentKey, refusal: refusalOf(e) });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const [inferState, setInferState] = React.useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  async function infer() {
    const req = inferRequestFrom(draft, connectorKey);
    if (!req) return;
    setInferState({ busy: true, error: null });
    try {
      const schema = TypeSchemaSchema.safeParse(await platform.post<unknown>("/v1/inflow/infer-schema", req));
      if (!schema.success) {
        setInferState({ busy: false, error: "The server's answer was not a valid schema." });
        return;
      }
      if (!schema.data.properties || Object.keys(schema.data.properties).length === 0) {
        setInferState({ busy: false, error: "The sample had no fields to infer." });
        return;
      }
      changeInferred({ key: inferKey, schema: schema.data, confirmed: false });
      setInferState({ busy: false, error: null });
    } catch (e) {
      setInferState({ busy: false, error: describeError(e).title });
    }
  }

  const [deleting, setDeleting] = React.useState<string | null>(null);
  async function remove() {
    if (!sync) return;
    setDeleting(null);
    if (!(await confirm({ title: `Delete "${sync.name}"?`, description: "Its run history goes with it. Rows already imported stay.", confirmLabel: "Delete sync", destructive: true }))) return;
    try {
      await platform.del(`/v1/inflow/syncs/${sync.id}`);
      dropHeld(key);
      queryClient.setQueryData<InflowSync[]>(qk.syncs(table.id), (list) => list?.filter((s) => s.id !== sync.id));
      void queryClient.invalidateQueries({ queryKey: qk.syncs(table.id) });
      onDeleted();
    } catch (e) {
      setDeleting(describeError(e).title);
    }
  }

  // Closing a clean editor also releases what it kept (an inferred schema); unsaved edits stay held.
  function close() {
    if (!dirty) dropHeld(key);
    onClose();
  }

  function discard() {
    dropHeld(key);
    setDraftState(sync ? draftFromSync(sync) : emptyDraft());
    setOrigin(sync ? inputOfSync(sync) : null);
    setRefusal(null);
    setAttempted(false);
    setDeleting(null);
    changeInferred(null);
    if (!sync) onClose();
  }

  // The dry-run preview can use the draft's valid unsaved changes (what a save would send), or the saved sync.
  const previewOverrides: Partial<InflowSyncInput> = sync && dirty && built.ok ? diffSync(origin, built.value) : {};
  const previewState: "saved" | "unsaved" | "invalid" = !dirty || !sync ? "saved" : built.ok && Object.keys(previewOverrides).length > 0 ? "unsaved" : built.ok ? "saved" : "invalid";
  const before = sync ? { mode: sync.mode, stream: sync.stream, connectionId: sync.connectionId, cursorField: sync.cursorField, params: sync.params } : null;
  const cursorResets = before !== null && built.ok && resetsCursor(before, built.value);
  const editable = canEdit && !saving;
  const issueLines = [...draftIssues(draft, ctx), ...(formulaBad ? ["A transform expression does not parse: fix it or remove the transform"] : [])];
  const keyColumns = writableColumns(table.columns).filter((c) => c.unique || c.id === draft.upsertKeyColumnId);
  const connectionOptions = connections.data ?? [];

  return (
    <section aria-label={sync ? `Sync ${sync.name}` : "New sync"} data-testid="sync-editor" className="space-y-4 rounded-lg border bg-background p-4">
      <div className="flex items-start justify-between gap-3">
        <h3 className={sectionTitleClass}>{sync ? sync.name : "New sync"}</h3>
        <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={close}>
          Close
        </Button>
      </div>
      {!canEdit && <p className="text-xs text-muted-foreground">You can look at this sync but not change it: editing needs the manage_inflow permission.</p>}

      <fieldset disabled={!editable} className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
          <Field label="Name" htmlFor="sync-name" required error={shown("name")}>
            <Input id="sync-name" aria-label="Sync name" value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} />
          </Field>
          <div className="flex items-end gap-2 pb-1">
            <Switch id="sync-enabled" checked={draft.enabled} onCheckedChange={(v) => setDraft((d) => ({ ...d, enabled: v }))} />
            <Label htmlFor="sync-enabled" className="text-sm">
              Enabled
            </Label>
          </div>
        </div>

        <div className="space-y-3">
          <h4 className={eyebrowClass}>Source</h4>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Connection" required error={shown("connectionId")}>
              <Select value={draft.connectionId ?? ""} onValueChange={(id) => setDraft((d) => withConnection(d, id, types.data?.find((t) => t.key === connections.data?.find((c) => c.id === id)?.connectorKey)?.streams ?? []))}>
                <SelectTrigger className="w-full" aria-label="Connection">
                  <SelectValue placeholder={connections.isLoading ? "Loading…" : "Pick a connection"} />
                </SelectTrigger>
                <SelectContent>
                  {connectionOptions.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name} ({c.connectorKey})
                    </SelectItem>
                  ))}
                  {draft.connectionId && !conn && <SelectItem value={draft.connectionId}>Unknown connection</SelectItem>}
                </SelectContent>
              </Select>
              {connections.isSuccess && connectionOptions.length === 0 && (
                <p className="mt-1 text-xs text-muted-foreground">
                  No connections yet. Add one on the{" "}
                  <Link className="underline" href={`${base}/connections`}>
                    Connections page
                  </Link>
                  .
                </p>
              )}
            </Field>
            <Field label="Stream" required error={shown("stream")}>
              <Select value={draft.stream} onValueChange={(k) => { const s = streams.find((x) => x.key === k); if (s) setDraft((d) => withStream(d, s)); }}>
                <SelectTrigger className="w-full" aria-label="Stream">
                  <SelectValue placeholder={draft.connectionId ? "Pick a stream" : "Pick a connection first"} />
                </SelectTrigger>
                <SelectContent>
                  {streams.map((s) => (
                    <SelectItem key={s.key} value={s.key}>
                      {s.name}
                    </SelectItem>
                  ))}
                  {draft.stream && !stream && <SelectItem value={draft.stream}>{draft.stream}</SelectItem>}
                </SelectContent>
              </Select>
            </Field>
          </div>
          {draft.connectionId && draft.stream && <ParamsEditor draft={draft} setDraft={setDraft} connectorKey={connectorKey} disabled={!editable} attempted={attempted} error={shown("params")} />}
        </div>

        <RecordFields
          stream={stream?.recordSchema ?? null}
          inferred={inferred}
          stale={inferredState !== undefined && inferredState.key !== inferKey}
          canInfer={inferRequestFrom(draft, connectorKey) !== null}
          busy={inferState.busy}
          error={inferState.error}
          disabled={!editable}
          onInfer={infer}
          onChange={changeInferred}
        />

        <div className="space-y-2">
          <h4 className={eyebrowClass}>Filters</h4>
          <Field error={shown("filters")} help="Only records that pass are synced. Paths are fields of each source record (status, owner.name), not columns. A rule's inputs read those fields too.">
            <RuleConditionEditor
              value={draft.filters}
              onChange={(v) => setDraft((d) => ({ ...d, filters: (v ?? null) as SyncDraft["filters"] }))}
              fields={filterPaths(suggestSchema)}
              allowCustomPath
              disabled={!editable}
              emptyText="No filter: every record is synced."
            />
          </Field>
          <Field
            label="Rules date"
            htmlFor="sync-as-of"
            error={shown("asOf")}
            help="The record's date that picks which version of each rule the filter and transforms use, e.g. $.trip_date (a datetime counts in the workspace time zone). Empty: the day of the run."
          >
            <Input id="sync-as-of" aria-label="Rules date path" className="font-mono sm:w-64" list="sync-as-of-fields" placeholder="$.trip_date" value={draft.asOf} disabled={!editable} onChange={(e) => setDraft((d) => ({ ...d, asOf: e.target.value }))} />
            <datalist id="sync-as-of-fields">
              {Object.keys(suggestSchema?.properties ?? {}).map((f) => (
                <option key={f} value={`$.${f}`} />
              ))}
            </datalist>
          </Field>
        </div>

        <div className="space-y-3">
          <h4 className={eyebrowClass}>When</h4>
          <Field label="Trigger">
            <Select value={draft.trigger} onValueChange={(v) => setDraft((d) => withTrigger(d, v as SyncDraft["trigger"]))}>
              <SelectTrigger className="w-full sm:w-64" aria-label="Trigger">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TRIGGERS.map((t) => (
                  <SelectItem key={t} value={t}>
                    {triggerLabel(t)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {draft.trigger === "schedule" && (
            <Field label="Schedule" required>
              <SchedulePicker value={draft.scheduleCron} onChange={(c) => setDraft((d) => ({ ...d, scheduleCron: c }))} disabled={!editable} error={shown("scheduleCron")} />
            </Field>
          )}
          {draft.trigger === "manual" && <p className="text-xs text-muted-foreground">Runs only when someone starts it.</p>}
          {draft.trigger === "webhook" && <p className="text-xs text-muted-foreground">Records are pushed by the source, so the sync is always incremental and keeps rows.</p>}
        </div>

        <div className="space-y-2">
          <h4 className={eyebrowClass}>Mapping</h4>
          <MappingEditor
            ws={wsId}
            rows={draft.mapping}
            update={(fn) => setDraft((d) => ({ ...d, mapping: fn(d.mapping) }))}
            columns={table.columns}
            recordSchema={recordSchema}
            suggestSchema={suggestSchema}
            disabled={!editable}
            messages={rowMessages}
            onFormulaValidity={setFormulaValid}
            warnings={rowWarnings}
            inferred={schemaSource === "inferred"}
            serverMessages={active?.rowMessages ?? {}}
            autoMapHint={inferred && !inferred.confirmed ? "Confirm the inferred types above first." : stream && !stream.recordSchema ? "Infer the record fields from a sample first." : "Pick a connection and stream first."}
          />
          {active && active.general.length > 0 && (
            <ul role="alert" className="space-y-0.5 text-xs text-destructive">
              {active.general.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-3">
          <h4 className={eyebrowClass}>Import behaviour</h4>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label="Upsert key"
              error={shown("upsertKeyColumnId")}
              help={keyColumns.length === 0 ? "No unique column yet. Make a column unique on the Columns tab to update rows instead of adding duplicates." : "Records with the same key update the existing row. Must be a mapped, unique column with a finished index."}
            >
              <Select value={draft.upsertKeyColumnId ?? NONE} onValueChange={(v) => setDraft((d) => ({ ...d, upsertKeyColumnId: v === NONE ? null : v }))}>
                <SelectTrigger className="w-full" aria-label="Upsert key">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>No key (every record is a new row)</SelectItem>
                  {keyColumns.map((c) => (
                    <SelectItem key={c.id} value={c.id} disabled={c.indexStatus !== "ready" && c.id !== draft.upsertKeyColumnId}>
                      {c.label}
                      {c.indexStatus !== "ready" && ` (index ${c.indexStatus})`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Mode" error={shown("mode")} help={draft.trigger === "webhook" ? "A webhook sync is always incremental." : undefined}>
              <Select value={draft.mode} disabled={draft.trigger === "webhook"} onValueChange={(v) => setDraft((d) => withMode(d, v as SyncDraft["mode"]))}>
                <SelectTrigger className="w-full" aria-label="Mode">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="full">Full: read everything each run</SelectItem>
                  <SelectItem value="incremental">Incremental: only what changed since the cursor</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            {draft.mode === "incremental" && draft.trigger !== "webhook" && (
              <Field label="Cursor field" htmlFor="sync-cursor" required error={shown("cursorField")} help="The source field that rises with each change, e.g. updated_at. Use {{cursor}} in a query parameter to send its last value.">
                <Input id="sync-cursor" aria-label="Cursor field" className="font-mono" list="sync-cursor-fields" placeholder="updated_at" value={draft.cursorField} onChange={(e) => setDraft((d) => ({ ...d, cursorField: e.target.value }))} />
                <datalist id="sync-cursor-fields">
                  {[...(stream?.cursorField ? [stream.cursorField] : []), ...Object.keys(suggestSchema?.properties ?? {})].map((f) => (
                    <option key={f} value={f} />
                  ))}
                </datalist>
              </Field>
            )}
            <Field label="Rows missing from the source" error={shown("onDelete")} help={draft.mode === "incremental" ? "Only a full sync can archive or delete rows that disappear from the source." : undefined}>
              <Select value={draft.onDelete} onValueChange={(v) => setDraft((d) => ({ ...d, onDelete: v as SyncDraft["onDelete"] }))}>
                <SelectTrigger className="w-full" aria-label="On delete">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="keep">Keep them</SelectItem>
                  <SelectItem value="mark" disabled={draft.mode === "incremental"}>
                    Archive them
                  </SelectItem>
                  <SelectItem value="delete" disabled={draft.mode === "incremental"}>
                    Delete them
                  </SelectItem>
                </SelectContent>
              </Select>
            </Field>
          </div>
        </div>
      </fieldset>

      {cursorResets && <p className="text-xs text-muted-foreground">Saving restarts the cursor: the next run reads everything again.</p>}
      {(dirty || failed || formulaBad) && (
        <div role="status" data-testid="sync-unsaved" className="space-y-1 rounded-md border border-warning/40 bg-warning-subtle px-3 py-2 text-xs text-warning-foreground">
          <p className="font-medium">Not saved</p>
          {active ? <p>The last save was refused: {active.title}. Your changes are kept; fix the marked fields and save again.</p> : failed ? <p>The last save failed ({refusal!.refusal.title}). Your changes are kept.</p> : issueLines.length > 0 ? <p>{issueLines.length === 1 ? "1 thing to fix before this can be saved" : `${issueLines.length} things to fix before this can be saved`}{attempted ? ":" : "."}</p> : <p>Your changes are kept while you stay on this page; reloading or leaving it loses them.</p>}
          {attempted && issueLines.length > 0 && (
            <ul className="list-disc pl-4">
              {issueLines.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {active && (
        <p role="alert" data-testid="sync-save-error" className="text-sm text-destructive">
          {active.title}
        </p>
      )}
      {deleting && (
        <p role="alert" className="text-sm text-destructive">
          {deleting}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex gap-2">
          {canEdit && sync && (
            <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => void remove()}>
              <Trash2Icon /> Delete sync
            </Button>
          )}
          {canEdit && dirty && (
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={discard}>
              Discard changes
            </Button>
          )}
        </div>
        {canEdit && (
          <Button type="button" onClick={() => void save()} disabled={saving || formulaBad || (!dirty && sync !== null)}>
            {saving ? "Saving…" : failed ? "Retry" : sync ? "Save changes" : "Create sync"}
          </Button>
        )}
      </div>
      {sync && <SyncOps table={table} sync={sync} canManage={canEdit} canImport={canImport} overrides={previewOverrides} overridesState={previewState} live={live} />}
    </section>
  );
}

/** The fields of the source record: from the connector, or inferred from a sample and confirmed (types can be corrected). */
function RecordFields({
  stream,
  inferred,
  stale,
  canInfer,
  busy,
  error,
  disabled,
  onInfer,
  onChange,
}: {
  stream: TypeSchema | null;
  inferred: Inferred | undefined;
  stale: boolean;
  canInfer: boolean;
  busy: boolean;
  error: string | null;
  disabled: boolean;
  onInfer: () => void;
  onChange: (v: Inferred | null) => void;
}) {
  if (stream) {
    const n = Object.keys(stream.properties ?? {}).length;
    return (
      <div className="space-y-1">
        <h4 className={eyebrowClass}>Record fields</h4>
        <p className="text-xs text-muted-foreground">The connector describes this stream ({n === 1 ? "1 field" : `${n} fields`}); mappings are type-checked against it.</p>
      </div>
    );
  }
  const fields = Object.entries(inferred?.schema.properties ?? {});
  return (
    <div className="space-y-2" data-testid="record-fields">
      <h4 className={eyebrowClass}>Record fields</h4>
      {!inferred && <p className="text-xs text-muted-foreground">This stream does not describe its records. Infer the fields from a sample to auto-map and type-check the mapping (the server checks only connector-described types).</p>}
      {stale && <p className="text-xs text-warning-foreground">The connection, stream or params changed since these fields were inferred. Infer again.</p>}
      {inferred && (
        <div className="space-y-2 rounded-md border p-2">
          <p className="text-xs text-muted-foreground">
            Inferred from a sample; check each type.{" "}
            {inferred.confirmed ? <span className="font-medium text-success-foreground">Types confirmed.</span> : <span className="font-medium">Not confirmed yet: Auto-map and type checks wait for you.</span>}
          </p>
          <ul className="space-y-1">
            {fields.map(([name, f]) => {
              const choice = FIELD_TYPE_CHOICES.find((c) => c.type === f["x-wb-type"]);
              return (
                <li key={name} className="flex items-center gap-2 text-sm">
                  <span className="min-w-32 flex-1 truncate font-mono text-xs" title={name}>
                    {name}
                  </span>
                  {choice ? (
                    <Select value={choice.type} disabled={disabled} onValueChange={(v) => onChange({ ...inferred, schema: withFieldType(inferred.schema, name, v as (typeof FIELD_TYPE_CHOICES)[number]["type"]) })}>
                      <SelectTrigger size="sm" className="w-40" aria-label={`Type of ${name}`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {FIELD_TYPE_CHOICES.map((c) => (
                          <SelectItem key={c.type} value={c.type}>
                            {c.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <span className="w-40 text-xs text-muted-foreground">{f["x-wb-type"]}</span>
                  )}
                </li>
              );
            })}
          </ul>
          {!disabled && (
            <div className="flex gap-2">
              {inferred.confirmed ? (
                <Button type="button" size="sm" variant="outline" onClick={() => onChange({ ...inferred, confirmed: false })}>
                  Change types
                </Button>
              ) : (
                <Button type="button" size="sm" onClick={() => onChange({ ...inferred, confirmed: true })}>
                  Confirm inferred types
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {!disabled && (
        <Button type="button" size="sm" variant="outline" disabled={!canInfer || busy} onClick={onInfer} title={canInfer ? undefined : "Pick a connection and stream, and fix the params, first"}>
          <WandSparklesIcon /> {busy ? "Reading a sample…" : inferred ? "Infer again" : "Infer from sample"}
        </Button>
      )}
      {error && (
        <p role="alert" data-testid="infer-error" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
