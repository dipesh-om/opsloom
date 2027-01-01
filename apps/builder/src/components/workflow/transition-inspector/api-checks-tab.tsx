"use client";

import * as React from "react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { renderInputs } from "@wb/forms/logic";
import type { ExecuteResult, IntegrationOperation, PreCall, TransitionDTO } from "@wb/types";
import { RuleConditionEditor } from "@/components/rules/rule-condition";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Textarea } from "@wb/ui/components/textarea";
import { asPlatformError } from "@/lib/errors";
import { useWorkspace } from "@/lib/workspace";
import { parseSample } from "../check-preview";
import { conditionPaths } from "../condition-paths";
import { inputConditionPaths } from "../form-fields";
import { callConditionPaths, callTokens, inputsFromText, preCallsFrom, previewPreCall, textOfInput, type PreCallDraft } from "../pipeline-forms";
import { failText } from "../fail-text";
import { InputsEditor } from "./inputs-editor";
import { OperationPicker, useOperationInfo } from "./operation-picker";
import { SaveHint, useFormDefinition, useInspector, type Inspector } from "./shared";
import { useSaveChannel, useUnsavedFlag } from "./use-serial-save";
import { sectionTitleClass } from "@wb/ui/lib/typography";

type MapRow = { uid: number; name: string; path: string };
type Row = { uid: number; key: string; operation: string; inputs: Record<string, string>; origInputs: Record<string, unknown>; /** The operation's `readOnly` flag once known. */ readOnly?: boolean; mapRows: MapRow[]; pass: unknown; message: string; timeout: string; maxAge: string };
let nextUid = 1;

const rowOf = (p: PreCall): Row => ({
  uid: nextUid++,
  key: p.key,
  operation: p.operation,
  inputs: Object.fromEntries(Object.entries(p.inputs).map(([k, v]) => [k, textOfInput(v)])),
  origInputs: p.inputs,
  mapRows: Object.entries(p.map).map(([name, path]) => ({ uid: nextUid++, name, path })),
  pass: p.pass,
  message: p.message,
  timeout: String(p.timeoutMs),
  maxAge: String(p.maxAgeMinutes),
});

/** A row → the draft `preCallFrom` validates; blank map rows and empty inputs are left out. */
function draftOf(r: Row): PreCallDraft {
  const filled = r.mapRows.filter((m) => m.name.trim() !== "" || m.path.trim() !== "");
  return {
    key: r.key,
    operation: r.operation,
    inputs: inputsFromText(r.origInputs, r.inputs),
    map: Object.fromEntries(filled.map((m) => [m.name, m.path])),
    pass: r.pass ?? undefined,
    message: r.message,
    timeoutMs: r.timeout.trim() === "" ? undefined : Number(r.timeout),
    maxAgeMinutes: r.maxAge.trim() === "" ? undefined : Number(r.maxAge),
    readOnly: r.readOnly,
  };
}

const hasDuplicateNames = (r: Row) => {
  const names = r.mapRows.map((m) => m.name.trim()).filter((n) => n !== "");
  return new Set(names).size !== names.length;
};

function freshKey(taken: string[]): string {
  let n = taken.length + 1;
  while (taken.includes(`call_${n}`)) n++;
  return `call_${n}`;
}

const SAMPLE = '{\n  "row": {},\n  "run": {},\n  "input": {},\n  "actor": {},\n  "calls": {}\n}';

/** Lets the "What must be true" step add an API check from its one Add menu. */
export type ApiChecksHandle = { add: () => void };

/** API checks: a connector operation called before the transition commits, its response mapped and judged by a condition. `embedded`: shown inside the merged list, which owns the Add menu and the empty text. */
export function ApiChecksTab({ transition, embedded = false, onCount, handle }: { transition: TransitionDTO; embedded?: boolean; onCount?: (n: number) => void; handle?: React.Ref<ApiChecksHandle> }) {
  const i = useInspector(transition);
  const { definition } = useFormDefinition(transition.formId);
  const { channel, snapshot } = useSaveChannel<PreCall[]>(`precalls:${transition.id}`, {
    save: async (preCalls) => {
      await i.platform.patch(`/v1/transitions/${transition.id}`, { preCalls });
      await i.saved();
    },
    onError: i.onFailure,
  });
  const [rows, setRows] = React.useState<Row[]>(() => (channel.pendingValue() ?? transition.preCalls).map(rowOf));
  React.useEffect(() => {
    onCount?.(rows.length);
  }, [onCount, rows.length]);

  const drafts = (rs: Row[]) => rs.map(draftOf);
  const list = preCallsFrom(drafts(rows));
  const dup = rows.some(hasDuplicateNames);
  const errorsAt = (n: number): Record<string, string> => (list.ok ? {} : (list.errors[n] ?? {}));

  const edit = (next: Row[]) => {
    setRows(next);
    const built = preCallsFrom(drafts(next));
    if (built.ok && !next.some(hasDuplicateNames)) channel.push(built.value);
  };
  const patch = (uid: number, p: Partial<Row>) => edit(rows.map((r) => (r.uid === uid ? { ...r, ...p } : r)));

  const blocked = !list.ok || dup;
  React.useEffect(() => {
    if (!blocked) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [blocked]);

  const paths = conditionPaths({ columns: i.table?.columns ?? [], runVariables: i.b.graph.version.runVariablesSchema, form: definition, attributes: i.attributes });
  const inputKeys = inputConditionPaths(definition).map((p) => p.path.slice("input.".length));
  const outputsOf = (r: Row) => r.mapRows.map((m) => m.name.trim()).filter((n) => n !== "");
  useUnsavedFlag(`precalls:${transition.id}`, blocked);
  const d = !i.editable;
  const blank = (taken: Row[]): Row => ({ uid: nextUid++, key: freshKey(taken.map((r) => r.key)), operation: "", inputs: {}, origInputs: {}, mapRows: [], pass: undefined, message: "", timeout: "10000", maxAge: "10" });
  // Appends to the list as it is now (not as of the last render): two quick adds keep both.
  const rowsRef = React.useRef(rows);
  React.useEffect(() => {
    rowsRef.current = rows;
  });
  React.useImperativeHandle(handle, () => ({
    add: () => {
      const next = [...rowsRef.current, blank(rowsRef.current)];
      rowsRef.current = next;
      edit(next);
    },
  }));

  return (
    <div className="space-y-4" data-testid="api-checks-tab">
      <fieldset disabled={d} className="space-y-3">
        {rows.length === 0 && !embedded && <p className="text-xs text-muted-foreground">No API checks. Add one to call a connector before the transition commits and refuse it when the answer is wrong.</p>}
        {rows.map((r, n) => {
          const e = errorsAt(n);
          const before = rows.slice(0, n).map((x) => ({ key: x.key, outputs: outputsOf(x) }));
          const withThis = [...before, { key: r.key, outputs: outputsOf(r) }];
          const tokens = callTokens({ columns: i.table?.columns ?? [], runVariables: i.b.graph.version.runVariablesSchema, inputKeys, calls: before, stage: "pre_call" });
          return (
            <div key={r.uid} data-testid="api-check-card" className="space-y-2 rounded-md border p-3">
              {embedded && (
                <p data-testid="check-kind" className="text-xs font-medium text-muted-foreground">
                  API check
                </p>
              )}
              <Field label="Key" error={e.key} help="Later checks and the condition read its values as calls.<key>.<name>.">
                <Input aria-label="API check key" className="font-mono text-xs" value={r.key} onChange={(ev) => patch(r.uid, { key: ev.target.value })} />
              </Field>
              <OperationPicker label="API check" value={r.operation} error={e.operation} disabled={d} onChange={(operation, readOnly) => patch(r.uid, { operation, readOnly })} />
              <InputsEditor operation={r.operation} inputs={r.inputs} tokens={tokens} disabled={d} onChange={(inputs) => patch(r.uid, { inputs })} />
              <Field label="Values from the response" error={e.map ?? (hasDuplicateNames(r) ? "Two values have the same name" : undefined)} help="Name each value and give its path in the response, for example $.total.">
                <div className="space-y-1.5">
                  {r.mapRows.map((m) => (
                    <div key={m.uid} className="flex items-center gap-1.5">
                      <Input aria-label="Mapped value name" className="h-8 flex-1 font-mono text-xs" placeholder="name" value={m.name} onChange={(ev) => patch(r.uid, { mapRows: r.mapRows.map((x) => (x.uid === m.uid ? { ...x, name: ev.target.value } : x)) })} />
                      <Input aria-label="Mapped value path" className="h-8 flex-1 font-mono text-xs" placeholder="$.path" value={m.path} onChange={(ev) => patch(r.uid, { mapRows: r.mapRows.map((x) => (x.uid === m.uid ? { ...x, path: ev.target.value } : x)) })} />
                      <Button type="button" size="icon-xs" variant="ghost" aria-label={`Remove mapped value ${m.name || "row"}`} onClick={() => patch(r.uid, { mapRows: r.mapRows.filter((x) => x.uid !== m.uid) })}>
                        <Trash2Icon />
                      </Button>
                    </div>
                  ))}
                  <Button type="button" size="xs" variant="outline" onClick={() => patch(r.uid, { mapRows: [...r.mapRows, { uid: nextUid++, name: "", path: "" }] })}>
                    <PlusIcon />
                    Add mapped value
                  </Button>
                </div>
              </Field>
              <Field label="Passes when" error={e.pass} help="The transition is refused when this is not true.">
                <div data-testid="pass-condition">
                  <RuleConditionEditor value={(r.pass as never) ?? null} onChange={(v) => patch(r.uid, { pass: v ?? undefined })} fields={[...paths.fields, ...callConditionPaths(withThis)]} refs={[...paths.refs, ...callConditionPaths(withThis)]} disabled={d} emptyText="Add a condition." />
                </div>
              </Field>
              <Field label="Message" error={e.message}>
                <Input aria-label="API check message" value={r.message} onChange={(ev) => patch(r.uid, { message: ev.target.value })} />
              </Field>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Timeout (ms)" error={e.timeoutMs} help="At most 10000.">
                  <Input aria-label="Timeout (ms)" type="number" inputMode="numeric" value={r.timeout} onChange={(ev) => patch(r.uid, { timeout: ev.target.value })} />
                </Field>
                <Field label="Max age (minutes)" error={e.maxAgeMinutes} help="A stored answer this young is reused.">
                  <Input aria-label="Max age (minutes)" type="number" inputMode="numeric" value={r.maxAge} onChange={(ev) => patch(r.uid, { maxAge: ev.target.value })} />
                </Field>
              </div>
              <PreviewPanel i={i} row={r} />
              <ReadOnlyProbe operation={r.operation} known={r.readOnly} onInfo={(ro) => setRows((rs) => rs.map((x) => (x.uid === r.uid ? { ...x, readOnly: ro } : x)))} />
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
          <Button type="button" size="sm" variant="outline" onClick={() => edit([...rows, blank(rows)])}>
            <PlusIcon />
            Add API check
          </Button>
        )}
      </fieldset>
      <SaveHint snapshot={snapshot} />
      {blocked && (
        <p role="status" data-testid="api-checks-unsaved" className="rounded-md border border-warning/40 bg-warning-subtle px-2 py-1.5 text-xs text-warning-foreground">
          Not saved: fix the highlighted fields. These edits are lost if you select another transition or leave the page.
        </p>
      )}
    </div>
  );
}

type Outcome = { error: string } | { result: ExecuteResult; mapped: Record<string, unknown>; passed: boolean; message: string };

/**
 * Calls the operation for real through the test console (`POST /v1/integrations/execute`, `test: true`) with the
 * inputs rendered against a sample, then maps the response and evaluates the condition here. Preview only.
 */
function PreviewPanel({ i, row }: { i: Inspector; row: Row }) {
  const { wsId, can } = useWorkspace();
  const info = useOperationInfo(row.operation);
  const [sampleText, setSampleText] = React.useState(SAMPLE);
  const [busy, setBusy] = React.useState(false);
  const [outcome, setOutcome] = React.useState<Outcome | null>(null);
  const built = preCallsFrom([draftOf(row)]);
  const allowed = can("manage_integrations");
  const operation: IntegrationOperation | null = info.current;

  async function run() {
    if (!built.ok) return setOutcome({ error: "Complete the API check first (see the highlighted fields)." });
    const sample = parseSample(sampleText);
    if (!sample.ok) return setOutcome({ error: sample.error });
    const call = built.value[0];
    setBusy(true);
    try {
      const inputs = renderInputs(call.inputs, sample.value) as Record<string, unknown>;
      const result = await i.platform.post<ExecuteResult>("/v1/integrations/execute", { workspace_id: wsId, operation: call.operation, inputs, test: true });
      const view = previewPreCall(call, sample.value, result.output);
      setOutcome({ result, ...view, message: call.message });
    } catch (e) {
      const err = asPlatformError(e);
      setOutcome({ error: err?.code === "missing_permission" || err?.status === 403 ? "Previewing needs the Manage integrations permission." : failText(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section data-testid="api-check-preview" className="space-y-2 rounded-md border bg-muted/30 p-3">
      <h3 className={sectionTitleClass}>Preview</h3>
      <p className="text-xs text-muted-foreground">Preview only — this calls the connector once with the sample; the server makes its own call and recomputes the result when the transition runs.</p>
      <Textarea aria-label="Preview sample JSON" className="font-mono text-xs" rows={5} value={sampleText} onChange={(e) => setSampleText(e.target.value)} />
      {operation && !operation.readOnly && <p className="text-xs text-warning-foreground">This operation is not marked read-only, so it is not previewed: a preview would really call it.</p>}
      {!allowed && <p className="text-xs text-muted-foreground">Previewing needs the Manage integrations permission.</p>}
      <Button type="button" size="sm" variant="outline" disabled={busy || !allowed || !operation || !operation.readOnly} onClick={() => void run()}>
        Preview
      </Button>
      {outcome && "error" in outcome && (
        <p role="alert" className="text-xs text-destructive">
          {outcome.error}
        </p>
      )}
      {outcome && "result" in outcome && (
        <div data-testid="api-check-result" className="space-y-1 text-xs">
          <p>
            Preview only · {outcome.result.ok ? "Call succeeded" : `Call failed: ${outcome.result.error ?? "unknown error"}`}
            {outcome.result.status !== null && ` (status ${outcome.result.status})`}
          </p>
          <pre data-testid="api-check-mapped" className="overflow-x-auto rounded-sm bg-background p-2 font-mono">{JSON.stringify(outcome.mapped, null, 2)}</pre>
          <p className={outcome.passed ? "text-success-foreground" : "text-destructive"}>{outcome.passed ? "✓ The condition passes" : `✗ The transition would be refused: ${outcome.message}`}</p>
        </div>
      )}
    </section>
  );
}

/** Reports whether the picked operation is read-only (renders nothing). An unknown operation reports nothing. */
function ReadOnlyProbe({ operation, known, onInfo }: { operation: string; known: boolean | undefined; onInfo: (readOnly: boolean) => void }) {
  const info = useOperationInfo(operation);
  const ro = info.current?.readOnly;
  React.useEffect(() => {
    if (ro !== undefined && ro !== known) onInfo(ro);
  });
  return null;
}
