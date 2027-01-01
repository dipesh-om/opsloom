"use client";

import * as React from "react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import type { EmitterDTO, EmitterInput, FunctionRef, MappingTarget, TransitionDTO } from "@wb/types";
import { RuleConditionEditor } from "@/components/rules/rule-condition";
import { Field } from "@wb/ui/blocks/field";
import { RolePicker } from "@wb/ui/blocks/role-picker";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Switch } from "@wb/ui/components/switch";
import { describeError } from "@/lib/errors";
import { useWorkspace } from "@/lib/workspace";
import { conditionPaths } from "../condition-paths";
import { EmitterList } from "../emitter-list";
import { failText, isRefusal } from "../fail-text";
import { useHeldDraft, useSyncHeld } from "../held-drafts";
import { FunctionPicker } from "../function-picker";
import { MappingPicker } from "../mapping-picker";
import { callConditionPaths, callTokens, configInputs, connectorConfig, inputsFromText, issuesByField, mergeRows, positionsAfterMove, postActionFrom, problemsByField, splitOperation, textOfInput, type EmitterRowLike } from "../pipeline-forms";
import { InputsEditor } from "./inputs-editor";
import { OperationPicker, useOperationInfo } from "./operation-picker";
import { SaveHint, useFormDefinition, useInspector, type Inspector } from "./shared";
import { useSaveChannel } from "./use-serial-save";

type Body = Partial<EmitterInput>;
type Row = EmitterRowLike<EmitterDTO>;
let nextUid = 1;
const newUid = () => nextUid++;

// Session state shared by every mount of the tab: ids of emitters created by a card's first save (by row key, so a
// remounted card PATCHes and keeps its save channel), ids removed here (a stale graph must not bring them back), and
// the card rows per transition (an in-flight create and the card order survive closing the inspector).
const createdIds = new Map<string, string>();
const removedIds = new Set<string>();
const sessionRows = new Map<string, Row[]>();
// Drafts a card cannot save (incomplete, refused or failed), by row key: a card that unmounts comes back showing them.
const heldDrafts = new Map<string, Draft>();

type Draft = {
  operation: string;
  inputs: Record<string, string>;
  /** The inputs as loaded, so a value that is not text keeps its JSON type unless edited. */
  origInputs: Record<string, unknown>;
  condition: unknown;
  customRetry: boolean;
  retryMax: string;
  backoff: "exponential" | "fixed";
  baseSeconds: string;
  notify: string[];
  fire: string;
  writeBack: Record<string, MappingTarget>;
  /** A function that reshapes a successful response before the write-back reads it. */
  transform: FunctionRef | null;
  enabled: boolean;
};

function draftOfDto(e: Body): Draft {
  return {
    operation: typeof e.config?.operation === "string" ? e.config.operation : "",
    inputs: Object.fromEntries(Object.entries(configInputs(e.config)).map(([k, v]) => [k, textOfInput(v)])),
    origInputs: configInputs(e.config),
    condition: e.condition ?? null,
    customRetry: !!e.retry,
    retryMax: String(e.retry?.max ?? 3),
    backoff: e.retry?.backoff ?? "exponential",
    baseSeconds: String(e.retry?.baseSeconds ?? 5),
    notify: e.onFailure?.notify ?? [],
    fire: e.onFailure?.fireTransition ?? "",
    writeBack: e.writeBack ?? {},
    transform: e.transform ?? null,
    enabled: e.enabled ?? true,
  };
}

/** The draft as an emitter body for this transition, or per-field messages. */
function bodyOf(d: Draft, base: Body, transitionKey: string, position: number) {
  const r = postActionFrom({
    target: "connector",
    // D: a connector post-action is `config = {operation, inputs}`; inputs are rendered over {payload, run, row, calls}.
    config: connectorConfig(base.config, d.operation, inputsFromText(d.origInputs, d.inputs)),
    condition: (d.condition ?? null) as never,
    payloadMapping: base.payloadMapping ?? {},
    retry: d.customRetry ? { max: Number(d.retryMax), backoff: d.backoff, baseSeconds: Number(d.baseSeconds) } : null,
    onFailure: { notify: d.notify, fireTransition: d.fire },
    writeBack: d.writeBack,
    transform: d.transform,
    enabled: d.enabled,
  });
  if (!r.ok) return r;
  return { ok: true as const, value: { ...r.value, transitionKey, position } satisfies Body };
}

const NO_TRANSITION = "__none";

/** Lets the After step add a connector post-action from its one Add menu. */
export type AfterHandle = { add: () => void };

/**
 * After the commit: the connector calls (and other post-actions) of this transition, in order, with retry, failure
 * policy and write-back. `embedded`: shown inside the merged After list, which owns the Add menu, the intro and the
 * empty text, and where the other post-actions follow these calls.
 */
export function AfterTab({ transition, embedded = false, onCount, handle }: { transition: TransitionDTO; embedded?: boolean; onCount?: (n: number) => void; handle?: React.Ref<AfterHandle> }) {
  const i = useInspector(transition);
  const emitters = i.b.graph.emitters;
  const mine = React.useCallback((all: EmitterDTO[]) => all.filter((e) => e.emitOn === "transition" && e.transitionKey === transition.key && e.target === "connector"), [transition.key]);
  const [rows, setRows] = React.useState<Row[]>(() => mergeRows(sessionRows.get(transition.id) ?? [], mine(emitters), createdIds, removedIds, newUid));
  // The graph refetches after every save: merge it in, never rebuild (an in-flight create must not vanish or repeat).
  const [seenEmitters, setSeenEmitters] = React.useState(emitters);
  if (seenEmitters !== emitters) {
    setSeenEmitters(emitters);
    setRows((prev) => mergeRows(prev, mine(emitters), createdIds, removedIds, newUid));
  }
  React.useEffect(() => {
    sessionRows.set(transition.id, rows);
  }, [rows, transition.id]);

  React.useEffect(() => {
    onCount?.(rows.length);
  }, [onCount, rows.length]);
  // Appends to the list as it is now (not as of the last render): two quick adds keep both.
  const rowsRef = React.useRef(rows);
  React.useEffect(() => {
    rowsRef.current = rows;
  });
  React.useImperativeHandle(handle, () => ({
    add: () => {
      const uid = newUid();
      const next = [...rowsRef.current, { uid, rowKey: `new:${uid}`, id: null, dto: null }];
      rowsRef.current = next;
      setRows(next);
    },
  }));

  const [failure, setFailure] = React.useState<{ uid: number; error: unknown } | null>(null);
  // A failure is cleared only by the card that raised it.
  const report = React.useCallback((uid: number, error: unknown) => setFailure((f) => (error === null ? (f?.uid === uid ? null : f) : { uid, error })), []);
  const [blocked, setBlocked] = React.useState<Record<number, boolean>>({});
  const blockedCount = rows.filter((r) => blocked[r.uid]).length;
  React.useEffect(() => {
    if (blockedCount === 0) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [blockedCount]);

  // Moving renumbers every card (positions may all be 0 on old data): each card saves its new position, and the old
  // order comes back if one of those saves fails.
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
    <div className="space-y-4" data-testid="after-tab">
      {!embedded && <p className="text-xs text-muted-foreground">These run after the transition commits, in this order, and are retried if they fail. Nothing here delays the transition.</p>}
      <fieldset disabled={!i.editable} className="space-y-3">
        {rows.length === 0 && !embedded && <p className="text-xs text-muted-foreground">No post-actions. Add one to call a connector after the transition commits.</p>}
        {rows.map((r, n) => (
          <PostActionCard
            key={r.uid}
            i={i}
            row={r}
            position={n}
            first={n === 0}
            last={n === rows.length - 1}
            orderVersion={orderVersion}
            onMove={(by) => move(n, by)}
            onMoveFailed={revertMove}
            onRemoved={() => {
              setRows((rs) => rs.filter((x) => x.uid !== r.uid));
              setBlocked((b) => ({ ...b, [r.uid]: false }));
            }}
            onBlocked={(v) => setBlocked((b) => (b[r.uid] === v ? b : { ...b, [r.uid]: v }))}
            onCreated={(id) => setRows((rs) => rs.map((x) => (x.uid === r.uid ? { ...x, id } : x)))}
            onFailure={(e) => report(r.uid, e)}
          />
        ))}
        {!embedded && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              setRows((rs) => {
                const uid = newUid();
                return [...rs, { uid, rowKey: `new:${uid}`, id: null, dto: null }];
              })
            }
          >
            <PlusIcon />
            Add post-action
          </Button>
        )}
      </fieldset>
      {!embedded && (
      <div className="space-y-2 border-t pt-3" data-testid="after-other-emitters">
        <p className="text-xs font-medium">Other post-actions</p>
        <EmitterList role="other-list" scope={`transition:${transition.id}`} on={["transition"]} transitionKey={transition.key} exclude={["connector"]} intro="Publish an event, call another workflow's initiator, POST a webhook, notify people, or create or update a row after this transition commits." />
      </div>
      )}
      {failure !== null && (
        <p role="alert" data-testid="after-error" className="text-xs text-destructive">
          {failText(failure.error)}
        </p>
      )}
      {blockedCount > 0 && (
        <p role="status" data-testid="after-unsaved" className="rounded-md border border-warning/40 bg-warning-subtle px-2 py-1.5 text-xs text-warning-foreground">
          Not saved: finish or fix the highlighted post-actions (an operation is needed, and every write-back row needs an output and a target). They are kept while you stay on this page, but reloading or leaving it loses them.
        </p>
      )}
    </div>
  );
}

function PostActionCard({
  i,
  row,
  position,
  first,
  last,
  orderVersion,
  onMove,
  onMoveFailed,
  onRemoved,
  onBlocked,
  onCreated,
  onFailure,
}: {
  i: Inspector;
  row: Row;
  position: number;
  first: boolean;
  last: boolean;
  orderVersion: number;
  onMove: (by: -1 | 1) => void;
  onMoveFailed: () => void;
  onRemoved: () => void;
  onBlocked: (blocked: boolean) => void;
  onCreated: (id: string) => void;
  onFailure: (e: unknown) => void;
}) {
  const { transition } = i;
  const d0 = !i.editable;
  const connector = !row.dto || row.dto.target === "connector";
  const { definition } = useFormDefinition(transition.formId);
  const [refusal, setRefusal] = React.useState<ReturnType<typeof describeError> | null>(null);
  const [mapIncomplete, setMapIncomplete] = React.useState(false);
  const idRef = React.useRef(row.id);
  React.useEffect(() => {
    idRef.current = row.id;
  });
  const versionId = i.b.graph.version.id;
  const moveSave = React.useRef(false);

  const { channel, snapshot } = useSaveChannel<Body>(`emitter:${row.rowKey}`, {
    save: async (body) => {
      const id = idRef.current ?? createdIds.get(row.rowKey);
      if (id) await i.platform.patch<EmitterDTO>(`/v1/emitters/${id}`, body);
      else {
        const created = await i.platform.post<EmitterDTO>(`/v1/workflow-versions/${versionId}/emitters`, body);
        createdIds.set(row.rowKey, created.id);
        onCreated(created.id);
      }
      setRefusal(null);
      onFailure(null);
      moveSave.current = false;
      await i.saved();
    },
    onError: (e) => {
      i.onFailure(e);
      setRefusal(describeError(e));
      if (moveSave.current) {
        moveSave.current = false;
        onMoveFailed();
      }
    },
  });
  const base: Body = row.dto ?? {};
  const [draft, setDraft] = useHeldDraft<Draft>(heldDrafts, row.rowKey, () => draftOfDto(channel.pendingValue() ?? base));

  const built = connector ? bodyOf(draft, base, transition.key, position) : null;
  const errors = built && !built.ok ? built.errors : {};
  const isBlocked = connector && (!built!.ok || mapIncomplete);
  const failedSave = snapshot.status === "error" && !isRefusal(snapshot.error);
  useSyncHeld(heldDrafts, row.rowKey, Boolean(isBlocked) || failedSave, draft);
  React.useEffect(() => {
    onBlocked(isBlocked);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isBlocked]);
  const edit = (p: Partial<Draft>) => {
    const next = { ...draft, ...p };
    setDraft(next);
    const b = bodyOf(next, base, transition.key, position);
    if (b.ok) channel.push(b.value);
  };

  // A move renumbers every card: save this card's position (a non-connector card sends just that).
  const seenOrder = React.useRef(orderVersion);
  React.useEffect(() => {
    if (seenOrder.current === orderVersion) return;
    seenOrder.current = orderVersion;
    if (!i.editable) return;
    if (!connector) {
      if (row.id) {
        moveSave.current = true;
        channel.push({ position });
      }
      return;
    }
    const b = bodyOf(draft, base, transition.key, position);
    if (b.ok && (row.id || createdIds.has(row.rowKey))) {
      moveSave.current = true;
      channel.push(b.value);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderVersion]);

  async function remove() {
    // The pending edit is not dropped until the delete succeeds (a failed delete keeps it).
    channel.flush();
    await channel.idle();
    const id = idRef.current ?? createdIds.get(row.rowKey);
    try {
      if (id) {
        await i.platform.del(`/v1/emitters/${id}`);
        removedIds.add(id);
        await i.saved();
      }
      channel.discard();
      heldDrafts.delete(row.rowKey);
      onRemoved();
    } catch (e) {
      i.onFailure(e);
      onFailure(e);
    }
  }

  const { wsId } = useWorkspace();
  const info = useOperationInfo(draft.operation);
  const paths = conditionPaths({ columns: i.table?.columns ?? [], runVariables: i.b.graph.version.runVariablesSchema, form: definition, attributes: i.attributes });
  const calls = transition.preCalls.map((p) => ({ key: p.key, outputs: Object.keys(p.map) }));
  const tokens = callTokens({ columns: i.table?.columns ?? [], runVariables: i.b.graph.version.runVariablesSchema, inputKeys: [], calls, stage: "post_action" });
  const others = i.b.graph.transitions.filter((t) => t.id !== transition.id);
  const wbFields = Object.keys(draft.writeBack);
  const typed = issuesByField(refusal?.issues ?? [], wbFields);
  const defs = problemsByField(refusal?.problems ?? [], wbFields);
  // Both kinds of server message, shown on the write-back row they name (G3, open: the source key of a write-back row is
  // read as the operation's output name here; D writes it from the connector result `{status, body}`).
  const byField = Object.fromEntries(wbFields.map((k) => [k, [...(typed[k] ?? []), ...(defs[k] ?? [])]]));
  const outputs = Object.keys(info.current?.outputMapping ?? {});

  const header = (
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs font-medium">
        {position + 1}. {connector ? (draft.operation ? splitOperation(draft.operation).operation || "New post-action" : "New post-action") : `${row.dto!.target} post-action`}
      </span>
      <div className="flex items-center gap-0.5">
        <Button type="button" size="icon-xs" variant="ghost" aria-label="Move post-action up" disabled={first || d0} onClick={() => onMove(-1)}>
          <ArrowUpIcon />
        </Button>
        <Button type="button" size="icon-xs" variant="ghost" aria-label="Move post-action down" disabled={last || d0} onClick={() => onMove(1)}>
          <ArrowDownIcon />
        </Button>
        <Button type="button" size="xs" variant="ghost" className="text-destructive hover:text-destructive" disabled={d0} onClick={() => void remove()}>
          <Trash2Icon />
          Remove
        </Button>
      </div>
    </div>
  );

  if (!connector) {
    return (
      <div data-testid="post-action-card" className="space-y-2 rounded-md border p-3">
        {header}
        <p className="text-xs text-muted-foreground">This {row.dto!.target} post-action cannot be edited here yet. You can reorder or remove it.</p>
        <SaveHint snapshot={snapshot} />
      </div>
    );
  }

  return (
    <div data-testid="post-action-card" className="space-y-2 rounded-md border p-3">
      {header}
      <OperationPicker label="Post-action" value={draft.operation} error={errors.operation} disabled={d0} onChange={(operation) => edit({ operation })} />
      <InputsEditor operation={draft.operation} inputs={draft.inputs} tokens={tokens} disabled={d0} onChange={(inputs) => edit({ inputs })} />
      <Field label="Only when" help="Skipped when this is not true. Leave empty to always run.">
        <RuleConditionEditor value={(draft.condition as never) ?? null} onChange={(v) => edit({ condition: v ?? null })} fields={[...paths.fields, ...callConditionPaths(calls.flatMap((c) => c.outputs.map((o) => ({ key: c.key, outputs: [o] }))))]} refs={paths.refs} disabled={d0} emptyText="Always run." />
      </Field>

      <div className="space-y-1.5 rounded-md border bg-muted/20 p-2">
        <div className="flex items-center gap-2">
          <Switch id={`retry-${row.rowKey}`} checked={draft.customRetry} disabled={d0} onCheckedChange={(v) => edit({ customRetry: v })} aria-label="Custom retry policy" />
          <Label htmlFor={`retry-${row.rowKey}`} className="text-xs">
            Custom retry policy
          </Label>
          {!draft.customRetry && <span className="text-xs text-muted-foreground">Default: up to 10 tries, growing delay.</span>}
        </div>
        {draft.customRetry && (
          <div className="grid grid-cols-3 gap-2">
            <Field label="Max tries" error={errors.retryMax}>
              <Input aria-label="Retry max" type="number" inputMode="numeric" value={draft.retryMax} disabled={d0} onChange={(ev) => edit({ retryMax: ev.target.value })} />
            </Field>
            <Field label="Backoff">
              <Select value={draft.backoff} disabled={d0} onValueChange={(v) => edit({ backoff: v as Draft["backoff"] })}>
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
              <Input aria-label="Retry base seconds" type="number" inputMode="numeric" value={draft.baseSeconds} disabled={d0} onChange={(ev) => edit({ baseSeconds: ev.target.value })} />
            </Field>
          </div>
        )}
      </div>

      <div className="space-y-1.5 rounded-md border bg-muted/20 p-2">
        <p className="text-xs font-medium text-muted-foreground">If it still fails after the last try</p>
        <Field label="Notify roles">
          <div data-testid="failure-notify-picker">
            <RolePicker roles={i.roleOptions} value={draft.notify} onChange={(v) => edit({ notify: v ?? [] })} disabled={d0} />
          </div>
        </Field>
        <Field label="Then fire transition">
          <Select value={draft.fire === "" ? NO_TRANSITION : draft.fire} disabled={d0} onValueChange={(v) => edit({ fire: v === NO_TRANSITION ? "" : v })}>
            <SelectTrigger className="w-full" aria-label="Fire transition on failure">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_TRANSITION}>None</SelectItem>
              {others.map((t) => (
                <SelectItem key={t.id} value={t.key}>
                  {t.name}
                </SelectItem>
              ))}
              {draft.fire !== "" && !others.some((t) => t.key === draft.fire) && <SelectItem value={draft.fire}>{draft.fire} (missing)</SelectItem>}
            </SelectContent>
          </Select>
        </Field>
      </div>

      <Field label="Reshape the response" help="Optional. A function that runs on a successful response; the write-back below then reads what it returns instead of the raw response.">
        <div className="flex items-center gap-2" data-testid="after-transform">
          <div className="min-w-0 flex-1">
            <FunctionPicker ws={wsId} label="Response transform function" disabled={d0} value={draft.transform} onChange={(f) => edit({ transform: f })} />
          </div>
          {draft.transform && (
            <Button type="button" variant="outline" size="sm" disabled={d0} onClick={() => edit({ transform: null })}>
              Clear
            </Button>
          )}
        </div>
      </Field>

      <Field label="Write the result back" help="Each field of the response is stored in a column of the row or in a run variable. The value must fit the column's type.">
        <MappingPicker heldKey={`after:${row.rowKey}:writeback`} label="Write-back" table={i.table} runVariables={i.b.graph.version.runVariablesSchema} outputs={outputs} disabled={d0} value={draft.writeBack} errors={byField} onValidity={(valid) => setMapIncomplete(!valid)} onChange={(writeBack) => edit({ writeBack })} />
      </Field>
      {(refusal?.issues ?? []).filter((x) => !x.path.split(".").some((seg) => wbFields.includes(seg))).map((x) => (
        <p key={`${x.path}:${x.message}`} role="alert" className="text-xs text-destructive">
          Type error{x.path ? ` · ${x.path}` : ""}: {x.expected ? `expected ${x.expected}: ` : ""}
          {x.message}
        </p>
      ))}
      {(refusal?.problems ?? []).filter((x) => !x.path.split(".").some((seg) => wbFields.includes(seg))).map((x) => (
        <p key={`${x.path}:${x.message}`} role="alert" className="text-xs text-destructive">
          {x.path ? `${x.path}: ` : ""}
          {x.message}
        </p>
      ))}
      <div className="flex items-center gap-2">
        <Switch id={`enabled-${row.rowKey}`} checked={draft.enabled} disabled={d0} onCheckedChange={(v) => edit({ enabled: v })} aria-label="Post-action enabled" />
        <Label htmlFor={`enabled-${row.rowKey}`} className="text-xs">
          Enabled
        </Label>
      </div>
      <SaveHint snapshot={snapshot} />
    </div>
  );
}
