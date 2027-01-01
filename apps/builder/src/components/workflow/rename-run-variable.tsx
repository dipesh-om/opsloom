"use client";

import * as React from "react";
import type { RenameKeyResult } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Field } from "@wb/ui/blocks/field";
import { describeRename, RUN_VARIABLE_KEY_RE, renameHeadline } from "@/lib/rename-key";
import { failText } from "./fail-text";
import { useGraphWrite } from "./transition-inspector/shared";

/**
 * "Rename a run variable": the declared variables are edited in the schema editor, where a changed key is a delete plus an add and
 * every `run.context.<key>` that read it would dangle. This renames the declaration and the references the server finds in the
 * draft (a check first, with the counts). `names`: the variables the saved draft declares; `busy`: edits to the declaration are pending.
 */
export function RenameRunVariable({ versionId, names, held }: { versionId: string; names: string[]; held: boolean }) {
  const w = useGraphWrite();
  const [name, setName] = React.useState<string>("");
  const [key, setKey] = React.useState("");
  const [plan, setPlan] = React.useState<RenameKeyResult | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const confirmRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    if (plan) confirmRef.current?.focus();
  }, [plan]);
  const current = names.includes(name) ? name : "";

  const problem = key === "" || key === current ? null : !RUN_VARIABLE_KEY_RE.test(key) ? "Use letters, digits and underscores, not starting with a digit; run and context are reserved." : names.includes(key) ? "That run variable already exists." : null;
  const call = async (dryRun: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await w.platform.post<RenameKeyResult>(`/v1/workflow-versions/${versionId}/run-variables/${encodeURIComponent(current)}/rename`, { key, dryRun });
      if (dryRun) setPlan(r);
      else {
        setPlan(null);
        setName("");
        setKey("");
        await w.saved();
      }
    } catch (e) {
      w.onFailure(e);
      setError(failText(e));
    } finally {
      setBusy(false);
    }
  };
  const d = plan ? describeRename(plan) : null;
  const ready = w.editable && !held && names.length > 0;
  return (
    <details className="rounded-md border p-2" data-testid="rename-run-variable">
      <summary className="min-h-6 cursor-pointer text-xs font-medium pointer-coarse:min-h-11">Advanced: rename a run variable</summary>
      <form
        className="mt-2 space-y-2"
        aria-busy={busy}
        onSubmit={(e) => {
          e.preventDefault();
          if (busy || !ready) return;
          if (plan) void call(false);
          else if (current !== "" && key !== "" && key !== current && problem === null) void call(true);
        }}
      >
        <Field label="Run variable">
          <Select
            value={current}
            disabled={!ready || busy}
            onValueChange={(v) => {
              setName(v);
              setKey(v);
              setPlan(null);
              setError(null);
            }}
          >
            <SelectTrigger className="w-full font-mono" aria-label="Run variable to rename">
              <SelectValue placeholder={names.length > 0 ? "Choose a run variable" : "None declared yet"} />
            </SelectTrigger>
            <SelectContent>
              {names.map((n) => (
                <SelectItem key={n} value={n} className="font-mono">
                  {n}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {current !== "" && (
          <Field label="New key" htmlFor={`rename-run-variable-${versionId}`} error={problem ?? error}>
            <Input
              id={`rename-run-variable-${versionId}`}
              value={key}
              disabled={!ready}
              readOnly={busy}
              className="font-mono"
              onChange={(e) => {
                setKey(e.target.value);
                setPlan(null);
                setError(null);
              }}
            />
          </Field>
        )}
        <p className="text-xs text-muted-foreground">
          {held ? "Wait for the run variables to save first. " : ""}
          Runs already started and published versions keep the old key; computed paths are not changed.
        </p>
        {d ? (
          <div role="status" data-testid="rename-run-variable-plan" className="space-y-1 text-xs">
            <p className="font-medium">{renameHeadline(d.total - 1, d.kept.length > 0)}</p>
            {d.rewritten.length > 0 && <p>{d.rewritten.join(", ")}.</p>}
            {d.kept.length > 0 && (
              <p data-testid="rename-run-variable-kept" className="text-warning-foreground">
                Not changed, check them by hand: {d.kept.join(", ")}. They may still use the old key.
              </p>
            )}
            <Button ref={confirmRef} type="submit" size="sm" disabled={busy}>
              Rename to {plan?.key}
            </Button>
          </div>
        ) : (
          <Button type="submit" size="sm" variant="outline" disabled={!ready || busy || current === "" || key === current || key === "" || problem !== null}>
            Check
          </Button>
        )}
      </form>
    </details>
  );
}
