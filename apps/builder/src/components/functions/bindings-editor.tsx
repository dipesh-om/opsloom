"use client";

// The function's bindings: what a caller hands the function besides its explicit input (a row, a lookup, a query,
// the actor, ...). They are validated against the platform's limits here and sent with every Run.
//
// OPEN INTERFACE QUESTION: 02-interfaces.md gives a function version no `bindings` (SaveFunctionVersionRequest and
// FunctionVersion carry schemas, code and tests only; bindings live on each `FunctionRef` at its use), and
// `GET .../types` declares `Input`/`Output` from the schemas alone. The editor therefore keeps the bindings it tries
// the function with in this browser, per function, and declares each binding's value in the input schema by hand.
import * as React from "react";
import { PlusIcon, XIcon } from "lucide-react";
import type { Binding, BindingKind, ModuleDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Textarea } from "@wb/ui/components/textarea";
import { BINDING_KINDS, parseBindingsJson, partitionBindings, validateBindings, withKind } from "./bindings";
import { nativeSelectClass } from "@wb/ui/lib/native-select";

const selectClass = `${nativeSelectClass} disabled:opacity-50`;
const storageKey = (wsId: string, functionId: string) => `wb:function-bindings:${wsId}:${functionId}`;

/** The bindings kept for a function in this browser: valid entries are kept, invalid ones reported (never throws: storage can be blocked). */
function readBindings(wsId: string, functionId: string): { bindings: Binding[]; dropped: string[] } {
  try {
    const raw = window.localStorage.getItem(storageKey(wsId, functionId));
    if (raw === null) return { bindings: [], dropped: [] };
    const { kept, dropped } = partitionBindings(JSON.parse(raw));
    return { bindings: kept, dropped };
  } catch {
    return { bindings: [], dropped: [] };
  }
}

/** Only valid bindings are persisted: an invalid intermediate edit stays in memory until it is fixed. */
function writeBindings(wsId: string, functionId: string, bindings: Binding[]): void {
  if (Object.keys(validateBindings(bindings)).length > 0) return;
  try {
    window.localStorage.setItem(storageKey(wsId, functionId), JSON.stringify(bindings));
  } catch {
    // Kept in memory only.
  }
}

/** The function's bindings, kept in this browser per workspace and function. Entries ignored on read stay in storage until the first edit. */
export function useBindings(wsId: string, functionId: string): [Binding[], (next: Binding[]) => void, string[]] {
  // Only rendered after the function loaded in the browser, so reading storage at first render is safe.
  const [initial] = React.useState(() => readBindings(wsId, functionId));
  const [bindings, setBindings] = React.useState<Binding[]>(initial.bindings);
  const [ignored, setIgnored] = React.useState<string[]>(initial.dropped);
  const set = React.useCallback(
    (next: Binding[]) => {
      setBindings(next);
      setIgnored([]);
      writeBindings(wsId, functionId, next);
    },
    [wsId, functionId],
  );
  return [bindings, set, ignored];
}

function blank(existing: readonly Binding[]): Binding {
  let n = existing.length + 1;
  while (existing.some((b) => b.name === `binding${n}`)) n += 1;
  return { name: `binding${n}`, kind: "row" };
}

export function BindingsEditor({ bindings, ignored = [], modules, editable, onChange, onInvalid }: {
  bindings: Binding[];
  /** Saved bindings that were ignored on load (labels); shown until the next edit. */
  ignored?: string[];
  modules: ModuleDTO[];
  editable: boolean;
  onChange: (next: Binding[]) => void;
  /** Whether the bindings hold edits that are not valid (and so are not kept). */
  onInvalid?: (invalid: boolean) => void;
}) {
  const errors = React.useMemo(() => validateBindings(bindings), [bindings]);
  const tables = modules.flatMap((m) => m.tables.map((t) => ({ key: t.key, label: `${m.name} › ${t.name}` })));
  const [showJson, setShowJson] = React.useState(false);
  const [jsonText, setJsonText] = React.useState<string | null>(null);
  const [jsonError, setJsonError] = React.useState<string | null>(null);
  const invalid = Object.keys(errors).length > 0 || jsonError !== null;
  React.useEffect(() => {
    onInvalid?.(invalid);
  }, [invalid, onInvalid]);
  const update = (i: number, patch: Partial<Binding>) => onChange(bindings.map((b, j) => (j === i ? { ...b, ...patch } : b)));

  return (
    <div className="space-y-3" data-testid="bindings-editor">
      <p className="text-xs text-muted-foreground">
        Bindings hand the function values besides its input: the row it runs for, a lookup, a query. They are used when you Run a test case here; declare each binding&apos;s value in the input schema to type it.
      </p>
      {ignored.length > 0 && (
        <p data-testid="bindings-ignored" role="status" className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {ignored.length} saved {ignored.length === 1 ? "binding was" : "bindings were"} ignored because {ignored.length === 1 ? "it is" : "they are"} no longer valid: {ignored.join(", ")}. They stay saved in this browser until you change the bindings.
        </p>
      )}
      <ul className="space-y-2">
        {bindings.map((b, i) => (
          <li key={i} data-testid="binding" className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Input aria-label="Binding name" className="h-8 w-32 font-mono text-xs" value={b.name} disabled={!editable} onChange={(e) => update(i, { name: e.target.value })} />
              <select aria-label="Binding kind" className={selectClass} value={b.kind} disabled={!editable} onChange={(e) => onChange(bindings.map((x, j) => (j === i ? withKind(x, e.target.value as BindingKind) : x)))}>
                {BINDING_KINDS.map((k) => (
                  <option key={k.kind} value={k.kind}>{k.label}</option>
                ))}
              </select>
              {(b.kind === "row" || b.kind === "lookup" || b.kind === "query") && (
                <select aria-label="Binding table" className={selectClass} value={b.table ?? ""} disabled={!editable} onChange={(e) => update(i, { table: e.target.value || undefined })}>
                  <option value="">Table…</option>
                  {b.table && !tables.some((t) => t.key === b.table) && <option value={b.table}>{b.table}</option>}
                  {tables.map((t) => (
                    <option key={t.key} value={t.key}>{t.label}</option>
                  ))}
                </select>
              )}
              {b.kind === "lookup" && (
                <>
                  <Input aria-label="Lookup column" className="h-8 w-32 font-mono text-xs" placeholder="column" value={b.column ?? ""} disabled={!editable} onChange={(e) => update(i, { column: e.target.value || undefined })} />
                  <Input aria-label="Lookup expression" className="h-8 w-44 font-mono text-xs" placeholder="expression" value={b.expr ?? ""} disabled={!editable} onChange={(e) => update(i, { expr: e.target.value || undefined })} />
                </>
              )}
              {b.kind === "query" && (
                <Input
                  aria-label="Row limit"
                  type="number"
                  className="h-8 w-28"
                  placeholder="Limit"
                  value={b.limit ?? ""}
                  disabled={!editable}
                  onChange={(e) => update(i, { limit: e.target.value === "" ? undefined : Number(e.target.value) })}
                />
              )}
              {editable && (
                <Button size="icon-sm" variant="ghost" aria-label={`Remove ${b.name || "binding"}`} onClick={() => onChange(bindings.filter((_, j) => j !== i))}>
                  <XIcon />
                </Button>
              )}
            </div>
            {errors[i] && <p className="text-xs text-destructive" role="alert" data-testid="binding-error">{errors[i]}</p>}
          </li>
        ))}
      </ul>
      {bindings.length === 0 && <p className="text-xs text-muted-foreground">No bindings.</p>}
      <div className="flex items-center gap-3">
        {editable && (
          <Button size="xs" variant="outline" onClick={() => onChange([...bindings, blank(bindings)])}>
            <PlusIcon />
            Add binding
          </Button>
        )}
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input type="checkbox" checked={showJson} onChange={(e) => { setShowJson(e.target.checked); setJsonText(null); setJsonError(null); }} />
          Edit as JSON (filters, sort)
        </label>
      </div>
      {showJson && (
        <>
          <Textarea
            aria-label="Bindings JSON"
            className="h-40 font-mono text-xs"
            value={jsonText ?? JSON.stringify(bindings, null, 2)}
            readOnly={!editable}
            onChange={(e) => {
              setJsonText(e.target.value);
              const r = parseBindingsJson(e.target.value);
              if (r.ok) {
                setJsonError(null);
                onChange(r.bindings);
              } else setJsonError(r.message);
            }}
          />
          {jsonError && <p className="text-xs text-destructive" role="alert">{jsonError}</p>}
        </>
      )}
    </div>
  );
}
