"use client";

import * as React from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { ArrowDownIcon, ArrowUpIcon, GripVerticalIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { FOR_EACH_MAX, type CommitEffect, type ModuleDTO, type TableDTO, type TransitionDTO, type TypeIssue, type TypeSchema, type WorkflowDTO, type WorkflowGraphDTO } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { SCREEN_READER_INSTRUCTIONS, dragAnnouncements, listItems } from "@/lib/dnd-announcements";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { transformKey } from "@/components/inflow/mapping";
import { useTransformOutputs } from "@/components/tables/inflow/use-inflow-data";
import { InsertRule } from "../../rules/formula-field";
import { RuleConditionEditor } from "../../rules/rule-condition";
import { conditionPaths } from "../condition-paths";
import {
  MAX_EFFECTS,
  MAX_EFFECTS_MESSAGE,
  effectProblems,
  effectsFrom,
  pathNamesEffect,
  effectTokens,
  forEachLine,
  forEachListChoices,
  itemTokens,
  type ForEachListChoice,
  rowsFromValues,
  fireInputFromRows,
  inputChoices,
  transitionChoices,
  valuesFromRows,
  withKind,
  type BoundWorkflowTransitions,
  type EffectDraft,
  type EffectKind,
  type ValueRow,
} from "../effects-form";
import { inputConditionPaths } from "../form-fields";
import { RowTargetPicker } from "../row-target-picker";
import { SaveHint, useFormDefinition, useInspector } from "./shared";
import { TokenPicker } from "./token-picker";
import { useSaveChannel } from "./use-serial-save";

const KIND_LABELS: Record<EffectKind, string> = { create_row: "Create a row", update_row: "Update a row", fire_transition: "Fire transition", ledger_post: "Ledger post", for_each: "For each" };

type Row = { uid: number; key: string; kind: EffectKind; table: string; target: EffectDraft["target"]; valueRows: (ValueRow & { rid: number })[]; origValues: Record<string, unknown>; transitionKey: string | undefined; ledger: EffectDraft["ledger"]; condition: EffectDraft["condition"]; input: EffectDraft["input"]; over: string | undefined; as: string | undefined; max: number | undefined; onItemFailure: "abort" | "skip" | undefined; inner: Row | undefined };
let nextUid = 1;

const rowOf = (e: CommitEffect): Row => ({
  uid: nextUid++,
  key: e.key,
  kind: e.kind,
  table: e.table,
  target: e.target,
  // A fired step's input is edited like values: `input ← value` rows.
  valueRows: rowsFromValues(e.kind === "fire_transition" ? e.input : e.values).map((v) => ({ ...v, rid: nextUid++ })),
  origValues: (e.kind === "fire_transition" ? e.input : e.values) ?? {},
  transitionKey: e.transitionKey,
  ledger: e.ledger,
  condition: e.condition,
  input: e.input,
  over: e.over,
  as: e.as,
  max: e.max,
  onItemFailure: e.onItemFailure,
  inner: e.effect ? rowOf(e.effect) : undefined,
});

const blankRow = (key: string): Row => ({ uid: nextUid++, key, kind: "create_row", table: "", target: undefined, valueRows: [], origValues: {}, transitionKey: undefined, ledger: undefined, condition: undefined, input: undefined, over: undefined, as: undefined, max: undefined, onItemFailure: undefined, inner: undefined });

/** The rows that hold values and a table: the row itself, or the inner effect of a for_each. */
const partsOf = (r: Row): Row[] => (r.kind === "for_each" ? (r.inner ? [r.inner] : []) : [r]);

/** The row as the draft `effectFrom` validates: incomplete value rows are left out (they are reported separately). */
/** The input schema of the step a fire row names, by row uid (known once the target's workflow is loaded). */
type SchemaOf = (uid: number) => TypeSchema | null | undefined;

function draftOf(r: Row, typesOfTable: (table: string) => Record<string, string>, schemaOf: SchemaOf): EffectDraft {
  const fire = r.kind === "fire_transition";
  const v = fire ? fireInputFromRows(r.origValues, r.valueRows, schemaOf(r.uid)).input : valuesFromRows(r.origValues, r.valueRows, typesOfTable(r.table)).values;
  return {
    key: r.key,
    kind: r.kind,
    table: r.table,
    target: r.target,
    values: !fire && Object.keys(v).length > 0 ? v : undefined,
    transitionKey: r.transitionKey,
    ...(r.ledger ? { ledger: r.ledger } : {}),
    ...(fire && Object.keys(v).length > 0 ? { input: v } : {}),
    ...(r.kind === "for_each" ? { over: r.over, as: r.as, max: r.max, onItemFailure: r.onItemFailure, inner: r.inner ? draftOf(r.inner, typesOfTable, schemaOf) : undefined } : {}),
    condition: r.condition,
  };
}

/** Value-row messages of every part of the row (the row itself, or a for_each's inner effect), by part. */
const valueErrorsOf = (r: Row, typesOfTable: (table: string) => Record<string, string>, schemaOf: SchemaOf): Record<number, string>[] =>
  partsOf(r).map((p) => (p.kind === "fire_transition" ? fireInputFromRows(p.origValues, p.valueRows, schemaOf(p.uid)) : valuesFromRows(p.origValues, p.valueRows, typesOfTable(p.table))).errors);

function freshKey(taken: string[]): string {
  let n = taken.length + 1;
  while (taken.includes(`effect_${n}`)) n++;
  return `effect_${n}`;
}

/** Column key → type of an effect's table, so literals are typed by their column. */
const typesOf = (t: TableDTO | undefined): Record<string, string> => Object.fromEntries((t?.columns ?? []).map((c) => [c.key, c.type]));

/*
 * INTERFACE NOTES (open, for the owners; semantics unchanged here):
 * - Problem paths for effects are assumed `transitions.<key>.commitEffects.<effectKey|position>...` (D Task 12b).
 * - Template roots for `values`/`lookup.value` follow 02 rev 5 (row/input/run/calls/transforms, effects.<key> from 5a).
 * - `values` is `Record<string, unknown>`: literals are typed by their column (see `parseLiteral`), templates stay strings.
 * - D resolves a fire target in the target workflow's PUBLISHED version; the picker reads it and only hints at the draft.
 * - Start checks: a bound workflow's `on_create` start needs a published version (`cannot_start` otherwise), and the
 *   binding endpoints take `manage_tables`, while a standalone version's take `design_workflows` (asymmetric).
 */

/** Lets the "What changes" step add an in-commit effect from its one Add menu. */
export type EffectsHandle = { add: () => void };

/**
 * In-commit effects: rows created or updated, or another workflow's system-only transition fired, in this transition's
 * commit. `embedded`: shown inside the merged "What changes" list, which owns the Add menu, the empty text and the
 * same-transaction note, and labels each card's kind.
 */
export function EffectsTab({ transition, embedded = false, onCount, handle }: { transition: TransitionDTO; embedded?: boolean; onCount?: (n: number) => void; handle?: React.Ref<EffectsHandle> }) {
  const i = useInspector(transition);
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const { definition } = useFormDefinition(transition.formId);
  // What the newest refused save said (type issues, definition problems); cleared by the next successful save.
  const [refusal, setRefusal] = React.useState<ReturnType<typeof describeError> | null>(null);
  // The last push and the rows before it, so a refused reorder can go back.
  const pushed = React.useRef<{ json: string; reorderFrom: Row[] | null } | null>(null);
  const failed = React.useRef<string | null>(null);
  const { channel, snapshot } = useSaveChannel<CommitEffect[]>(`effects:${transition.id}`, {
    save: async (commitEffects) => {
      try {
        await i.platform.patch(`/v1/transitions/${transition.id}`, { commitEffects });
      } catch (e) {
        failed.current = JSON.stringify(commitEffects);
        throw e;
      }
      setRefusal(null);
      await i.saved();
    },
    onError: (e) => {
      i.onFailure(e);
      setRefusal(describeError(e));
      // A refused reorder puts the order back (an edit stays, so it can be fixed).
      const p = pushed.current;
      if (p?.reorderFrom && failed.current === p.json) setRows(p.reorderFrom);
    },
  });
  // A remount starts from the list last pushed, not from a graph that has not refetched yet.
  const [rows, setRows] = React.useState<Row[]>(() => (channel.pendingValue() ?? transition.commitEffects).map(rowOf));
  React.useEffect(() => {
    onCount?.(rows.length);
  }, [onCount, rows.length]);

  // Tables: the workspace's list for the picker, the full table of every effect for columns and links.
  const modules = useQuery({ queryKey: qk.modules(wsId), queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`), retry: false });
  const tableOptions = (modules.data ?? []).flatMap((m) => m.tables.map((t) => ({ id: t.id, name: t.name, module: m.name })));
  const ids = [...new Set(rows.flatMap((r) => partsOf(r).map((p) => p.table)).filter((t) => t !== ""))];
  const fetched = useQueries({ queries: ids.map((id) => ({ queryKey: qk.table(id), queryFn: () => platform.get<TableDTO>(`/v1/tables/${id}`) })) });
  const loaded = new Map<string, TableDTO>();
  fetched.forEach((q, n) => q.data && loaded.set(ids[n], q.data));
  const thisTable = i.table;
  const tables: TableDTO[] = [...(thisTable ? [thisTable] : []), ...[...loaded.values()].filter((t) => t.id !== thisTable?.id)];

  const typesFor = (table: string) => typesOf(loaded.get(table));
  // The input schema of each fire row's step, reported by the row once its target is loaded (it only checks the input; it is not saved).
  const [schemas, setSchemas] = React.useState<Record<number, TypeSchema | null>>({});
  const schemaOf: SchemaOf = (uid) => schemas[uid];
  const onSchema = React.useCallback((uid: number, schema: TypeSchema | null) => setSchemas((cur) => (cur[uid] === schema ? cur : { ...cur, [uid]: schema })), []);
  const drafts = rows.map((r) => draftOf(r, typesFor, schemaOf));
  const list = effectsFrom(drafts, { tables, thisTable: thisTable?.id });
  const valueErrors = rows.map((r) => valueErrorsOf(r, typesFor, schemaOf));
  const hasValueErrors = valueErrors.some((parts) => parts.some((e) => Object.keys(e).length > 0));
  // The lists a for_each may loop over: list-of-object fields in the output types of this transition's function transforms.
  const fnRefs = transition.transforms.flatMap((t) => ("function" in t ? [t.function] : []));
  const outputs = useTransformOutputs(fnRefs);
  const transformOutputs = transition.transforms.flatMap((t) => ("function" in t ? [{ key: t.key, outputSchema: outputs.get(transformKey(t.function)) ?? null }] : []));
  const listChoices = forEachListChoices(transformOutputs);
  const errorsAt = (n: number): Record<string, string> => (list.ok ? {} : (list.errors[n] ?? {}));
  const blocked = !list.ok || hasValueErrors;
  // A refused save also leaves the shown list unsaved (the server still has the previous one).
  const unsaved = blocked || snapshot.status === "error";

  // Only a fully valid list is saved; while any effect has errors the last saved list stays as it is.
  const edit = (next: Row[], reorderFrom: Row[] | null = null) => {
    setRows(next);
    const nextDrafts = next.map((r) => draftOf(r, typesFor, schemaOf));
    const built = effectsFrom(nextDrafts, { tables, thisTable: thisTable?.id });
    const incomplete = next.some((r) => valueErrorsOf(r, typesFor, schemaOf).some((e) => Object.keys(e).length > 0));
    if (built.ok && !incomplete) {
      pushed.current = { json: JSON.stringify(built.value), reorderFrom };
      channel.push(built.value);
    }
  };
  const patch = (uid: number, p: Partial<Row>) => edit(rows.map((r) => (r.uid === uid ? { ...r, ...p } : r)));

  // Appends to the list as it is now (not as of the last render): two quick adds keep both.
  const rowsRef = React.useRef(rows);
  React.useEffect(() => {
    rowsRef.current = rows;
  });
  React.useImperativeHandle(handle, () => ({
    add: () => {
      const cur = rowsRef.current;
      if (cur.length >= MAX_EFFECTS) return;
      const next = [...cur, blankRow(freshKey(cur.map((r) => r.key)))];
      rowsRef.current = next;
      edit(next);
    },
  }));

  React.useEffect(() => {
    if (!unsaved) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const move = (from: number, to: number) => {
    if (from < 0 || to < 0 || from >= rows.length || to >= rows.length || from === to) return;
    edit(arrayMove(rows, from, to), rows);
  };
  function onDragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return;
    move(
      rows.findIndex((r) => r.uid === active.id),
      rows.findIndex((r) => r.uid === over.id),
    );
  }

  const paths = conditionPaths({ columns: thisTable?.columns ?? [], runVariables: i.b.graph.version.runVariablesSchema, form: definition, attributes: i.attributes });
  const inputKeys = inputConditionPaths(definition).map((p) => p.path.slice("input.".length));
  const d = !i.editable;
  const listProblems = effectProblems(i.b.problems, transition.key, null, -1);
  const issues = refusal?.issues ?? [];
  const refusalProblems = refusal?.problems ?? [];
  const keys = rows.map((r) => r.key);
  const names = pathNamesEffect;
  const unmatchedIssues = issues.filter((x) => !keys.some((k, n) => names(x.path, k, n)));
  const unmatchedProblems = refusalProblems.filter((x) => !keys.some((k, n) => names(x.path, k, n)));

  return (
    <div className="space-y-4" data-testid="effects-tab">
      {!embedded && <p className="text-xs text-muted-foreground">Runs in the same transaction; any failure cancels the whole transition. Use After for external calls.</p>}
      <fieldset disabled={d} className="space-y-3">
        {rows.length === 0 && !embedded && <p className="text-xs text-muted-foreground">No in-commit effects. Add one to create or update rows, or fire a system-only transition, when this transition commits.</p>}
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd} accessibility={{ announcements: dragAnnouncements(listItems(rows.map((r, n) => ({ id: r.uid, label: r.key || `Effect ${n + 1}` })))), screenReaderInstructions: SCREEN_READER_INSTRUCTIONS }}>
          <SortableContext items={rows.map((r) => r.uid)} strategy={verticalListSortingStrategy} disabled={d}>
            {rows.map((r, n) => (
              <EffectCard
                key={r.uid}
                row={r}
                index={n}
                count={rows.length}
                disabled={d}
                showKind={embedded}
                errors={errorsAt(n)}
                valueErrors={valueErrors[n]}
                tables={tableOptions}
                loaded={loaded}
                listChoices={listChoices}
                transformOutputs={transformOutputs}
                thisTable={thisTable}
                prior={rows.slice(0, n).map((x) => ({ key: x.key, kind: x.kind, table: x.table }))}
                tokens={effectTokens({
                  columns: thisTable?.columns ?? [],
                  inputKeys,
                  runVariables: i.b.graph.version.runVariablesSchema,
                  calls: transition.preCalls.map((c) => ({ key: c.key, outputs: Object.keys(c.map) })),
                  transforms: transition.transforms.map((t) => ({ key: t.key, outputs: Object.keys(t.map) })),
                  earlierCreates: rows.slice(0, n).filter((x) => x.kind === "create_row" && x.key !== "").map((x) => x.key),
                })}
                conditionPaths={paths}
                problems={[
                  ...effectProblems(i.b.problems, transition.key, r.key, n).map((p) => ({ code: p.code, message: p.message })),
                  ...refusalProblems.filter((x) => names(x.path, r.key, n)).map((p) => ({ code: p.code ?? "invalid_definition", message: p.message })),
                  ...issues.filter((x) => names(x.path, r.key, n)).map((x) => ({ code: "type_mismatch", message: issueText(x) })),
                ]}
                onSchema={onSchema}
                onPatch={(p) => patch(r.uid, p)}
                onMove={(by) => move(n, n + by)}
                onRemove={() => edit(rows.filter((x) => x.uid !== r.uid))}
              />
            ))}
          </SortableContext>
        </DndContext>
        {!embedded && <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={rows.length >= MAX_EFFECTS}
          onClick={() => edit([...rows, blankRow(freshKey(keys))])}
        >
          <PlusIcon />
          Add effect
        </Button>}
        {rows.length >= MAX_EFFECTS && <p className="text-xs text-muted-foreground">{MAX_EFFECTS_MESSAGE}</p>}
      </fieldset>
      {!list.ok && list.list && (
        <p role="alert" className="text-xs text-destructive">
          {list.list}
        </p>
      )}
      {listProblems.map((p) => (
        <p key={`${p.code}:${p.message}`} role="alert" data-testid="effect-problem" data-code={p.code} className="text-xs text-destructive">
          {p.message}
        </p>
      ))}
      {unmatchedIssues.map((x) => (
        <p key={`${x.path}:${x.message}`} role="alert" className="text-xs text-destructive">
          {issueText(x)}
        </p>
      ))}
      {unmatchedProblems.map((x) => (
        <p key={`${x.path}:${x.message}`} role="alert" className="text-xs text-destructive">
          {x.path ? `${x.path}: ` : ""}
          {x.message}
        </p>
      ))}
      <SaveHint snapshot={snapshot} />
      {/* The live region stays mounted: one added together with its text is not announced. */}
      <div role="status" className="empty:hidden">
        {unsaved && (
          <p data-testid="effects-unsaved" className="rounded-md border border-warning/40 bg-warning-subtle px-2 py-1.5 text-xs text-warning-foreground">
            {blocked
              ? "Not saved: fix the highlighted fields (a key, a table, the row to act on and at least one complete value are needed). These edits are lost if you select another transition or leave the page."
              : "Not saved: the server refused the last change (see the message above). The list shown here is not what the server has, and is lost if you select another transition or leave the page."}
          </p>
        )}
      </div>
    </div>
  );
}

const issueText = (x: TypeIssue) => `Type error${x.path ? ` · ${x.path}` : ""}: ${x.expected ? `expected ${x.expected}: ` : ""}${x.message}`;

/** The target table's bound workflows, each with the transitions of its published version (what `fire_transition` may name). */
function useFireTargets(table: TableDTO | undefined): { bound: BoundWorkflowTransitions[]; unpublished: string[]; loading: boolean } {
  const platform = usePlatform();
  const bindings = table?.workflows ?? [];
  const workflows = useQueries({ queries: bindings.map((b) => ({ queryKey: qk.workflow(b.workflowId), queryFn: () => platform.get<WorkflowDTO>(`/v1/workflows/${b.workflowId}`) })) });
  const graphs = useQueries({
    queries: workflows.map((w) => ({
      queryKey: qk.graph(w.data?.publishedVersionId ?? ""),
      enabled: !!w.data?.publishedVersionId,
      queryFn: () => platform.get<WorkflowGraphDTO>(`/v1/workflow-versions/${w.data!.publishedVersionId}`),
    })),
  });
  // The draft, to tell "mark it system-only first" from "publish it first".
  const draftIds = workflows.map((w) => w.data?.versions.find((v) => v.status === "draft")?.id);
  const drafts = useQueries({
    queries: draftIds.map((id) => ({ queryKey: qk.graph(id ?? ""), enabled: !!id, queryFn: () => platform.get<WorkflowGraphDTO>(`/v1/workflow-versions/${id}`) })),
  });
  const bound: BoundWorkflowTransitions[] = [];
  const unpublished: string[] = [];
  workflows.forEach((w, n) => {
    if (!w.data) return;
    const g = graphs[n].data;
    if (!w.data.publishedVersionId) unpublished.push(w.data.name);
    else if (g) bound.push({ workflowId: w.data.id, workflowName: w.data.name, transitions: g.transitions.map((t) => ({ key: t.key, name: t.name, systemOnly: t.systemOnly, inputSchema: t.inputSchema })), drafts: drafts[n].data?.transitions.map((t) => ({ key: t.key, name: t.name, systemOnly: t.systemOnly })) });
  });
  return { bound, unpublished, loading: workflows.some((w) => w.isPending) || graphs.some((g, n) => workflows[n].data?.publishedVersionId && g.isPending) };
}

/** The inner effect of a new for_each: Create row, with nothing chosen. */
const newInner = (key: string): Row => blankRow(`${key}_item`);

function EffectCard({
  row,
  index,
  count,
  disabled,
  showKind,
  errors,
  valueErrors,
  tables,
  loaded,
  listChoices,
  transformOutputs,
  thisTable,
  prior,
  tokens,
  conditionPaths: paths,
  problems,
  onSchema,
  onPatch,
  onMove,
  onRemove,
}: {
  row: Row;
  index: number;
  count: number;
  disabled: boolean;
  showKind: boolean;
  errors: Record<string, string>;
  /** One entry per part of the row: the row itself, or a for_each's inner effect. */
  valueErrors: Record<number, string>[];
  tables: { id: string; name: string; module: string }[];
  loaded: Map<string, TableDTO>;
  listChoices: ForEachListChoice[];
  transformOutputs: { key: string; outputSchema: TypeSchema | null }[];
  thisTable: TableDTO | null;
  prior: { key: string; kind: EffectKind; table: string }[];
  tokens: string[];
  conditionPaths: { fields: { path: string; label?: string }[]; refs: { path: string; label?: string }[] };
  problems: { code: string; message: string }[];
  onSchema: (uid: number, schema: TypeSchema | null) => void;
  onPatch: (p: Partial<Row>) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: row.uid, disabled });
  const typesFor = (t: string) => typesOf(loaded.get(t));
  const inner = row.inner;
  const itemSchema = listChoices.find((c) => c.value === row.over)?.itemSchema;
  const innerTokens = row.kind === "for_each" ? [...tokens, ...itemTokens(row.as ?? "item", itemSchema)] : tokens;
  const innerErrors = Object.fromEntries(Object.entries(errors).filter(([k]) => k.startsWith("inner.")).map(([k, m]) => [k.slice("inner.".length), m]));
  // The "What changes" line of a for_each; the fired transition's name comes from the same lookup the inner editor uses.
  const innerTargets = useFireTargets(row.kind === "for_each" && inner?.kind === "fire_transition" ? loaded.get(inner.table) : undefined);
  const innerChoices = transitionChoices(innerTargets.bound);
  const summary =
    row.kind === "for_each"
      ? forEachLine(
          { key: row.key, kind: "for_each", table: "", over: row.over, max: row.max, effect: inner ? { key: inner.key, kind: inner.kind, table: inner.table, transitionKey: inner.transitionKey } : undefined },
          { transforms: transformOutputs, tableName: (id) => tables.find((t) => t.id === id)?.name, transitionName: (_t, key) => innerChoices.find((c) => c.key === key)?.label.split(" · ").slice(1).join(" · ") || undefined },
        )
      : null;

  return (
    <div
      ref={setNodeRef}
      data-testid="effect-card"
      style={{ transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined, transition }}
      className={`space-y-2 rounded-md border bg-background p-3 ${isDragging ? "z-10 opacity-80 shadow-md" : ""}`}
    >
      <div className="flex items-center gap-1">
        <button type="button" aria-label={`Drag to reorder effect ${index + 1}`} className="cursor-grab touch-none rounded-sm p-1 text-muted-foreground hover:bg-muted disabled:cursor-default" disabled={disabled} {...attributes} {...listeners}>
          <GripVerticalIcon className="size-4" />
        </button>
        <span className="flex-1 text-xs font-medium text-muted-foreground">
          {showKind && <span data-testid="change-kind">In-commit effect · </span>}
          Effect {index + 1}
        </span>
        <Button type="button" size="icon-xs" variant="ghost" aria-label={`Move effect ${index + 1} up`} disabled={disabled || index === 0} onClick={() => onMove(-1)}>
          <ArrowUpIcon />
        </Button>
        <Button type="button" size="icon-xs" variant="ghost" aria-label={`Move effect ${index + 1} down`} disabled={disabled || index === count - 1} onClick={() => onMove(1)}>
          <ArrowDownIcon />
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Key" error={errors.key}>
          <Input aria-label="Effect key" className="font-mono text-xs" value={row.key} onChange={(ev) => onPatch({ key: ev.target.value })} />
        </Field>
        <Field label="Kind">
          <Select
            value={row.kind}
            disabled={disabled || row.kind === "ledger_post"}
            onValueChange={(v) => {
              const d = withKind(draftOf(row, typesFor, () => undefined), v as EffectKind);
              onPatch({
                kind: d.kind,
                table: d.table,
                target: d.target,
                transitionKey: d.transitionKey,
                // Values only exist for create and update (a fire row's rows are its input); switching to or from fire drops them, switching back starts empty.
                ...(d.kind === "fire_transition" || d.kind === "for_each" || row.kind === "fire_transition" ? { valueRows: [], origValues: {} } : {}),
                ...(d.kind === "for_each" ? { over: d.over, as: d.as, max: d.max, onItemFailure: d.onItemFailure, inner: row.inner ?? newInner(row.key) } : { over: undefined, as: undefined, max: undefined, onItemFailure: undefined, inner: undefined }),
              });
            }}
          >
            <SelectTrigger className="w-full" aria-label="Effect kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(KIND_LABELS) as EffectKind[]).filter((k) => k !== "ledger_post" || row.kind === "ledger_post").map((k) => (
                <SelectItem key={k} value={k}>
                  {KIND_LABELS[k]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>
      {row.kind === "ledger_post" ? (
        <p className="text-xs text-muted-foreground" data-testid="ledger-post-note">
          A ledger post is edited through the API. Its lines are kept as they are when you save. It must come after every other effect.
        </p>
      ) : null}
      {row.kind === "for_each" ? (
        <div className="space-y-2 rounded-md border border-dashed p-2" data-testid="for-each-fields">
          <Field label="List" error={errors.over} help="A list of items returned by one of this transition's functions.">
            <Select value={row.over ?? ""} disabled={disabled} onValueChange={(v) => onPatch({ over: v })}>
              <SelectTrigger className="w-full" aria-label="For each list">
                <SelectValue placeholder={listChoices.length === 0 ? "No function of this transition returns a list" : "Pick a list"} />
              </SelectTrigger>
              <SelectContent>
                {listChoices.map((c) => (
                  <SelectItem key={c.value} value={c.value}>
                    {c.label}
                  </SelectItem>
                ))}
                {row.over && !listChoices.some((c) => c.value === row.over) && <SelectItem value={row.over}>{row.over}</SelectItem>}
              </SelectContent>
            </Select>
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Item name" error={errors.as} help="How the steps below refer to one item, such as {{item.field}}.">
              <Input aria-label="For each item name" className="font-mono text-xs" disabled={disabled} value={row.as ?? "item"} onChange={(ev) => onPatch({ as: ev.target.value })} />
            </Field>
            <Field label="At most" error={errors.max} help={`Up to ${FOR_EACH_MAX} items.`}>
              <Input
                aria-label="For each at most"
                type="number"
                min={1}
                max={FOR_EACH_MAX}
                disabled={disabled}
                value={row.max === undefined ? FOR_EACH_MAX : Number.isNaN(row.max) ? "" : row.max}
                onChange={(ev) => onPatch({ max: ev.target.value === "" ? Number.NaN : Number(ev.target.value) })}
              />
            </Field>
          </div>
          <Field label="If an item fails">
            <Select value={row.onItemFailure ?? "abort"} disabled={disabled} onValueChange={(v) => onPatch({ onItemFailure: v as "abort" | "skip" })}>
              <SelectTrigger className="w-full" aria-label="If an item fails">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="abort">Undo the whole step</SelectItem>
                <SelectItem value="skip">Skip it and list it</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {inner && (
            <div className="space-y-2 border-t pt-2" data-testid="for-each-inner">
              <Field label="For each item" error={errors.inner}>
                <Select
                  value={inner.kind}
                  disabled={disabled}
                  onValueChange={(v) => onPatch({ inner: { ...inner, kind: v as EffectKind, target: undefined, transitionKey: undefined, valueRows: [], origValues: {}, input: undefined } })}
                >
                  <SelectTrigger className="w-full" aria-label="For each action">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="create_row">Create row</SelectItem>
                    <SelectItem value="fire_transition">Run a step</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <EffectBody
                row={inner}
                disabled={disabled}
                errors={innerErrors}
                valueErrors={valueErrors[0] ?? {}}
                tables={tables}
                table={loaded.get(inner.table)}
                thisTable={thisTable}
                prior={prior}
                tokens={innerTokens}
                onSchema={onSchema}
                onPatch={(p) => onPatch({ inner: { ...inner, ...p } })}
              />
            </div>
          )}
          {summary && (
            <p data-testid="for-each-summary" className="text-xs text-muted-foreground">
              {summary}
            </p>
          )}
        </div>
      ) : (
        <EffectBody row={row} disabled={disabled} errors={errors} valueErrors={valueErrors[0] ?? {}} tables={tables} table={loaded.get(row.table)} thisTable={thisTable} prior={prior} tokens={tokens} onSchema={onSchema} onPatch={onPatch} />
      )}
      <Field label="Run only when (optional)" help="The effect is skipped when this is false. It may call a rule.">
        <RuleConditionEditor
          value={(row.condition as never) ?? null}
          onChange={(v) => onPatch({ condition: (v ?? undefined) as Row["condition"] })}
          fields={paths.fields}
          refs={paths.refs}
          disabled={disabled}
          emptyText="Always runs."
        />
      </Field>
      {problems.map((p) => (
        <p key={`${p.code}:${p.message}`} role="alert" data-testid="effect-problem" data-code={p.code} className="text-xs text-destructive">
          {p.message}
        </p>
      ))}
      <div className="flex justify-end">
        <Button type="button" size="xs" variant="ghost" className="text-destructive hover:text-destructive" onClick={onRemove}>
          <Trash2Icon />
          Remove effect
        </Button>
      </div>
    </div>
  );
}

/** The table, the row to act on, and the transition or values of one single effect (also the inner effect of a for_each). */
function EffectBody({
  row,
  disabled,
  errors,
  valueErrors,
  tables,
  table,
  thisTable,
  prior,
  tokens,
  onSchema,
  onPatch,
}: {
  row: Row;
  disabled: boolean;
  errors: Record<string, string>;
  valueErrors: Record<number, string>;
  tables: { id: string; name: string; module: string }[];
  table: TableDTO | undefined;
  thisTable: TableDTO | null;
  prior: { key: string; kind: EffectKind; table: string }[];
  tokens: string[];
  onSchema: (uid: number, schema: TypeSchema | null) => void;
  onPatch: (p: Partial<Row>) => void;
}) {
  const targets = useFireTargets(row.kind === "fire_transition" ? table : undefined);
  const choices = transitionChoices(targets.bound);
  // The step this row fires: its input schema names the inputs and types the literals.
  const fired = row.kind === "fire_transition" && row.transitionKey ? targets.bound.flatMap((b) => b.transitions).find((t) => t.key === row.transitionKey) : undefined;
  const inputSchema = fired?.inputSchema ?? null;
  const inputs = inputChoices(inputSchema);
  React.useEffect(() => {
    if (row.kind === "fire_transition" && !targets.loading) onSchema(row.uid, inputSchema);
  }, [row.kind, row.uid, targets.loading, inputSchema, onSchema]);
  const columns = (table?.columns ?? []).filter((c) => !c.deletedAt && !c.isSystem && !c.statusWorkflowId);
  const setValueRows = (valueRows: Row["valueRows"]) => onPatch({ valueRows });
  const patchValue = (rid: number, p: Partial<ValueRow>) => setValueRows(row.valueRows.map((v) => (v.rid === rid ? { ...v, ...p } : v)));
  const rowsEditor = (options: { key: string; label: string }[], what: "value" | "input", add: string) => (
    <div className="space-y-1.5">
            {row.valueRows.map((v, n) => (
              <div key={v.rid} data-testid={`effect-${what}-row`} className="space-y-1">
                <div className="flex items-center gap-1.5">
                  <Select value={v.column} onValueChange={(c) => patchValue(v.rid, { column: c })} disabled={disabled || !table}>
                    <SelectTrigger size="sm" className="w-40" aria-label={`Effect ${what} ${what === "input" ? "name" : "column"}`}>
                      <SelectValue placeholder={what === "input" ? "Input" : "Column"} />
                    </SelectTrigger>
                    <SelectContent>
                      {options.map((c) => (
                        <SelectItem key={c.key} value={c.key}>
                          {c.label}
                        </SelectItem>
                      ))}
                      {v.column !== "" && !options.some((c) => c.key === v.column) && <SelectItem value={v.column}>{v.column}</SelectItem>}
                    </SelectContent>
                  </Select>
                  <span aria-hidden>←</span>
                  {v.expr ? (
                    <Input aria-label={`Effect ${what} expression`} className="h-8 flex-1 font-mono text-xs" placeholder={'row.km * 2 or rule("key", {…})'} disabled={disabled} value={v.text} onChange={(ev) => patchValue(v.rid, { text: ev.target.value })} />
                  ) : (
                    <Input aria-label={`Effect ${what} template`} className="h-8 flex-1 font-mono text-xs" placeholder="value or {{row.field}}" disabled={disabled} value={v.text} onChange={(ev) => patchValue(v.rid, { text: ev.target.value })} />
                  )}
                  {!v.expr && <TokenPicker label={`Insert token into effect ${what}`} tokens={tokens} disabled={disabled} onPick={(t) => patchValue(v.rid, { text: `${v.text}${t}` })} />}
                  <Button type="button" size="xs" variant={v.expr ? "secondary" : "ghost"} aria-pressed={!!v.expr} aria-label="Write the value as an expression" data-testid={`effect-${what}-expr`} disabled={disabled} onClick={() => patchValue(v.rid, { expr: !v.expr })}>
                    fx
                  </Button>
                  <Button type="button" size="icon-xs" variant="ghost" className="text-destructive hover:text-destructive" aria-label={`Remove effect ${what}`} onClick={() => setValueRows(row.valueRows.filter((x) => x.rid !== v.rid))}>
                    <Trash2Icon />
                  </Button>
                </div>
                {v.expr && !disabled && <InsertRule id={`effect-${row.uid}-${what}-${v.rid}-rule`} onInsert={(snippet) => patchValue(v.rid, { text: v.text.trim() === "" ? snippet : `${v.text} ${snippet}` })} />}
                {valueErrors[n] && (
                  <p role="alert" className="text-xs text-destructive">
                    {valueErrors[n]}
                  </p>
                )}
              </div>
            ))}
            <Button type="button" size="xs" variant="outline" disabled={disabled || !table || (what === "input" && !fired)} onClick={() => setValueRows([...row.valueRows, { rid: nextUid++, column: "", text: "" }])}>
              <PlusIcon />
              {add}
            </Button>
          </div>
  );
  return (
    <>
      {row.kind !== "ledger_post" && <Field label="Table" error={errors.table}>
        <Select value={row.table} onValueChange={(v) => onPatch({ table: v, target: undefined, transitionKey: undefined, valueRows: [], origValues: {} })}>
          <SelectTrigger className="w-full" aria-label="Effect table">
            <SelectValue placeholder="Pick a table" />
          </SelectTrigger>
          <SelectContent>
            {tables.map((t) => (
              <SelectItem key={t.id} value={t.id}>
                {t.name} ({t.module})
              </SelectItem>
            ))}
            {row.table !== "" && !tables.some((t) => t.id === row.table) && <SelectItem value={row.table}>{table?.name ?? "Current table"}</SelectItem>}
          </SelectContent>
        </Select>
      </Field>}
      {row.kind !== "create_row" && row.kind !== "ledger_post" && (
        <Field label={row.kind === "update_row" ? "Row to update" : "Row whose transition fires"} error={errors.target}>
          <RowTargetPicker table={table ?? null} thisTable={thisTable} prior={prior} value={row.target} onChange={(target) => onPatch({ target })} tokens={tokens} disabled={disabled} />
        </Field>
      )}
      {row.kind === "ledger_post" ? null : row.kind === "fire_transition" ? (
        <>
        <Field label="Transition" error={errors.transitionKey} help="Only system-only transitions of the table's published workflows can be fired.">
          <Select value={row.transitionKey ?? ""} onValueChange={(v) => onPatch(v === row.transitionKey ? {} : { transitionKey: v, valueRows: [], origValues: {} })} disabled={disabled || !table}>
            <SelectTrigger className="w-full" aria-label="Effect transition">
              <SelectValue placeholder={!table ? "Pick a table first" : targets.loading ? "Loading…" : "Pick a transition"} />
            </SelectTrigger>
            <SelectContent>
              {choices.map((c) => (
                <SelectItem key={c.id} value={c.key} disabled={c.disabled}>
                  {c.label}
                  {c.hint && <span className="text-xs text-muted-foreground"> — {c.hint}</span>}
                </SelectItem>
              ))}
              {row.transitionKey && !choices.some((c) => c.key === row.transitionKey) && <SelectItem value={row.transitionKey}>{row.transitionKey}</SelectItem>}
            </SelectContent>
          </Select>
          {targets.unpublished.length > 0 && <p className="mt-1 text-xs text-muted-foreground">Not published yet, so nothing to fire: {targets.unpublished.join(", ")}.</p>}
        </Field>
        <Field
          label="Input"
          error={errors.input}
          help={fired ? "What the step is given, by its input name: a value, a template such as {{row.amount}} or {{item.id}}, or an expression (fx). Required inputs are marked." : "Pick a transition to see its inputs."}
        >
          {inputs.length > 0 && (
            <p data-testid="effect-input-names" className="mb-1 text-xs text-muted-foreground">
              Inputs: {inputs.map((c) => `${c.key} (${c.type}${c.required ? ", required" : ""})`).join(", ")}
            </p>
          )}
          {rowsEditor(inputs.map((c) => ({ key: c.key, label: `${c.key} (${c.type})${c.required ? " *" : ""}` })), "input", "Add input")}
        </Field>
        </>
      ) : (
        <Field label="Values" error={errors.values} help="Each column gets a value or a template such as {{row.amount}}, or an expression (fx) such as row.km * 2 that may call a rule.">
          {rowsEditor(columns.map((c) => ({ key: c.key, label: `${c.label} (${c.type})` })), "value", "Add value")}
        </Field>
      )}
    </>
  );
}
