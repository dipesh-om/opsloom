"use client";

import * as React from "react";
import type { StateDTO } from "@wb/types";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { failText } from "./fail-text";
import { useGraphWrite } from "./transition-inspector/shared";

/**
 * The state's display name (plain text): shown on the canvas, in lists and on the run timeline. The key (Advanced: change the key) is separate and does not change.
 * Saves on blur or Enter (focus stays); Escape reverts; an empty name is refused here and the saved name comes back.
 */
export function StateName({ state }: { state: StateDTO }) {
  const w = useGraphWrite();
  const [error, setError] = React.useState<string | null>(null);
  const [text, setText] = React.useState(state.name);
  const [seen, setSeen] = React.useState(state.name);
  const saving = React.useRef(false);
  // the saved name changed underneath (a save landed, another tab): show it
  if (seen !== state.name) {
    setSeen(state.name);
    setText(state.name);
  }
  // Every path keeps focus where it is: a refused or failed value is put back in place, not by remounting the input.
  const commit = async (leaving = false) => {
    const name = text.trim();
    if (name === state.name) {
      setText(state.name);
      setError(null);
      return;
    }
    if (name === "") {
      // announced once (role=alert), then gone as soon as the user edits or leaves: the old name is back, so the message must not outlive that
      setError(leaving ? null : "A state needs a name.");
      setText(state.name);
      return;
    }
    if (saving.current) return;
    saving.current = true;
    setError(null);
    try {
      await w.platform.patch(`/v1/states/${state.id}`, { name });
      await w.saved();
    } catch (e) {
      w.onFailure(e);
      setError(failText(e));
      setText(state.name);
    } finally {
      saving.current = false;
    }
  };
  const id = `state-name-${state.id}`;
  return (
    <section className="space-y-1" data-testid="state-name">
      <Label htmlFor={id} className="text-sm font-medium">
        Name
      </Label>
      <Input
        id={id}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
        }}
        onBlur={() => void commit(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void commit();
          if (e.key === "Escape") {
            setText(state.name);
            setError(null);
          }
        }}
        disabled={!w.editable}
        maxLength={120}
        autoComplete="off"
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
      />
      {error && (
        <p id={`${id}-error`} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
