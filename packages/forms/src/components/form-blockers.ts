import * as React from "react";
import type { UseFormReturn } from "react-hook-form";
import type { FormErrors } from "../logic/types.ts";
import type { FormValues } from "./types.ts";

/** The message a field gives while its photos are uploading. */
export const UPLOADING_MESSAGE = "Photos are still uploading";

/**
 * Things a field knows that the values cannot say, which must stop a submit (photos still uploading). A field sets a
 * message under its path and clears it when it is done; the form's resolver adds the messages to its errors, so
 * `handleSubmit` does not run the host's submit. A host can also read `blocked()` to keep its Submit button off.
 */
export type FormBlockers = {
  set(path: string, message: string | null): void;
  /** `{ path: message }` of everything blocking now. */
  errors(): FormErrors;
  blocked(): boolean;
  subscribe(fn: () => void): () => void;
};

export function createFormBlockers(): FormBlockers {
  let messages: FormErrors = {};
  const subs = new Set<() => void>();
  return {
    set(path, message) {
      if ((messages[path] ?? null) === message) return;
      const next = { ...messages };
      if (message === null) delete next[path];
      else next[path] = message;
      messages = next;
      subs.forEach((f) => f());
    },
    errors: () => messages,
    blocked: () => Object.keys(messages).length > 0,
    subscribe(fn) {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
  };
}

const byForm = new WeakMap<object, FormBlockers>();

/** Ties a blockers store to a form (`useDefinitionForm` does this), so the renderer's fields and the host find it. */
export function attachBlockers(form: UseFormReturn<FormValues>, blockers: FormBlockers): void {
  byForm.set(form, blockers);
}

export function blockersOf(form: UseFormReturn<FormValues>): FormBlockers | undefined {
  return byForm.get(form);
}

/** True while a field of the form blocks submit (photos uploading). For the host's Submit button. */
export function useFormBlocked(form: UseFormReturn<FormValues>): boolean {
  const b = blockersOf(form);
  return React.useSyncExternalStore(
    (fn) => (b ? b.subscribe(fn) : () => undefined),
    () => b?.blocked() ?? false,
    () => false,
  );
}
