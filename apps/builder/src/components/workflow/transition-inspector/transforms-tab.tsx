"use client";

import * as React from "react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import type { FunctionRef, MappingTarget, Transform, TransitionDTO } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { describeError } from "@/lib/errors";
import { useWorkspace } from "@/lib/workspace";
import { FunctionPicker } from "../function-picker";
import { MappingPicker } from "../mapping-picker";
import { formFields } from "../form-fields";
import { isRuleTransformDraft, issuesByField, problemsByField, scopeIssues, transformsFrom, type TransformDraft } from "../pipeline-forms";
import { RuleTransformFields, type RuleTransformSources } from "./rule-transform-fields";
import { anyIncomplete, formulaKey, withValidity } from "./validity.ts";
import { SaveHint, useFormDefinition, useInspector } from "./shared";
import { useSaveChannel, useUnsavedFlag } from "./use-serial-save";

type Row = TransformDraft & { uid: number };
let nextUid = 1;
const rowOf = (t: Transform): Row =>
  "rule" in t ? { uid: nextUid++, key: t.key, rule: t.rule, pin: t.pin ?? null, inputs: t.inputs, ...(t.asOf ? { asOf: t.asOf } : {}), map: t.map } : { uid: nextUid++, key: t.key, function: t.function, map: t.map };
const draftOf = (r: Row): TransformDraft => {
  const { uid: _uid, ...d } = r;
  void _uid;
  return d;
};
const NO_FUNCTION: FunctionRef = { functionId: "", versionId: null, bindings: [] };

function freshKey(taken: string[]): string {
  let n = taken.length + 1;
  while (taken.includes(`transform_${n}`)) n++;
  return `transform_${n}`;
}

/** Lets the "What changes" step add a transform from its one Add menu. */
export type TransformsHandle = { add: (kind: "function" | "rule") => void };

/**
 * Transforms: a function or a rule computes values from the row, and each named output is written to a column or run
 * variable. `embedded`: shown inside the merged "What changes" list, which owns the Add menu and the empty text and
 * labels each card's kind.
 */
export function TransformsTab({ transition, embedded = false, onCount, handle }: { transition: TransitionDTO; embedded?: boolean; onCount?: (n: number) => void; handle?: React.Ref<TransformsHandle> }) {
  const i = useInspector(transition);
  const { wsId } = useWorkspace();
  // Type problems the server reported for the newest refused save, matched to mapping rows below.
  const [refusal, setRefusal] = React.useState<ReturnType<typeof describeError> | null>(null);
  const issues = refusal?.issues;
  // Rows of a mapping that are incomplete or clash: their edits are held back, so the tab says "Not saved".
  const [incomplete, setIncomplete] = React.useState<Record<string, boolean>>({});
  const { channel, snapshot } = useSaveChannel<Transform[]>(`transforms:${transition.id}`, {
    save: async (transforms) => {
      await i.platform.patch(`/v1/transitions/${transition.id}`, { transforms });
      setRefusal(null);
      await i.saved();
    },
    onError: (e) => {
      i.onFailure(e);
      setRefusal(describeError(e));
    },
  });
  const [rows, setRows] = React.useState<Row[]>(() => (channel.pendingValue() ?? transition.transforms).map(rowOf));
  React.useEffect(() => {
    onCount?.(rows.length);
  }, [onCount, rows.length]);
  const { definition } = useFormDefinition(transition.formId);
  const runVariables = i.b.graph.version.runVariablesSchema;
  const sources: RuleTransformSources = {
    columns: (i.table?.columns ?? []).filter((c) => !c.deletedAt).map((c) => ({ key: c.key, label: c.label, type: c.type })),
    inputs: formFields(definition).map((f) => ({ key: f.key, label: f.label ?? f.key })),
    run: Object.keys(runVariables?.properties ?? {}).map((k) => ({ key: k, label: `run.${k}` })),
  };

  const list = transformsFrom(rows.map(draftOf));
  const errorsAt = (n: number): Record<string, string> => (list.ok ? {} : (list.errors[n] ?? {}));
  const edit = (next: Row[]) => {
    setRows(next);
    const built = transformsFrom(next.map(draftOf));
    if (built.ok) channel.push(built.value);
  };
  const patch = (uid: number, p: Partial<TransformDraft>) => edit(rows.map((r) => (r.uid === uid ? ({ ...r, ...p } as Row) : r)));
  const replace = (uid: number, next: Row) => edit(rows.map((r) => (r.uid === uid ? next : r)));

  // Appends to the list as it is now (not as of the last render): two quick adds keep both.
  const rowsRef = React.useRef(rows);
  React.useEffect(() => {
    rowsRef.current = rows;
  });
  React.useImperativeHandle(handle, () => ({
    add: (kind) => {
      const cur = rowsRef.current;
      const key = freshKey(cur.map((r) => r.key));
      const row: Row = kind === "rule" ? { uid: nextUid++, key, rule: "", pin: null, inputs: {}, map: {} as Record<string, MappingTarget> } : { uid: nextUid++, key, function: NO_FUNCTION, map: {} as Record<string, MappingTarget> };
      const next = [...cur, row];
      rowsRef.current = next;
      edit(next);
    },
  }));

  const blocked = !list.ok || anyIncomplete(incomplete);
  React.useEffect(() => {
    if (!blocked) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [blocked]);

  useUnsavedFlag(`transforms:${transition.id}`, blocked);
  const d = !i.editable;
  const allKeys = rows.map((r) => r.key);
  const allOutputs = rows.flatMap((r) => Object.keys(r.map));
  const unmatched = (issues ?? []).filter((x) => !x.path.split(".").some((s) => allOutputs.includes(s)));
  const unmatchedProblems = (refusal?.problems ?? []).filter((x) => !x.path.split(".").some((s) => allOutputs.includes(s)));

  /** Server messages for one transform's outputs: type issues scoped to it, and `invalid_definition` problems. */
  const rowErrors = (r: Row): Record<string, string[]> => {
    const fields = Object.keys(r.map);
    const typed = issuesByField(scopeIssues(issues ?? [], r.key, allKeys), fields);
    const defs = problemsByField(refusal?.problems ?? [], fields);
    return Object.fromEntries(fields.map((k) => [k, [...(typed[k] ?? []), ...(defs[k] ?? [])]]));
  };

  return (
    <div className="space-y-4" data-testid="transforms-tab">
      <fieldset disabled={d} className="space-y-3">
        {rows.length === 0 && !embedded && <p className="text-xs text-muted-foreground">No transforms. Add one to compute values with a function or a rule and store them on the row or the run.</p>}
        {rows.map((r, n) => {
          const e = errorsAt(n);
          return (
            <div key={r.uid} data-testid="transform-card" data-kind={isRuleTransformDraft(r) ? "rule" : "function"} className="space-y-2 rounded-md border p-3">
              {embedded && (
                <p data-testid="change-kind" className="text-xs font-medium text-muted-foreground">
                  Transform
                </p>
              )}
              <Field label="Key" error={e.key}>
                <Input aria-label="Transform key" className="font-mono text-xs" value={r.key} onChange={(ev) => patch(r.uid, { key: ev.target.value })} />
              </Field>
              {isRuleTransformDraft(r) ? (
                <RuleTransformFields
                  id={`transform-${r.uid}-rule`}
                  value={r}
                  sources={sources}
                  errors={e}
                  disabled={d}
                  onValidity={(valid) => setIncomplete((m) => withValidity(m, formulaKey(r.uid), valid))}
                  onChange={(v) => {
                    const { asOf: _drop, ...rest } = r;
                    void _drop;
                    replace(r.uid, { ...rest, ...v });
                  }}
                />
              ) : (
                <Field label="Function" error={e.function} help="The version is pinned when the workflow is published. Bindings can't be edited here yet.">
                  <FunctionPicker ws={wsId} label="Transform function" disabled={d} value={r.function.functionId === "" ? null : r.function} onChange={(f) => patch(r.uid, { function: f })} />
                </Field>
              )}
              <Field label="Store outputs" error={e.map} help={isRuleTransformDraft(r) ? "Each field of the rule's output goes to a column of the row or to a run variable." : "Each output of the function goes to a column of the row or to a run variable."}>
                <MappingPicker
                  label="Transform output"
                  table={i.table}
                  runVariables={i.b.graph.version.runVariablesSchema}
                  disabled={d}
                  value={r.map}
                  errors={rowErrors(r)}
                  onValidity={(valid) => setIncomplete((m) => withValidity(m, String(r.uid), valid))}
                  onChange={(map) => patch(r.uid, { map })}
                />
              </Field>
              <div className="flex justify-end">
                <Button type="button" size="xs" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => edit(rows.filter((x) => x.uid !== r.uid))}>
                  <Trash2Icon />
                  Remove
                </Button>
              </div>
            </div>
          );
        })}
        {!embedded && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => edit([...rows, { uid: nextUid++, key: freshKey(rows.map((r) => r.key)), function: NO_FUNCTION, map: {} as Record<string, MappingTarget> }])}>
            <PlusIcon />
            Add transform
          </Button>
          <Button type="button" size="sm" variant="outline" data-testid="add-rule-transform" onClick={() => edit([...rows, { uid: nextUid++, key: freshKey(rows.map((r) => r.key)), rule: "", pin: null, inputs: {}, map: {} as Record<string, MappingTarget> }])}>
            <PlusIcon />
            Add rule transform
          </Button>
        </div>
        )}
      </fieldset>
      {unmatched.map((x) => (
        <p key={`${x.path}:${x.message}`} role="alert" className="text-xs text-destructive">
          Type error{x.path ? ` · ${x.path}` : ""}: {x.expected ? `expected ${x.expected}: ` : ""}
          {x.message}
        </p>
      ))}
      {unmatchedProblems.map((x) => (
        <p key={`${x.path}:${x.message}`} role="alert" className="text-xs text-destructive">
          {x.path ? `${x.path}: ` : ""}
          {x.message}
        </p>
      ))}
      <SaveHint snapshot={snapshot} />
      {blocked && (
        <p role="status" data-testid="transforms-unsaved" className="rounded-md border border-warning/40 bg-warning-subtle px-2 py-1.5 text-xs text-warning-foreground">
          Not saved: fix the highlighted fields (a key, a function or a rule, and at least one complete output are needed). These edits are lost if you select another transition or leave the page.
        </p>
      )}
    </div>
  );
}
