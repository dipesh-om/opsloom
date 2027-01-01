"use client";

// Operation editor: request templates (method, path, query, headers, body), declared inputs, output mapping, success
// condition and error message. Edits are a draft saved with an explicit Save (PATCH /v1/operations/:id). The draft is
// held above unmounts while unsaved or invalid; edits are ignored while a save or test is pending.
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2Icon, PlusIcon, SaveIcon, Trash2Icon, XIcon } from "lucide-react";
import type { ConnectorDTO, IntegrationOperation, OperationInputDef } from "@wb/types";
import { cn } from "@wb/ui/lib/utils";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import type { RunBusy } from "./busy";
import { refusalText } from "./refusal";
import { dropHeld, getHeld, holdDraft, opKey } from "./held";
import { INPUT_TYPES, METHODS, opDirty, opDraftOf, opIssues, opPatchOf, type MapRow, type OpDraft } from "./model";
import { JsonField, MethodBadge, PanelSection } from "./shared";

const isRecordValue = (v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? null : "Expected a JSON object");

export function OperationEditor({ connector, operation, manage, busy, run, onDirtyChange, onDeleted }: {
  connector: ConnectorDTO;
  operation: IntegrationOperation;
  manage: boolean;
  busy: string | null;
  run: RunBusy;
  /** True while the draft has edits that are not saved (including invalid text): the test panel needs the saved operation. */
  onDirtyChange: (dirty: boolean) => void;
  onDeleted: () => void;
}) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const key = opKey(operation.id);
  const locked = !manage || busy !== null;

  // Bumped on Discard: JSON fields drop their text, even invalid text.
  const [resetKey, setResetKey] = React.useState(0);
  const [draft, setDraft] = React.useState<OpDraft>(() => getHeld<OpDraft>(key) ?? opDraftOf(operation));
  const [restored] = React.useState(() => getHeld(key) !== undefined);
  const [invalidBy, setInvalidBy] = React.useState<Record<string, boolean>>({});
  const invalidText = Object.values(invalidBy).some(Boolean);
  const markInvalid = React.useMemo(() => {
    const mk = (k: string) => (v: boolean) => setInvalidBy((m) => (m[k] === v ? m : { ...m, [k]: v }));
    return { query: mk("query"), headers: mk("headers"), body: mk("body"), success: mk("success") };
  }, []);
  const [saveError, setSaveError] = React.useState<string | null>(null);

  const saved = React.useMemo(() => opDraftOf(operation), [operation]);
  const dirty = opDirty(draft, saved) || invalidText;
  const issues = opIssues(draft);

  // The server copy changed (a save, another tab) and there are no local edits: follow it.
  const serverText = JSON.stringify(operation);
  const [seen, setSeen] = React.useState(serverText);
  if (seen !== serverText) {
    setSeen(serverText);
    if (!dirty) setDraft(opDraftOf(operation));
  }

  React.useEffect(() => {
    holdDraft(key, dirty, draft);
  }, [key, dirty, draft]);
  React.useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  const set = (patch: Partial<OpDraft>) => {
    if (locked) return;
    setDraft((d) => ({ ...d, ...patch }));
    setSaveError(null);
  };

  async function save() {
    if (locked || !dirty || invalidText || issues.length > 0) return;
    const snapshot = draft;
    await run("save", async () => {
      try {
        const row = await platform.patch<IntegrationOperation>(`/v1/operations/${operation.id}`, opPatchOf(draft));
        queryClient.setQueryData<IntegrationOperation[]>(qk.operations(connector.id), (old) => old?.map((o) => (o.id === row.id ? row : o)));
        void queryClient.invalidateQueries({ queryKey: qk.operations(connector.id) });
        setSaveError(null);
        setDraft((cur) => (cur === snapshot ? opDraftOf(row) : cur));
        toast.success("Operation saved");
      } catch (e) {
        setSaveError(asPlatformError(e)?.code === "duplicate_key" ? "An operation with this key already exists on this connector" : refusalText(e));
      }
    });
  }

  async function remove() {
    if (locked) return;
    const ok = await confirm({ title: `Delete "${operation.name}"?`, description: `Forms that call ${connector.key}.${operation.key} will fail.`, confirmLabel: "Delete", destructive: true });
    if (!ok) return;
    await run("delete", async () => {
      try {
        await platform.del(`/v1/operations/${operation.id}`);
        dropHeld(key);
        void queryClient.invalidateQueries({ queryKey: qk.operations(connector.id) });
        toast.success("Operation deleted");
        onDeleted();
      } catch (e) {
        toast.error(describeError(e).title);
      }
    });
  }

  const inputTokens = draft.inputs.filter((i) => i.key).map((i) => `{{inputs.${i.key}}}`);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="operation-editor">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b bg-background px-4">
        <MethodBadge method={draft.method} />
        <span className="truncate text-sm font-semibold">{draft.name || "Untitled"}</span>
        <code className="truncate text-xs text-muted-foreground">{connector.key}.{draft.key}</code>
        <span className="ml-auto" />
        <span data-testid="operation-state" role="status" className="text-xs text-muted-foreground">{dirty ? "Unsaved" : ""}</span>
        {manage && (
          <>
            {dirty && (
              <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => { setDraft(saved); setResetKey((n) => n + 1); setSaveError(null); dropHeld(key); }}>
                Discard
              </Button>
            )}
            <Button size="icon-sm" variant="ghost" aria-label="Delete operation" disabled={busy !== null} onClick={() => void remove()}>
              <Trash2Icon className="text-muted-foreground" />
            </Button>
            <Button size="sm" disabled={!dirty || invalidText || issues.length > 0 || busy !== null} onClick={() => void save()} data-testid="operation-save">
              {busy === "save" ? <Loader2Icon className="animate-spin" /> : <SaveIcon />}
              Save
            </Button>
          </>
        )}
      </div>
      {restored && dirty && (
        <p data-testid="draft-restored" className="border-b bg-muted px-4 py-1.5 text-xs text-muted-foreground">Your earlier unsaved changes are back. Discard drops them.</p>
      )}
      {dirty && (issues.length > 0 || invalidText) && (
        <ul className="shrink-0 space-y-0.5 border-b border-destructive/30 bg-destructive/5 px-4 py-1.5 text-xs text-destructive">
          {invalidText && <li>Fix the JSON fields marked invalid</li>}
          {issues.map((i) => (
            <li key={i}>{i}</li>
          ))}
        </ul>
      )}
      {saveError && <p role="alert" className="border-b border-destructive/30 bg-destructive/5 px-4 py-1.5 text-sm text-destructive">{saveError}</p>}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <PanelSection title="Operation">
          <div className="grid grid-cols-[12rem_minmax(0,1fr)] gap-3">
            <Field label="Key" htmlFor="op-key">
              <Input id="op-key" disabled={locked} autoComplete="off" className="font-mono text-xs md:text-xs" value={draft.key} onChange={(e) => set({ key: e.target.value })} />
            </Field>
            <Field label="Name" htmlFor="op-name">
              <Input id="op-name" disabled={locked} autoComplete="off" value={draft.name} onChange={(e) => set({ name: e.target.value })} />
            </Field>
          </div>
          <Field label="Description" htmlFor="op-desc">
            <Input id="op-desc" disabled={locked} value={draft.description} onChange={(e) => set({ description: e.target.value })} />
          </Field>
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            <label className="flex items-center gap-2 text-xs">
              <Checkbox checked={draft.readOnly} disabled={locked} onCheckedChange={(v) => set({ readOnly: v === true })} />
              Read-only (safe to call while a form is being filled)
            </label>
            <label className="flex items-center gap-2 text-xs">
              <Checkbox checked={draft.idempotent} disabled={locked} onCheckedChange={(v) => set({ idempotent: v === true })} />
              Idempotent (the upstream honours Idempotency-Key)
            </label>
          </div>
        </PanelSection>

        <PanelSection title="Request">
          <div className="flex items-end gap-2">
            <Field label="Method" htmlFor="op-method" className="w-28 shrink-0">
              <Select value={draft.method} disabled={locked} onValueChange={(v) => set({ method: v as OpDraft["method"] })}>
                <SelectTrigger id="op-method" className="w-full font-mono text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {METHODS.map((m) => (
                    <SelectItem key={m} value={m} className="font-mono text-xs">
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Path" htmlFor="op-path" className="min-w-0 flex-1">
              <div className="flex h-8 min-w-0 items-center rounded-md border bg-transparent shadow-xs focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring">
                <span className="max-w-[45%] shrink-0 truncate border-r bg-muted/50 px-2 py-1.5 font-mono text-xs text-muted-foreground" title={connector.baseUrl}>
                  {connector.baseUrl}
                </span>
                <input
                  id="op-path"
                  disabled={locked}
                  autoComplete="off"
                  spellCheck={false}
                  className="h-full min-w-0 flex-1 bg-transparent px-2 font-mono text-xs outline-none disabled:opacity-50"
                  placeholder="/items/{{inputs.id}}"
                  value={draft.path}
                  onChange={(e) => set({ path: e.target.value })}
                />
              </div>
            </Field>
          </div>
          {inputTokens.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
              <span>Templates:</span>
              {inputTokens.map((t) => (
                <code key={t} className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">{t}</code>
              ))}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Field label="Query parameters">
              <JsonField holdKey={key} resetKey={resetKey} label="Query parameters" value={draft.query} disabled={locked} placeholder="None" onInvalid={markInvalid.query} accept={isRecordValue} onCommit={(v) => set({ query: (v ?? {}) as Record<string, unknown> })} />
            </Field>
            <Field label="Headers">
              <JsonField holdKey={key} resetKey={resetKey} label="Headers" value={draft.headers} disabled={locked} placeholder="None" onInvalid={markInvalid.headers} accept={isRecordValue} onCommit={(v) => set({ headers: (v ?? {}) as Record<string, unknown> })} />
            </Field>
          </div>
          {draft.method !== "GET" && (
            <Field label="JSON body" help='A value that is exactly "{{inputs.x}}" keeps its type; mixed text is interpolated.'>
              <JsonField holdKey={key} resetKey={resetKey} label="JSON body" value={draft.body} rows={5} disabled={locked} placeholder={'{"name": "{{inputs.name}}"}'} onInvalid={markInvalid.body} onCommit={(v) => set({ body: v })} />
            </Field>
          )}
        </PanelSection>

        <PanelSection
          title="Inputs"
          description="What callers (forms, the test console) pass in. Checked before the request is sent."
          right={
            manage && (
              <Button size="xs" variant="ghost" disabled={locked} onClick={() => set({ inputs: [...draft.inputs, { key: `input_${draft.inputs.length + 1}`, label: "", type: "string", required: false }] })}>
                <PlusIcon />
                Input
              </Button>
            )
          }
        >
          {draft.inputs.length === 0 ? (
            <p className="text-xs text-muted-foreground">No inputs declared.</p>
          ) : (
            <div className="overflow-hidden rounded-md border">
              <div className="grid grid-cols-[1fr_1fr_7rem_4.5rem_1.75rem] gap-2 border-b bg-muted/40 px-2 py-1 text-[11px] font-medium text-muted-foreground">
                <span>Key</span>
                <span>Label</span>
                <span>Type</span>
                <span>Required</span>
                <span />
              </div>
              {draft.inputs.map((inp, i) => {
                const patch = (p: Partial<OperationInputDef>) => set({ inputs: draft.inputs.map((x, j) => (j === i ? { ...x, ...p } : x)) });
                return (
                  <div key={i} className="grid grid-cols-[1fr_1fr_7rem_4.5rem_1.75rem] items-center gap-2 border-b px-2 py-1 last:border-b-0">
                    <Input className="h-7 font-mono text-xs md:text-xs" disabled={locked} value={inp.key} aria-label="Input key" onChange={(e) => patch({ key: e.target.value })} />
                    <Input className="h-7" disabled={locked} value={inp.label} aria-label="Input label" onChange={(e) => patch({ label: e.target.value })} />
                    <Select value={inp.type} disabled={locked} onValueChange={(v) => patch({ type: v as OperationInputDef["type"] })}>
                      <SelectTrigger size="sm" className="w-full text-xs" aria-label="Input type">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {INPUT_TYPES.map((t) => (
                          <SelectItem key={t} value={t} className="text-xs">
                            {t}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <span className="flex justify-center">
                      <Checkbox checked={inp.required} disabled={locked} aria-label="Required" onCheckedChange={(v) => patch({ required: v === true })} />
                    </span>
                    {manage ? (
                      <Button size="icon-xs" variant="ghost" aria-label="Remove input" disabled={locked} onClick={() => set({ inputs: draft.inputs.filter((_, j) => j !== i) })}>
                        <XIcon />
                      </Button>
                    ) : (
                      <span />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </PanelSection>

        <PanelSection
          title="Output mapping"
          description="Names callers see, each read from the response body with a JSONPath. No rows means the whole body passes through."
          right={
            manage && (
              <Button size="xs" variant="ghost" disabled={locked} onClick={() => set({ mapping: [...draft.mapping, { name: "", path: "$." }] })}>
                <PlusIcon />
                Field
              </Button>
            )
          }
        >
          {draft.mapping.length === 0 ? (
            <p className="text-xs text-muted-foreground">Whole body.</p>
          ) : (
            <div className="space-y-1">
              {draft.mapping.map((m, i) => {
                const patch = (p: Partial<MapRow>) => set({ mapping: draft.mapping.map((x, j) => (j === i ? { ...x, ...p } : x)) });
                return (
                  <div key={i} className="grid grid-cols-[10rem_1fr_1.75rem] items-center gap-2">
                    <Input className="h-7 font-mono text-xs md:text-xs" disabled={locked} placeholder="city" value={m.name} aria-label="Output name" onChange={(e) => patch({ name: e.target.value })} />
                    <Input className={cn("h-7 font-mono text-xs md:text-xs")} disabled={locked} placeholder="$.data.city" value={m.path} aria-label="JSONPath" onChange={(e) => patch({ path: e.target.value })} />
                    {manage ? (
                      <Button size="icon-xs" variant="ghost" aria-label="Remove mapping" disabled={locked} onClick={() => set({ mapping: draft.mapping.filter((_, j) => j !== i) })}>
                        <XIcon />
                      </Button>
                    ) : (
                      <span />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </PanelSection>

        <PanelSection title="Success" description="JSONLogic over {status, body}. Default: status 200 to 299.">
          {/* OPEN INTERFACE QUESTION: 02 §3 gives no editor contract for successCondition; it is edited as raw JSONLogic (the v2 builder mode is left out). */}
          <JsonField holdKey={key} resetKey={resetKey} label="Success condition" value={draft.successCondition} rows={3} disabled={locked} placeholder={'{"==": [{"var": "body.valid"}, true]}'} onInvalid={markInvalid.success} onCommit={(v) => set({ successCondition: v })} />
          <Field label="Error message" htmlFor="op-err" help="Shown to people filling the form when the call fails.">
            <Input id="op-err" disabled={locked} placeholder="Couldn't verify" value={draft.errorMessage} onChange={(e) => set({ errorMessage: e.target.value })} />
          </Field>
        </PanelSection>
      </div>
    </div>
  );
}
