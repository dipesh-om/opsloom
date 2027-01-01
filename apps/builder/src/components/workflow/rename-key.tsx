"use client";

import * as React from "react";
import { COLUMN_KEY_RE, type RenameKeyResult } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Field } from "@wb/ui/blocks/field";
import { describeRename, renameHeadline } from "@/lib/rename-key";
import { failText } from "./fail-text";
import { useGraphWrite } from "./transition-inspector/shared";

/** Set before a successful rename: the inspector remounts under the new key, and the new instance puts focus back on the key input. */
let refocus: string | null = null;

/**
 * "Advanced: change the key". The key is made from the name when a state or transition is added and is not edited
 * with the name. Mount it with `key={id + current}` so a different or renamed item starts fresh. Changing it moves the references that can be found with it; a check first (dry run) says how many.
 */
export function RenameKey({ kind, id, current, taken }: { kind: "state" | "transition"; id: string; current: string; taken: string[] }) {
  const w = useGraphWrite();
  const [key, setKey] = React.useState(current);
  const [plan, setPlan] = React.useState<RenameKeyResult | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [restored] = React.useState(() => refocus === id);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const confirmRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    if (restored) {
      refocus = null;
      inputRef.current?.focus();
    }
  }, [restored]);
  React.useEffect(() => {
    if (plan) confirmRef.current?.focus();
  }, [plan]);

  const clash = key !== current && taken.includes(key);
  const invalid = !COLUMN_KEY_RE.test(key);
  const problem = key === current ? null : invalid ? "Use lowercase letters, digits and underscores, starting with a letter (up to 63)." : clash ? "That key is already taken." : null;
  const call = async (dryRun: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await w.platform.post<RenameKeyResult>(`/v1/${kind}s/${id}/rename`, { key, dryRun });
      if (dryRun) setPlan(r);
      else {
        setPlan(null);
        refocus = id;
        await w.saved();
      }
    } catch (e) {
      if (!dryRun) refocus = null;
      w.onFailure(e);
      setError(failText(e));
    } finally {
      setBusy(false);
    }
  };
  const d = plan ? describeRename(plan) : null;
  return (
    <details className="rounded-md border p-2" data-testid="rename-key" open={restored || undefined}>
      <summary className="min-h-6 cursor-pointer text-xs font-medium pointer-coarse:min-h-11">Advanced: change the key</summary>
      <form
        className="mt-2 space-y-2"
        aria-busy={busy}
        onSubmit={(e) => {
          e.preventDefault();
          if (busy || !w.editable) return;
          if (plan) void call(false);
          else if (key !== current && problem === null) void call(true);
        }}
      >
        <Field label={`${kind === "state" ? "State" : "Transition"} key`} htmlFor={`rename-key-${id}`} error={problem ?? error}>
          <Input
            id={`rename-key-${id}`}
            value={key}
            ref={inputRef}
            disabled={!w.editable}
            readOnly={busy}
            className="font-mono"
            onChange={(e) => {
              setKey(e.target.value);
              setPlan(null);
              setError(null);
            }}
          />
        </Field>
        <p className="text-xs text-muted-foreground">Expressions and other workflows that name the old key are not changed.</p>
        {d ? (
          <div role="status" data-testid="rename-plan" className="space-y-1 text-xs">
            <p className="font-medium">{renameHeadline(d.total, d.kept.length > 0)}</p>
            {d.rewritten.length > 0 && <p>{d.rewritten.join(", ")}.</p>}
            {d.kept.length > 0 && <p className="text-muted-foreground">Left on the old key because another version still uses it: {d.kept.join(", ")}.</p>}
            <Button ref={confirmRef} type="submit" size="sm" disabled={busy}>
              Change key to {plan?.key}
            </Button>
          </div>
        ) : (
          <Button type="submit" size="sm" variant="outline" disabled={!w.editable || busy || key === current || problem !== null}>
            Check
          </Button>
        )}
      </form>
    </details>
  );
}
