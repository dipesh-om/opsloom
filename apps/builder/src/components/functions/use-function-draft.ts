"use client";

// The editor's draft: code, schemas and test cases, saved through `createAutosave` (800 ms debounce) with
// `PUT /v1/function-versions/:id`. Same rules as the form builder's draft: last edit wins, a failed save keeps the
// draft dirty and visible, an unsaved draft is held above unmounts, edits are ignored while an operation (test,
// run, publish) is pending, a version that is no longer a draft shows what the server holds, and the browser asks
// before leaving while the draft is dirty.
import * as React from "react";
import { toast } from "sonner";
import type { FunctionVersion } from "@wb/types";
import { createAutosave, type Autosave } from "@/lib/autosave";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { syncHeld } from "../workflow/held-drafts";
import { draftOf, type FnDraft } from "./draft";

export const AUTOSAVE_DEBOUNCE_MS = 800;

/** Drafts not yet saved, by version id (module level: survives the editor unmounting). */
const held = new Map<string, FnDraft>();

export type SaveState = { kind: "saved" } | { kind: "saving" } | { kind: "unsaved" } | { kind: "error"; message: string };

function makeDraftSaver(io: {
  put: (draft: FnDraft) => Promise<FunctionVersion>;
  onSaved: (dto: FunctionVersion) => void;
  onSettled: () => void;
  onFailed: (error: unknown) => void;
}): Autosave<FnDraft> {
  return createAutosave<FnDraft>(
    async (draft) => {
      // Every completed save updates what the server holds (the declarations follow it); the reported state is the newest's.
      io.onSaved(await io.put(draft));
    },
    { debounceMs: AUTOSAVE_DEBOUNCE_MS, onResult: (r) => (r.ok ? io.onSettled() : io.onFailed(r.error)) },
  );
}

/**
 * `locked`: an operation is running; edits are ignored until it settles. `onSaved` gets the server's version after
 * each completed save (must be stable, only calling state setters; the editor refetches the declarations when the schemas changed).
 */
export function useFunctionDraft(version: FunctionVersion, editable: boolean, locked: boolean, onSaved: (v: FunctionVersion) => void, invalidPending = false) {
  const platform = usePlatform();
  const id = version.id;
  const [draft, setDraft] = React.useState<FnDraft>(() => (editable ? held.get(id) : undefined) ?? draftOf(version));
  const [state, setState] = React.useState<SaveState>(() => (editable && held.has(id) ? { kind: "unsaved" } : { kind: "saved" }));
  const latest = React.useRef(draft);

  const [autosave] = React.useState(() =>
    makeDraftSaver({
      put: (d) => platform.put<FunctionVersion>(`/v1/function-versions/${id}`, d),
      onSaved, // the first render's callback: it must only call stable setters
      onSettled: () => {
        held.delete(id);
        setState({ kind: "saved" });
      },
      onFailed: (error) => setState({ kind: "error", message: describeError(error).title }),
    }),
  );

  // An unsaved draft that mounts (restored from the held map) is saved again right away.
  React.useEffect(() => {
    if (editable && held.has(id)) autosave.push(held.get(id)!);
    return () => {
      if (autosave.dirty()) void autosave.flush().catch(() => toast.error("Changes not saved", { description: "The draft is kept; reopen the function to retry." }));
    };
  }, [autosave, editable, id]);

  // The version became published (or otherwise not a draft): show what the server holds, not the local draft.
  const status = version.status;
  const serverDraft = React.useMemo(() => draftOf(version), [version]);
  const [seenStatus, setSeenStatus] = React.useState(status);
  if (seenStatus !== status) {
    setSeenStatus(status);
    if (status !== "draft") setState({ kind: "saved" });
  }
  React.useEffect(() => {
    if (status === "draft") return;
    latest.current = serverDraft;
    held.delete(id);
  }, [status, serverDraft, id]);

  const dirty = state.kind !== "saved" || (editable && invalidPending);
  React.useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const edit = React.useCallback(
    (fn: (d: FnDraft) => FnDraft): boolean => {
      if (!editable || locked) return false;
      const next = fn(latest.current);
      if (next === latest.current) return false;
      latest.current = next;
      setDraft(next);
      held.set(id, next);
      setState({ kind: "saving" });
      autosave.push(next);
      return true;
    },
    [autosave, editable, locked, id],
  );

  syncHeld(held, id, editable && state.kind !== "saved", draft);

  /** Saves now; resolves true when the newest edit is saved. */
  const flush = React.useCallback(async () => {
    try {
      await autosave.flush();
      return true;
    } catch (e) {
      setState({ kind: "error", message: describeError(e).title });
      return false;
    }
  }, [autosave]);

  return { draft: status === "draft" ? draft : serverDraft, edit, state, flush };
}
