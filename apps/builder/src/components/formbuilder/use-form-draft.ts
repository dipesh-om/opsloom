"use client";

// The editor's draft: the definition being edited, saved through `createAutosave` (800 ms debounce) with
// `PUT /v1/form-versions/:id`. Last edit wins (a slow earlier save never shows as saved); a failed save keeps the
// draft dirty and visible; a draft that is not saved is held above unmounts and restored on return; the browser
// asks before leaving while it is dirty.
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { FormDefinition, FormVersionDTO } from "@wb/types";
import { createAutosave, type Autosave } from "@/lib/autosave";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { syncHeld } from "../workflow/held-drafts";

export const AUTOSAVE_DEBOUNCE_MS = 800;

/** Drafts not yet saved, by version id (module level: survives the editor unmounting). */
const held = new Map<string, FormDefinition>();

export type SaveState = { kind: "saved" } | { kind: "saving" } | { kind: "unsaved" } | { kind: "error"; message: string };

/** The autosave of one draft version. Only the newest generation updates the cache: an older result must not look like the saved state. */
function makeDraftSaver(io: {
  put: (def: FormDefinition) => Promise<FormVersionDTO>;
  cache: (dto: FormVersionDTO) => void;
  onSaved: () => void;
  onFailed: (error: unknown) => void;
}): Autosave<FormDefinition> {
  const saver: Autosave<FormDefinition> = createAutosave<FormDefinition>(
    async (def, generation) => {
      const dto = await io.put(def);
      if (generation === saver.generation()) io.cache(dto);
    },
    { debounceMs: AUTOSAVE_DEBOUNCE_MS, onResult: (r) => (r.ok ? io.onSaved() : io.onFailed(r.error)) },
  );
  return saver;
}

/** `locked`: an operation (Check, Publish) is running; edits are ignored until it settles. */
export function useFormDraft(version: FormVersionDTO, editable: boolean, locked = false) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const id = version.id;
  const [definition, setDefinition] = React.useState<FormDefinition>(() => (editable ? held.get(id) : undefined) ?? version.definition);
  const [state, setState] = React.useState<SaveState>(() => (editable && held.has(id) ? { kind: "unsaved" } : { kind: "saved" }));
  const latest = React.useRef(definition);

  const [autosave] = React.useState(() =>
    makeDraftSaver({
      put: (def) => platform.put<FormVersionDTO>(`/v1/form-versions/${id}`, { definition: def }),
      cache: (dto) => queryClient.setQueryData(qk.formVersion(id), dto),
      onSaved: () => {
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
      // Leaving the editor: save what is pending now; a failure leaves the draft held.
      if (autosave.dirty()) void autosave.flush().catch(() => toast.error("Changes not saved", { description: "The draft is kept; reopen the form to retry." }));
    };
  }, [autosave, editable, id]);

  // The version became published (or otherwise not a draft): show what the server holds, not the local draft.
  const status = version.status;
  const serverDefinition = version.definition;
  const [seenStatus, setSeenStatus] = React.useState(status);
  if (seenStatus !== status) {
    setSeenStatus(status);
    if (status !== "draft") setState({ kind: "saved" });
  }
  React.useEffect(() => {
    if (status === "draft") return;
    latest.current = serverDefinition;
    held.delete(id);
  }, [status, serverDefinition, id]);

  const dirty = state.kind !== "saved";
  React.useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const edit = React.useCallback(
    (fn: (d: FormDefinition) => FormDefinition) => {
      if (!editable || locked) return;
      const next = fn(latest.current);
      if (next === latest.current) return;
      latest.current = next;
      setDefinition(next);
      held.set(id, next);
      setState({ kind: "saving" });
      autosave.push(next);
    },
    [autosave, editable, locked, id],
  );

  // Hold while unsaved, release once saved (every render outcome).
  syncHeld(held, id, editable && state.kind !== "saved", definition);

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

  /** The newest definition, including an edit made in the same tick. */
  const current = React.useCallback(() => latest.current, []);

  return { definition: status === "draft" ? definition : serverDefinition, edit, state, flush, current };
}
