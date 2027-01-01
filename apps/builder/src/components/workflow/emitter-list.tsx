"use client";

import * as React from "react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import type { EmitOn, EmitterDTO, EmitterInput, EmitterTarget, InvokerDTO } from "@wb/types";
import { RuleConditionEditor } from "@/components/rules/rule-condition";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { RolePicker } from "@wb/ui/blocks/role-picker";
import { Switch } from "@wb/ui/components/switch";
import { Textarea } from "@wb/ui/components/textarea";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useQueries } from "@tanstack/react-query";
import { useMembers } from "@wb/core/table-grid/use-table-query";
import { useWorkspace } from "@/lib/workspace";
import { memberOptions } from "./member-options";
import { conditionPaths } from "./condition-paths";
import { useBuilder } from "./context";
import { useBoundTable, useInvokers, useRoles, useTableOptions, useWorkspaceWorkflows } from "./data";
import { defaultConfig, describeTarget, EMIT_ON_LABEL, emitterInputFrom, mappingColumns, NOTIFY_KINDS, positionIn, TARGET_LABEL, TARGETS, type EmitterDraft, type ListRole } from "./emitter-form";
import { EventTypePicker } from "./event-type-picker";
import { failText, isRefusal } from "./fail-text";
import { useHeldDraft, useSyncHeld } from "./held-drafts";
import { KIND_LABEL } from "./invoker-form";
import { MappingPicker } from "./mapping-picker";
import { callTokens, configInputs, connectorConfig, inputsFromText, issuesByField, mergeRows, positionsAfterMove, problemsByField, textOfInput, type EmitterRowLike } from "./pipeline-forms";
import { TemplateRowsEditor } from "./template-rows-editor";
import { stableJson, without } from "./template-rows";
import { InputsEditor } from "./transition-inspector/inputs-editor";
import { OperationPicker, useOperationInfo } from "./transition-inspector/operation-picker";
import { SaveHint, useGraphWrite } from "./transition-inspector/shared";
import { appendToken } from "./transition-inspector/append-token";
import { TokenPicker } from "./transition-inspector/token-picker";
import { useSaveChannel } from "./transition-inspector/use-serial-save";

// A list of emitters at one place of the workflow: the run-end hooks (`run_completed`, `run_failed`) on the workflow,
// `state_enter` / `state_exit` on a state, or the non-connector post-actions of a transition (the After tab keeps the
// connector cards). Every target of 02's `EmitterTarget` can be added; a fresh card is not saved until it is complete.
//
// INTERFACE NOTES (frozen 02, nothing changed): (1) D's create_row / update_row config is `{table: <table KEY>, rowRef?, mapping}`
// with mapping = column key → template over {payload, run, row}; `MappingPicker` maps output → column in the other
// direction, so a column-first values editor is used here. (2) D does not type-check create_row / update_row mappings at
// save time (Task 7 note), only event payload mappings; a `type_mismatch` from any target is shown on the row it names.
// (3) A connector emitter here edits the operation, inputs, condition and enabled flag; its retry policy, failure policy and
// write-back are kept as they are (they are edited on a transition's After tab).

type Row = EmitterRowLike<EmitterDTO> & { newOn?: EmitOn; newTarget?: EmitterTarget };

/** Lets the After step add an emitter of a chosen target from its one Add menu. */
export type EmitterListHandle = { add: (target: EmitterTarget) => void };
let nextUid = 1;
const newUid = () => nextUid++;

// Session state shared by every mount of a list: ids created by a card's first save (by row key, so a remounted card
// PATCHes and keeps its channel), ids removed here (a stale graph must not bring them back), the rows per list scope.
const createdIds = new Map<string, string>();
const removedIds = new Set<string>();
const sessionRows = new Map<string, Row[]>();

type Draft = {
  target: EmitterTarget;
  config: Record<string, unknown>;
  payloadMapping: Record<string, unknown>;
  condition: unknown;
  enabled: boolean;
  retry: EmitterInput["retry"];
  onFailure: EmitterInput["onFailure"];
  writeBack: EmitterInput["writeBack"];
  transform: EmitterInput["transform"];
};

const draftOfDto = (e: Partial<EmitterInput>): Draft => ({
  target: e.target ?? "event",
  config: e.config ?? defaultConfig("event"),
  payloadMapping: e.payloadMapping ?? {},
  condition: e.condition ?? null,
  enabled: e.enabled ?? true,
  retry: e.retry ?? null,
  onFailure: e.onFailure ?? null,
  writeBack: e.writeBack ?? null,
  transform: e.transform ?? null,
});

// Drafts a card cannot save (incomplete, unfinished rows, refused or failed), by row key: a card that unmounts and comes back
// (another selection or tab) shows what the person typed. Released when the draft is saved or the card removed.
const heldDrafts = new Map<string, Draft>();

type Place = { emitOn: EmitOn; stateKey?: string; transitionKey?: string };

function bodyOf(d: Draft, place: Place, position: number) {
  const draft: EmitterDraft = {
    ...place,
    target: d.target,
    config: d.config,
    condition: (d.condition ?? null) as never,
    payloadMapping: d.payloadMapping,
    retry: d.retry ?? null,
    onFailure: d.onFailure ?? null,
    writeBack: d.writeBack ?? null,
    transform: d.transform ?? null,
    enabled: d.enabled,
    position,
  };
  return emitterInputFrom(draft);
}

export function EmitterList({
  scope,
  on,
  stateKey,
  transitionKey,
  exclude = [],
  intro,
  role = "only-list",
  embedded = false,
  onCount,
  handle,
}: {
  /** Unique per list (session state is kept under it). */
  scope: string;
  on: EmitOn[];
  stateKey?: string;
  transitionKey?: string;
  /** Targets this list leaves to another editor (the After tab's connector cards). */
  exclude?: EmitterTarget[];
  intro?: string;
  /** With the After tab's connector cards above it, a transition hook's second list is "other-list" (positions after theirs). */
  role?: ListRole;
  /** Shown inside a merged list that owns the Add menu, the intro and the empty text. */
  embedded?: boolean;
  onCount?: (n: number) => void;
  handle?: React.Ref<EmitterListHandle>;
}) {
  const w = useGraphWrite();
  const { b } = w;
  const emitters = b.graph.emitters;
  const mine = React.useCallback(
    (all: EmitterDTO[]) => all.filter((e) => on.includes(e.emitOn) && (stateKey === undefined || e.stateKey === stateKey) && (transitionKey === undefined || e.transitionKey === transitionKey) && !exclude.includes(e.target)),
    [on, stateKey, transitionKey, exclude],
  );
  const [rows, setRows] = React.useState<Row[]>(() => mergeRows(sessionRows.get(scope) ?? [], mine(emitters), createdIds, removedIds, newUid));
  // The graph refetches after every save: merge it in, never rebuild (an in-flight create must not vanish or repeat).
  const [seen, setSeen] = React.useState(emitters);
  if (seen !== emitters) {
    setSeen(emitters);
    setRows((prev) => mergeRows(prev, mine(emitters), createdIds, removedIds, newUid) as Row[]);
  }
  React.useEffect(() => {
    sessionRows.set(scope, rows);
  }, [rows, scope]);

  const [adding, setAdding] = React.useState<EmitOn>(on[0]!);
  React.useEffect(() => {
    onCount?.(rows.length);
  }, [onCount, rows.length]);
  // Appends to the list as it is now (not as of the last render): two quick adds keep both.
  const rowsRef = React.useRef(rows);
  React.useEffect(() => {
    rowsRef.current = rows;
  });
  React.useImperativeHandle(handle, () => ({
    add: (target) => {
      const uid = newUid();
      const next = [...rowsRef.current, { uid, rowKey: `new:${scope}:${uid}`, id: null, dto: null, newOn: on[0]!, newTarget: target }];
      rowsRef.current = next;
      setRows(next);
    },
  }));
  const [failure, setFailure] = React.useState<{ uid: number; error: unknown } | null>(null);
  const report = React.useCallback((uid: number, error: unknown) => setFailure((f) => (error === null ? (f?.uid === uid ? null : f) : { uid, error })), []);
  const [unsaved, setUnsaved] = React.useState<Record<number, boolean>>({});
  const unsavedCount = rows.filter((r) => unsaved[r.uid]).length;
  React.useEffect(() => {
    if (unsavedCount === 0) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsavedCount]);

  // Moving renumbers every card (positions may all be 0 on old data): each card saves its new position, and the old order
  // comes back if one of those saves fails.
  const [orderVersion, setOrderVersion] = React.useState(0);
  const beforeMove = React.useRef<Row[] | null>(null);
  const move = (n: number, by: -1 | 1) => {
    const { order } = positionsAfterMove(rows.map((r) => r.rowKey), n, by);
    beforeMove.current = rows;
    setRows(order.map((k) => rows.find((r) => r.rowKey === k)!));
    setOrderVersion((v) => v + 1);
  };
  const revertMove = React.useCallback(() => {
    if (!beforeMove.current) return;
    setRows(beforeMove.current);
    beforeMove.current = null;
    setOrderVersion((v) => v + 1);
  }, []);

  return (
    <div className="space-y-3" data-testid={`emitter-list-${scope.split(":").pop()}`}>
      {intro && !embedded && <p className="text-xs text-muted-foreground">{intro}</p>}
      <fieldset disabled={!b.editable} className="space-y-3">
        {rows.length === 0 && !embedded && <p className="text-xs text-muted-foreground">No emitters here yet.</p>}
        {rows.map((r, n) => (
          <EmitterCard
            key={r.uid}
            row={r}
            place={{ emitOn: r.dto?.emitOn ?? r.newOn ?? on[0]!, ...(stateKey !== undefined ? { stateKey } : {}), ...(transitionKey !== undefined ? { transitionKey } : {}) }}
            newTarget={r.newTarget}
            position={positionIn(role, n)}
            index={n}
            first={n === 0}
            last={n === rows.length - 1}
            exclude={exclude}
            orderVersion={orderVersion}
            onMove={(by) => move(n, by)}
            onMoveFailed={revertMove}
            onRemoved={() => {
              setRows((rs) => rs.filter((x) => x.uid !== r.uid));
              setUnsaved((u) => ({ ...u, [r.uid]: false }));
            }}
            onUnsaved={(v) => setUnsaved((u) => (u[r.uid] === v ? u : { ...u, [r.uid]: v }))}
            onCreated={(id) => setRows((rs) => rs.map((x) => (x.uid === r.uid ? { ...x, id } : x)))}
            onFailure={(e) => report(r.uid, e)}
          />
        ))}
        {!embedded && <div className="flex items-center gap-1.5">
          {on.length > 1 && (
            <Select value={adding} onValueChange={(v) => setAdding(v as EmitOn)}>
              <SelectTrigger size="sm" className="h-7 text-xs" aria-label="Emitter hook">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {on.map((o) => (
                  <SelectItem key={o} value={o}>
                    {EMIT_ON_LABEL[o]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              setRows((rs) => {
                const uid = newUid();
                return [...rs, { uid, rowKey: `new:${scope}:${uid}`, id: null, dto: null, newOn: adding }];
              })
            }
          >
            <PlusIcon />
            Add emitter
          </Button>
        </div>}
      </fieldset>
      {failure !== null && (
        <p role="alert" data-testid="emitter-error" className="text-xs text-destructive">
          {failText(failure.error)}
        </p>
      )}
      {unsavedCount > 0 && (
        <p role="status" data-testid="emitters-unsaved" className="rounded-md border border-warning/40 bg-warning-subtle px-2 py-1.5 text-xs text-warning-foreground">
          Not saved: finish or fix the highlighted emitters (a new emitter is saved only once it is complete). They are kept while you stay on this page, but reloading or leaving it loses them.
        </p>
      )}
    </div>
  );
}

function EmitterCard({
  row,
  newTarget,
  place,
  position,
  index,
  first,
  last,
  exclude,
  orderVersion,
  onMove,
  onMoveFailed,
  onRemoved,
  onUnsaved,
  onCreated,
  onFailure,
}: {
  row: Row;
  newTarget?: EmitterTarget;
  place: Place;
  position: number;
  /** Place in the list (for the header); `position` is what is sent. */
  index: number;
  first: boolean;
  last: boolean;
  exclude: EmitterTarget[];
  orderVersion: number;
  onMove: (by: -1 | 1) => void;
  onMoveFailed: () => void;
  onRemoved: () => void;
  onUnsaved: (v: boolean) => void;
  onCreated: (id: string) => void;
  onFailure: (e: unknown) => void;
}) {
  const w = useGraphWrite();
  const { b, platform } = w;
  const d0 = !b.editable;
  const versionId = b.graph.version.id;
  const idRef = React.useRef(row.id);
  React.useEffect(() => {
    idRef.current = row.id;
  });
  const moveSave = React.useRef(false);
  const lastBody = React.useRef<Partial<EmitterInput> | null>(null);
  const [reverted, setReverted] = React.useState(false);
  const [refusal, setRefusal] = React.useState<ReturnType<typeof describeError> | null>(null);
  const [partsBad, setPartsBad] = React.useState<Record<string, boolean>>({});

  const { channel, snapshot } = useSaveChannel<Partial<EmitterInput>>(`emitter-list:${row.rowKey}`, {
    save: async (body) => {
      const id = idRef.current ?? createdIds.get(row.rowKey);
      if (id) await platform.patch<EmitterDTO>(`/v1/emitters/${id}`, body);
      else {
        // A position-only body is only ever pushed for a saved emitter, so a create always has the whole body.
        const created = await platform.post<EmitterDTO>(`/v1/workflow-versions/${versionId}/emitters`, body as EmitterInput);
        createdIds.set(row.rowKey, created.id);
        onCreated(created.id);
      }
      lastBody.current = body;
      setRefusal(null);
      setReverted(false);
      onFailure(null);
      moveSave.current = false;
      await w.saved();
    },
    onError: (e) => {
      w.onFailure(e);
      setRefusal(describeError(e));
      // A refused value (a role or column the server does not know…) goes back to the last saved value.
      const back = lastBody.current ?? row.dto;
      const isReverted = isRefusal(e) && !!back && !!(idRef.current ?? createdIds.get(row.rowKey));
      setReverted(isReverted);
      if (isReverted && back) {
        setDraft(draftOfDto(back));
        setSeed((n) => n + 1);
      }
      if (moveSave.current) {
        moveSave.current = false;
        onMoveFailed();
      }
    },
  });

  const base: Partial<EmitterInput> = row.dto ?? {};
  const fromChannel = channel.pendingValue() ?? channel.lastSaved();
  const [draft, setDraft] = useHeldDraft<Draft>(heldDrafts, row.rowKey, () => (fromChannel || row.dto || !newTarget ? draftOfDto(fromChannel ?? base) : { ...draftOfDto({}), target: newTarget, config: defaultConfig(newTarget) }));
  const [seed, setSeed] = React.useState(0);
  const built = bodyOf(draft, place, position);
  const blocked = !built.ok || Object.values(partsBad).some(Boolean);
  // A refusal of a saved emitter put the field back, so nothing is left unsaved; any other failure, and the refusal of an
  // emitter that was never saved, keeps the user's value and counts as unsaved.
  const errored = snapshot.status === "error" && !reverted;
  // The server's value in the shape a draft builds, to tell a newer server value (another editor) from our own save.
  const canon = (() => {
    if (!row.dto) return "";
    const r = bodyOf(draftOfDto(row.dto), place, row.dto.position ?? position);
    return r.ok ? stableJson({ ...r.value, position: 0 }) : "";
  })();
  const heldJson = React.useRef(built.ok ? stableJson({ ...built.value, position: 0 }) : canon);
  // Someone else's change: adopt it unless an edit is waiting, saving or held back.
  React.useEffect(() => {
    if (!row.dto || canon === "" || canon === heldJson.current || blocked || errored || channel.busy()) return;
    heldJson.current = canon;
    setDraft(draftOfDto(row.dto));
    setSeed((n) => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canon]);
  const unsaved = blocked || errored;
  useSyncHeld(heldDrafts, row.rowKey, unsaved, draft);
  React.useEffect(() => {
    onUnsaved(unsaved);
    return () => onUnsaved(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unsaved]);

  const edit = (p: Partial<Draft>) => {
    const next = { ...draft, ...p };
    setDraft(next);
    const r = bodyOf(next, place, position);
    if (r.ok) {
      heldJson.current = stableJson({ ...r.value, position: 0 });
      channel.push(r.value);
    }
  };
  const editConfig = (p: Record<string, unknown>) => edit({ config: { ...draft.config, ...p } });
  const part = (name: string) => (ok: boolean) => setPartsBad((s) => (s[name] === !ok ? s : { ...s, [name]: !ok }));

  // A move renumbers every card: this card saves its new position (only when it can be saved at all).
  const seenOrder = React.useRef(orderVersion);
  React.useEffect(() => {
    if (seenOrder.current === orderVersion) return;
    seenOrder.current = orderVersion;
    if (d0) return;
    if (!(row.id || createdIds.has(row.rowKey))) return; // never saved: it takes its position when it is first saved
    const r = bodyOf(draft, place, position);
    moveSave.current = true;
    // A draft that cannot be saved as a whole still gets its new position (the server's copy keeps its old fields).
    channel.push(r.ok ? r.value : { position });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderVersion]);

  async function remove() {
    // The pending edit is not dropped until the delete succeeds (a failed delete keeps it).
    channel.flush();
    await channel.idle();
    const id = idRef.current ?? createdIds.get(row.rowKey);
    try {
      if (id) {
        await platform.del(`/v1/emitters/${id}`);
        removedIds.add(id);
        await w.saved();
      }
      channel.discard();
      heldDrafts.delete(row.rowKey);
      onRemoved();
    } catch (e) {
      w.onFailure(e);
      onFailure(e);
    }
  }

  const table = useBoundTable(b.graph.workflow.tableId).data ?? null;
  const paths = conditionPaths({ columns: table?.columns ?? [], runVariables: b.graph.version.runVariablesSchema, form: null, attributes: [] });
  const tokens = callTokens({ columns: table?.columns ?? [], runVariables: b.graph.version.runVariablesSchema, inputKeys: [], calls: [], stage: "post_action" });
  const errors = built.ok ? {} : built.errors;
  const targets = TARGETS.filter((t) => !exclude.includes(t) || t === draft.target);
  const payloadKeys = Object.keys(draft.payloadMapping);
  const payloadIssues = issuesByField((refusal?.issues ?? []) as never, payloadKeys);

  const changeTarget = (t: EmitterTarget) => {
    setPartsBad({});
    setSeed((n) => n + 1);
    edit({ target: t, config: defaultConfig(t), payloadMapping: {} });
  };

  return (
    <div data-testid="emitter-card" data-target={draft.target} className="space-y-2 rounded-md border p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-xs font-medium">
          {index + 1}. {TARGET_LABEL[draft.target]} <span className="font-normal text-muted-foreground">· {EMIT_ON_LABEL[place.emitOn]}{describeTarget(draft.target, draft.config) ? ` · ${describeTarget(draft.target, draft.config)}` : ""}</span>
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button type="button" size="icon-xs" variant="ghost" aria-label="Move emitter up" disabled={first || d0} onClick={() => onMove(-1)}>
            <ArrowUpIcon />
          </Button>
          <Button type="button" size="icon-xs" variant="ghost" aria-label="Move emitter down" disabled={last || d0} onClick={() => onMove(1)}>
            <ArrowDownIcon />
          </Button>
          <Button type="button" size="xs" variant="ghost" className="text-destructive hover:text-destructive" disabled={d0} onClick={() => void remove()}>
            <Trash2Icon />
            Remove
          </Button>
        </div>
      </div>

      <Field label="Do">
        <Select value={draft.target} disabled={d0} onValueChange={(v) => changeTarget(v as EmitterTarget)}>
          <SelectTrigger className="w-full" aria-label="Emitter target">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {targets.map((t) => (
              <SelectItem key={t} value={t}>
                {TARGET_LABEL[t]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>

      {draft.target === "event" && (
        <Field label="Event type" error={errors.eventType} help="Every enabled event initiator subscribed to it starts or signals its workflow.">
          <EventTypePicker value={typeof draft.config.eventType === "string" ? draft.config.eventType : ""} disabled={d0} onChange={(eventType) => editConfig({ eventType })} label="Emitter event type" />
        </Field>
      )}
      {draft.target === "invoker" && <InvokerTarget value={typeof draft.config.invokerId === "string" ? draft.config.invokerId : ""} error={errors.invokerId} disabled={d0} onChange={(invokerId) => editConfig({ invokerId })} />}
      {draft.target === "webhook" && (
        <>
          <Field label="URL" error={errors.url}>
            <Input aria-label="Webhook URL" className="h-8 font-mono text-xs" placeholder="https://example.com/hooks/workflow" value={typeof draft.config.url === "string" ? draft.config.url : ""} disabled={d0} onChange={(e) => editConfig({ url: e.target.value })} />
          </Field>
          <Field label="Headers" error={errors.headers}>
            <TemplateRowsEditor
              key={`h${seed}`}
              value={(typeof draft.config.headers === "object" && draft.config.headers !== null ? draft.config.headers : {}) as Record<string, unknown>}
              label="Webhook header"
              namePlaceholder="header"
              valuePlaceholder="value"
              heldKey={`${row.rowKey}:headers`}
              disabled={d0}
              addLabel="Add header"
              onValidity={part("headers")}
              onChange={(headers) => {
                const rest = without(draft.config, "headers");
                edit({ config: Object.keys(headers).length === 0 ? rest : { ...rest, headers } });
              }}
            />
          </Field>
        </>
      )}
      {draft.target === "notify" && <NotifyFields config={draft.config} errors={errors} disabled={d0} onChange={editConfig} tokens={tokens} table={table} />}
      {(draft.target === "create_row" || draft.target === "update_row") && (
        <RowTargetFields key={`r${seed}`} heldKey={`${row.rowKey}:values`} target={draft.target} config={draft.config} errors={errors} issues={refusal?.issues ?? []} problems={refusal?.problems ?? []} disabled={d0} tokens={tokens} onChange={(config) => edit({ config })} onValidity={part("mapping")} />
      )}
      {draft.target === "connector" && (
        <>
          <ConnectorFields key={`c${seed}`} config={draft.config} errors={errors} disabled={d0} tokens={tokens} onChange={(config) => edit({ config })} />
          <PolicyFields key={`pol${seed}`} heldKey={`${row.rowKey}:writeback`} draft={draft} errors={errors} issues={refusal?.issues ?? []} problems={refusal?.problems ?? []} disabled={d0} table={table} runVariables={b.graph.version.runVariablesSchema} onChange={edit} onValidity={part("writeback")} />
        </>
      )}

      {(draft.target === "event" || draft.target === "invoker" || draft.target === "webhook") && (
        <Field label="Payload" help="What each field of the payload is, as {{row.column}} or $.run.context.x. Leave empty to send the run's context.">
          <TemplateRowsEditor key={`p${seed}`} heldKey={`${row.rowKey}:payload`} value={draft.payloadMapping} label="Emitter payload" namePlaceholder="field" tokens={tokens} valuePlaceholder="value or {{row.field}}" errors={payloadIssues} disabled={d0} addLabel="Add field" onValidity={part("payload")} onChange={(payloadMapping) => edit({ payloadMapping })} />
        </Field>
      )}

      <Field label="Only when" help="Skipped when this is not true. Leave empty to always run.">
        <RuleConditionEditor value={(draft.condition as never) ?? null} onChange={(v) => edit({ condition: v ?? null })} fields={paths.fields} refs={paths.refs} disabled={d0} emptyText="Always run." />
      </Field>
      <div className="flex items-center gap-2">
        <Switch id={`em-enabled-${row.rowKey}`} checked={draft.enabled} disabled={d0} onCheckedChange={(v) => edit({ enabled: v })} aria-label="Emitter enabled" />
        <Label htmlFor={`em-enabled-${row.rowKey}`} className="text-xs">
          Enabled
        </Label>
      </div>

      {/* Server messages that name no row of an editor above. */}
      {(refusal?.issues ?? []).filter((x) => !x.path.split(".").some((seg) => payloadKeys.includes(seg) || mappingColumns(draft.config).includes(seg))).map((x) => (
        <p key={`${x.path}:${x.message}`} role="alert" className="text-xs text-destructive">
          Type error{x.path ? ` · ${x.path}` : ""}: {x.expected ? `expected ${x.expected}: ` : ""}
          {x.message}
        </p>
      ))}
      {snapshot.status === "error" && (
        <p role="alert" data-testid="emitter-not-saved" className="text-xs text-destructive">
          Not saved: {failText(snapshot.error)}. {reverted ? "The field went back to its last saved value." : "Your value is kept here; fix it or leaving loses this edit."}
          {!reverted && (refusal?.issues ?? []).length === 0 && asPlatformError(snapshot.error)?.code !== "invalid_definition" && (
            <Button size="xs" variant="outline" className="ml-2" onClick={() => built.ok && channel.push(built.value)}>
              Retry
            </Button>
          )}
        </p>
      )}
      {blocked && snapshot.status !== "error" && (
        <p role="status" data-testid="emitter-incomplete" className="text-xs text-destructive">
          Not saved yet: {Object.values(errors)[0] ?? "finish the highlighted rows"}.
        </p>
      )}
      {snapshot.status !== "error" && <SaveHint snapshot={snapshot} />}
    </div>
  );
}

// -------------------------------------------------------------------------------------------------- target editors

function InvokerTarget({ value, onChange, error, disabled }: { value: string; onChange: (id: string) => void; error?: string | undefined; disabled?: boolean }) {
  const platform = usePlatform();
  const current = useBuilder().graph.workflow.id;
  const workflows = useWorkspaceWorkflows();
  const live = (workflows.data ?? []).filter((w) => !w.archivedAt);
  const [picked, setPicked] = React.useState<string>("");
  // The saved config has only the initiator's id: find its workflow by looking through the workspace's workflows once.
  const searching = value !== "" && picked === "";
  const all = useQueries({ queries: (searching ? live : []).map((w) => ({ queryKey: qk.invokers(w.id), retry: false, queryFn: () => platform.get<InvokerDTO[]>(`/v1/workflows/${w.id}/invokers`) })) });
  const found = searching ? live.find((w, n) => all[n]?.data?.some((i) => i.id === value))?.id : undefined;
  const workflowId = picked || found || "";
  const invokers = useInvokers(workflowId, workflowId !== "");
  return (
    <div className="space-y-1.5" data-testid="invoker-target">
      <Field label="Workflow">
        <Select value={workflowId} disabled={disabled} onValueChange={(v) => setPicked(v)}>
          <SelectTrigger className="w-full" aria-label="Target workflow">
            <SelectValue placeholder={workflows.isPending ? "Loading…" : "Pick a workflow"} />
          </SelectTrigger>
          <SelectContent>
            {live.map((w) => (
              <SelectItem key={w.id} value={w.id}>
                {w.name}
                {w.id === current ? " (this workflow)" : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field label="Initiator" error={error} help={value !== "" && workflowId === "" ? "An initiator is set; pick its workflow to change it." : undefined}>
        <Select value={value} disabled={disabled || workflowId === ""} onValueChange={onChange}>
          <SelectTrigger className="w-full" aria-label="Target initiator">
            <SelectValue placeholder={invokers.isPending && workflowId !== "" ? "Loading…" : "Pick an initiator"} />
          </SelectTrigger>
          <SelectContent>
            {(invokers.data ?? []).map((i) => (
              <SelectItem key={i.id} value={i.id}>
                {KIND_LABEL[i.kind]} · {i.mode}
                {i.enabled === false ? " (disabled)" : ""}
              </SelectItem>
            ))}
            {value !== "" && !(invokers.data ?? []).some((i) => i.id === value) && <SelectItem value={value}>Initiator (not listed)</SelectItem>}
          </SelectContent>
        </Select>
      </Field>
      {invokers.isError && <p className="text-xs text-destructive">Could not load that workflow&apos;s initiators (you need to be able to design workflows).</p>}
    </div>
  );
}

function NotifyFields({ config, errors, disabled, onChange, tokens, table }: { config: Record<string, unknown>; errors: Record<string, string>; disabled: boolean; onChange: (p: Record<string, unknown>) => void; tokens: string[]; table: { columns: { key: string; label: string; type: string; deletedAt?: string | null }[] } | null }) {
  const roles = useRoles();
  const members = useMembers(useWorkspace().wsId);
  const to = (typeof config.to === "object" && config.to !== null ? config.to : {}) as { kind?: string; value?: string };
  const kind = NOTIFY_KINDS.find((k) => k.kind === to.kind);
  const title = typeof config.title === "string" ? config.title : "";
  const body = typeof config.body === "string" ? config.body : "";
  const memberColumns = (table?.columns ?? []).filter((c) => !c.deletedAt && c.type === "member");
  const setBody = (v: string) => {
    const rest = without(config, "body");
    onChange(v === "" ? rest : { ...rest, body: v });
  };
  return (
    <div className="space-y-2">
      <Field label="Notify" error={errors.notifyKind}>
        <Select value={to.kind ?? ""} disabled={disabled} onValueChange={(k) => onChange({ to: { kind: k } })}>
          <SelectTrigger className="w-full" aria-label="Notify who">
            <SelectValue placeholder="Pick who" />
          </SelectTrigger>
          <SelectContent>
            {NOTIFY_KINDS.map((k) => (
              <SelectItem key={k.kind} value={k.kind}>
                {k.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      {kind?.kind === "role" && (
        <Field label="Role" error={errors.notifyValue}>
          <Select value={to.value ?? ""} disabled={disabled} onValueChange={(v) => onChange({ to: { kind: "role", value: v } })}>
            <SelectTrigger className="w-full" aria-label="Notify role">
              <SelectValue placeholder="Pick a role" />
            </SelectTrigger>
            <SelectContent>
              {roles.options.map((r) => (
                <SelectItem key={r.key} value={r.key}>
                  {r.name}
                </SelectItem>
              ))}
              {to.value && !roles.options.some((r) => r.key === to.value) && <SelectItem value={to.value}>{to.value} (missing)</SelectItem>}
            </SelectContent>
          </Select>
        </Field>
      )}
      {kind?.kind === "column" && (
        <Field label="Member column" error={errors.notifyValue} help={table ? undefined : "Only workflows bound to a table have a row to read a member from."}>
          <Select value={to.value ?? ""} disabled={disabled || !table} onValueChange={(v) => onChange({ to: { kind: "column", value: v } })}>
            <SelectTrigger className="w-full" aria-label="Notify member column">
              <SelectValue placeholder="Pick a member column" />
            </SelectTrigger>
            <SelectContent>
              {memberColumns.map((c) => (
                <SelectItem key={c.key} value={c.key}>
                  {c.label}
                </SelectItem>
              ))}
              {to.value && !memberColumns.some((c) => c.key === to.value) && <SelectItem value={to.value}>{to.value} (missing)</SelectItem>}
            </SelectContent>
          </Select>
        </Field>
      )}
      {kind?.kind === "user" && (
        <Field label="User" error={errors.notifyValue} help={members.isError ? "Could not load the members, so paste the user id." : undefined}>
          {members.isError ? (
            <Input aria-label="Notify user id" className="h-8 font-mono text-xs" value={to.value ?? ""} disabled={disabled} onChange={(e) => onChange({ to: { kind: "user", value: e.target.value } })} />
          ) : (
            <Select value={to.value ?? ""} disabled={disabled} onValueChange={(v) => onChange({ to: { kind: "user", value: v } })}>
              <SelectTrigger className="w-full" aria-label="Notify user">
                <SelectValue placeholder={members.isPending ? "Loading members…" : "Pick a member"} />
              </SelectTrigger>
              <SelectContent>
                {memberOptions(members.data ?? [], to.value).map((o) => (
                  <SelectItem key={o.id} value={o.id}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
      )}
      <Field label="Title" error={errors.title}>
        <div className="flex items-center gap-1.5">
          <Input aria-label="Notification title" className="h-8 flex-1 text-xs" value={title} disabled={disabled} onChange={(e) => onChange({ title: e.target.value })} />
          <TokenPicker label="Insert token into notification title" tokens={["{{run.workflow}}", "{{run.state}}", ...tokens]} disabled={disabled} onPick={(t) => onChange({ title: appendToken(title, t) })} />
        </div>
      </Field>
      <Field label="Body">
        <div className="flex items-start gap-1.5">
          <Textarea aria-label="Notification body" className="min-h-12 flex-1 text-xs" value={body} disabled={disabled} onChange={(e) => setBody(e.target.value)} />
          <TokenPicker label="Insert token into notification body" tokens={["{{run.workflow}}", "{{run.state}}", ...tokens]} disabled={disabled} onPick={(t) => setBody(appendToken(body, t))} />
        </div>
      </Field>
    </div>
  );
}

function RowTargetFields({
  heldKey,
  target,
  config,
  errors,
  issues,
  problems,
  disabled,
  tokens,
  onChange,
  onValidity,
}: {
  heldKey: string;
  target: "create_row" | "update_row";
  config: Record<string, unknown>;
  errors: Record<string, string>;
  issues: { path: string; message: string; expected?: string | undefined }[];
  problems: { path: string; message: string }[];
  disabled: boolean;
  tokens: string[];
  onChange: (config: Record<string, unknown>) => void;
  onValidity: (ok: boolean) => void;
}) {
  const tables = useTableOptions();
  const tableKey = typeof config.table === "string" ? config.table : "";
  const option = tables.options.find((t) => t.key === tableKey);
  const target_ = useBoundTable(option?.id ?? null).data ?? null;
  const columns = (target_?.columns ?? []).filter((c) => !c.deletedAt && !c.isSystem && !c.statusWorkflowId && c.type !== "code_sequence");
  const types = Object.fromEntries(columns.map((c) => [c.key, c.type]));
  const mapping = (typeof config.mapping === "object" && config.mapping !== null ? config.mapping : {}) as Record<string, unknown>;
  const keys = Object.keys(mapping);
  const byColumn: Record<string, string[]> = {};
  for (const [k, msgs] of Object.entries(issuesByField(issues as never, keys))) (byColumn[k] ??= []).push(...msgs);
  for (const [k, msgs] of Object.entries(problemsByField(problems, keys))) (byColumn[k] ??= []).push(...msgs);
  const rowRef = typeof config.rowRef === "string" ? config.rowRef : "";
  return (
    <div className="space-y-2" data-testid="row-target-fields">
      <Field label="Table" error={errors.table} help={target === "create_row" ? "A row is added to this table when the emitter runs, written as this workflow." : "The row is changed as this workflow. A status column cannot be written here."}>
        <Select value={tableKey} disabled={disabled} onValueChange={(k) => onChange({ ...config, table: k, mapping: {} })}>
          <SelectTrigger className="w-full" aria-label="Emitter table">
            <SelectValue placeholder={tables.isPending ? "Loading…" : "Pick a table"} />
          </SelectTrigger>
          <SelectContent>
            {tables.options.map((t) => (
              <SelectItem key={t.id} value={t.key}>
                {t.name} ({t.module})
              </SelectItem>
            ))}
            {tableKey !== "" && !option && !tables.isPending && <SelectItem value={tableKey}>{tableKey} (missing)</SelectItem>}
          </SelectContent>
        </Select>
      </Field>
      {target === "update_row" && (
        <Field label="Row to update" error={errors.rowRef} help="A template that gives the row's id, for example $.row.id or {{payload.vendor_id}}.">
          <div className="flex items-center gap-1.5">
            <Input aria-label="Row reference" className="h-8 flex-1 font-mono text-xs" placeholder="$.row.id" value={rowRef} disabled={disabled} onChange={(e) => onChange({ ...config, rowRef: e.target.value })} />
            <TokenPicker label="Insert token into row reference" tokens={tokens} disabled={disabled} onPick={(t) => onChange({ ...config, rowRef: `${rowRef}${t}` })} />
          </div>
        </Field>
      )}
      <Field
        label="Values"
        error={errors.mapping}
        help="Each column gets a literal or a template over the payload, the run and the row ({{payload.sku}}, {{row.amount}}). A literal is read by the column's type here; the server checks the types again and any mismatch shows on its row."
      >
        <TemplateRowsEditor
          key={tableKey}
          heldKey={`${heldKey}:${tableKey}`}
          value={mapping}
          label="Values"
          names={columns.map((c) => ({ key: c.key, label: `${c.label} (${c.type})` }))}
          namePlaceholder="Pick a column"
          opts={{ types, nameMessage: "Pick the column" }}
          tokens={tokens}
          errors={byColumn}
          disabled={disabled || tableKey === ""}
          addLabel="Add value"
          onValidity={onValidity}
          onChange={(m) => onChange({ ...config, mapping: m })}
        />
      </Field>
    </div>
  );
}

function ConnectorFields({ config, errors, disabled, tokens, onChange }: { config: Record<string, unknown>; errors: Record<string, string>; disabled: boolean; tokens: string[]; onChange: (config: Record<string, unknown>) => void }) {
  const operation = typeof config.operation === "string" ? config.operation : "";
  const orig = React.useRef(configInputs(config));
  const [texts, setTexts] = React.useState<Record<string, string>>(() => Object.fromEntries(Object.entries(configInputs(config)).map(([k, v]) => [k, textOfInput(v)])));
  useOperationInfo(operation);
  return (
    <div className="space-y-2">
      <OperationPicker label="Emitter" value={operation} error={errors.operation} disabled={disabled} onChange={(op) => onChange(connectorConfig(config, op, inputsFromText(orig.current, texts)))} />
      <InputsEditor
        operation={operation}
        inputs={texts}
        tokens={tokens}
        disabled={disabled}
        onChange={(inputs) => {
          setTexts(inputs);
          onChange(connectorConfig(config, operation, inputsFromText(orig.current, inputs)));
        }}
      />
    </div>
  );
}

const NO_TRANSITION = "__none";

/** Retry policy, failure policy and write-back of a connector emitter (the same rules as a transition's After tab). */
function PolicyFields({
  heldKey,
  draft,
  errors,
  issues,
  problems,
  disabled,
  table,
  runVariables,
  onChange,
  onValidity,
}: {
  heldKey: string;
  draft: Draft;
  errors: Record<string, string>;
  issues: { path: string; message: string; expected?: string | undefined }[];
  problems: { path: string; message: string }[];
  disabled: boolean;
  table: Parameters<typeof MappingPicker>[0]["table"];
  runVariables: Parameters<typeof MappingPicker>[0]["runVariables"];
  onChange: (p: Partial<Draft>) => void;
  onValidity: (ok: boolean) => void;
}) {
  const b = useBuilder();
  const roles = useRoles();
  const operation = typeof draft.config.operation === "string" ? draft.config.operation : "";
  const info = useOperationInfo(operation);
  const outputs = Object.keys(info.current?.outputMapping ?? {});
  const retry = draft.retry;
  const fire = draft.onFailure?.fireTransition ?? "";
  const notify = draft.onFailure?.notify ?? [];
  const setFailure = (n: string[], f: string) => onChange({ onFailure: n.length === 0 && f === "" ? null : { ...(n.length > 0 ? { notify: n } : {}), ...(f !== "" ? { fireTransition: f } : {}) } });
  const wbFields = Object.keys(draft.writeBack ?? {});
  const byField: Record<string, string[]> = {};
  for (const [k, m] of Object.entries(issuesByField(issues as never, wbFields))) (byField[k] ??= []).push(...m);
  for (const [k, m] of Object.entries(problemsByField(problems, wbFields))) (byField[k] ??= []).push(...m);
  return (
    <div className="space-y-2" data-testid="emitter-policy">
      <div className="space-y-1.5 rounded-md border bg-muted/20 p-2">
        <div className="flex items-center gap-2">
          <Switch aria-label="Custom retry policy" checked={!!retry} disabled={disabled} onCheckedChange={(v) => onChange({ retry: v ? { max: 3, backoff: "exponential", baseSeconds: 5 } : null })} />
          <span className="text-xs">Custom retry policy</span>
          {!retry && <span className="text-xs text-muted-foreground">Default: up to 10 tries, growing delay.</span>}
        </div>
        {retry && (
          <div className="grid grid-cols-3 gap-2">
            <Field label="Max tries" error={errors.retryMax}>
              <Input aria-label="Retry max" type="number" value={Number.isFinite(retry.max) ? retry.max : ""} disabled={disabled} onChange={(e) => onChange({ retry: { ...retry, max: Number(e.target.value) } })} />
            </Field>
            <Field label="Backoff">
              <Select value={retry.backoff} disabled={disabled} onValueChange={(v) => onChange({ retry: { ...retry, backoff: v as "exponential" | "fixed" } })}>
                <SelectTrigger className="w-full" aria-label="Retry backoff">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="exponential">Exponential</SelectItem>
                  <SelectItem value="fixed">Fixed</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field label="Base (seconds)" error={errors.retryBase}>
              <Input aria-label="Retry base seconds" type="number" value={Number.isFinite(retry.baseSeconds) ? retry.baseSeconds : ""} disabled={disabled} onChange={(e) => onChange({ retry: { ...retry, baseSeconds: Number(e.target.value) } })} />
            </Field>
          </div>
        )}
      </div>
      <div className="space-y-1.5 rounded-md border bg-muted/20 p-2">
        <p className="text-xs font-medium text-muted-foreground">If it still fails after the last try</p>
        <Field label="Notify roles">
          <RolePicker roles={roles.options} value={notify} onChange={(v) => setFailure(v ?? [], fire)} disabled={disabled} />
        </Field>
        <Field label="Then fire transition">
          <Select value={fire === "" ? NO_TRANSITION : fire} disabled={disabled} onValueChange={(v) => setFailure(notify, v === NO_TRANSITION ? "" : v)}>
            <SelectTrigger className="w-full" aria-label="Fire transition on failure">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_TRANSITION}>None</SelectItem>
              {b.graph.transitions.map((t) => (
                <SelectItem key={t.id} value={t.key}>
                  {t.name}
                </SelectItem>
              ))}
              {fire !== "" && !b.graph.transitions.some((t) => t.key === fire) && <SelectItem value={fire}>{fire} (missing)</SelectItem>}
            </SelectContent>
          </Select>
        </Field>
      </div>
      <Field label="Write the result back" help="Each field of the response is stored in a column of the row or in a run variable. The value must fit the column's type.">
        <MappingPicker heldKey={heldKey} label="Write-back" table={table} runVariables={runVariables} outputs={outputs} disabled={disabled} value={draft.writeBack ?? {}} errors={byField} onValidity={onValidity} onChange={(writeBack) => onChange({ writeBack: Object.keys(writeBack).length > 0 ? writeBack : null })} />
      </Field>
    </div>
  );
}
