"use client";

// Save on change for an edit form (Track R Task 58): wires `createAutosave` to React Hook Form. The host passes the row form PATCH as `save`
// (validate first and throw `AutosaveSkipped` when the form has errors) and sets the answer's values in `apply`, returning what the form
// holds. Nothing else is ever called: no submit, start or transition.
import * as React from "react";
import type { UseFormReturn } from "react-hook-form";
import { createAutosave } from "./autosave";
import type { FormValues } from "./types";

/** Thrown by a host's `save` when the form is not valid yet: not an error to show, the next change tries again. */
export class AutosaveSkipped extends Error {
  constructor() {
    super("The form is not valid yet");
  }
}

export function useAutosave<R>({
  form,
  enabled,
  save,
  apply,
  onSaved,
  onBusy,
  onError,
}: {
  form: UseFormReturn<FormValues>;
  enabled: boolean;
  save: (values: FormValues) => Promise<R>;
  /** Sets the answer's values (recomputed columns, server-only computed values) in the form; returns the values the form then holds. */
  apply: (answer: R, sent: FormValues) => FormValues | void;
  /** Called with EVERY successful answer, also one `apply` does not get (the user typed since): record the row version here. */
  onSaved?: (answer: R) => void;
  /** True while a save is out, false once it has answered. */
  onBusy?: (busy: boolean) => void;
  onError?: (error: unknown) => void;
}): { flush: () => void } {
  const latest = React.useRef({ save, apply, onSaved, onBusy, onError });
  React.useEffect(() => {
    latest.current = { save, apply, onSaved, onBusy, onError };
  });
  const controller = React.useRef<ReturnType<typeof createAutosave<FormValues, R>> | null>(null);
  React.useEffect(() => {
    if (!enabled) return;
    const a = createAutosave<FormValues, R>({
      save: (v) => latest.current.save(v),
      apply: (r, s) => latest.current.apply(r, s),
      onSaved: (r) => latest.current.onSaved?.(r),
      onBusy: (b) => latest.current.onBusy?.(b),
      onError: (e) => {
        if (!(e instanceof AutosaveSkipped)) latest.current.onError?.(e);
      },
      initial: form.getValues(),
    });
    controller.current = a;
    const sub = form.watch(() => a.change(form.getValues()));
    // the tab is closing or hidden: send what is unsaved now (best effort; the answer is ignored)
    const leave = (): void => a.flush();
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      sub.unsubscribe();
      controller.current = null;
      a.dispose(); // unmount: a pending edit is sent, not dropped
    };
  }, [enabled, form]);
  return { flush: React.useCallback(() => controller.current?.flush(), []) };
}
