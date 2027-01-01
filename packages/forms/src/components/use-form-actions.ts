"use client";

// Form actions runner (spec §2.13.6): calls an operation while the form is filled and maps its output into
// fields. Triggers: on_change (debounced 400 ms, only when a watched value really changed), on_load (once),
// button (run(id)). `when` gates every run; inputs are rendered against the overlaid form scope (computed
// and read-only values applied), the same scope the server uses. Mapped values skip read-only fields.
import * as React from "react";
import { useWatch, type UseFormReturn } from "react-hook-form";
import { browserPasses as passes } from "../logic/evaluate";
import { formScope } from "../logic/evaluate";
import type { FormAction, FormDefinition, FormRoot } from "../logic/types";
import type { ExecuteFn, RowRef } from "./integrations";
import { ACTION_DEBOUNCE_MS, isOnLoad, mappedValues, onChangeKeys, renderCallInputs } from "./runtime";
import type { FormValues } from "./types";

export type ActionStatus = {
  state: "idle" | "running" | "ok" | "error";
  message?: string;
  at?: number;
  duration_ms?: number;
};

export type FormActionsApi = {
  actions: FormAction[];
  status: Record<string, ActionStatus>;
  /** The last successful output of each action, by action id. Panels read this; it never reaches the form values. */
  results: Record<string, unknown>;
  /** Runs an action now (button trigger). Resolves when done. */
  run: (id: string) => Promise<void>;
  /** The status line to show under a field: the latest non-idle status of the actions watching it. */
  statusForField: (key: string) => { action: FormAction; status: ActionStatus } | null;
};

function label(keys: string[], def: FormDefinition): string {
  const byKey = new Map((def.sections ?? []).flatMap((s) => s.fields ?? []).map((f) => [f.key, f.label || f.key]));
  const names = keys.map((k) => (byKey.get(k) ?? k).toLowerCase());
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function useFormActions(
  definition: FormDefinition,
  form: UseFormReturn<FormValues>,
  root: FormRoot,
  options: { execute: ExecuteFn; workspaceId: string; rowRef?: RowRef | null; enabled?: boolean },
): FormActionsApi {
  const enabled = options.enabled !== false;
  const actions = React.useMemo(() => (enabled ? (definition.actions ?? []) : []), [definition.actions, enabled]);
  const [status, setStatus] = React.useState<Record<string, ActionStatus>>({});
  const [results, setResults] = React.useState<Record<string, unknown>>({});

  // Latest inputs for async callbacks (no stale closures, no effect churn).
  const current = { definition, root, form, execute: options.execute, workspaceId: options.workspaceId, rowRef: options.rowRef ?? null };
  const latest = React.useRef(current);
  React.useEffect(() => {
    latest.current = current;
  });
  const seq = React.useRef<Record<string, number>>({});
  // Watched-values signature right after an action's own map wrote the form: that change mustn't re-fire it.
  const selfSig = React.useRef<Record<string, string>>({});
  const alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = React.useCallback(async (id: string) => {
    const { definition: def, root: rt, form: f, execute, workspaceId, rowRef } = latest.current;
    const action = (def.actions ?? []).find((a) => a.id === id);
    if (!action) return;
    const values = f.getValues();
    const { scope } = formScope(def, values, rt);
    if (action.when !== undefined && action.when !== null && !passes(action.when, scope)) return;
    const n = (seq.current[id] = (seq.current[id] ?? 0) + 1);
    setStatus((s) => ({ ...s, [id]: { state: "running", message: "Fetching…" } }));
    const inputs = renderCallInputs(action.inputs ?? {}, scope);
    const res = await execute({
      workspace_id: workspaceId,
      operation: action.operation,
      inputs,
      ...(rowRef ? { row_ref: rowRef } : {}),
      context: "form_action",
    });
    if (!alive.current || seq.current[id] !== n) return; // unmounted, or a newer run superseded this one
    if (!res.ok) {
      setStatus((s) => ({
        ...s,
        [id]:
          action.on_error === "ignore"
            ? { state: "idle" }
            : { state: "error", message: res.error || "The lookup failed", at: Date.now(), duration_ms: res.duration_ms },
      }));
      return;
    }
    setResults((r) => ({ ...r, [id]: res.output }));
    const now = f.getValues();
    const set = mappedValues(def, res.output, action, { values: now, root: rt });
    const submitted = f.formState.isSubmitted;
    for (const [key, value] of Object.entries(set)) {
      f.setValue(key, value, { shouldDirty: true, shouldTouch: true, shouldValidate: submitted });
      if (!submitted) f.clearErrors(key);
    }
    const watchedKeys = onChangeKeys(action);
    if (watchedKeys.length && Object.keys(set).some((k) => watchedKeys.includes(k))) {
      const after = f.getValues();
      selfSig.current[id] = JSON.stringify(watchedKeys.map((k) => after[k] ?? null));
    }
    const keys = Object.keys(set);
    setStatus((s) => ({
      ...s,
      [id]: {
        state: "ok",
        message: keys.length ? `Filled ${label(keys, def)}` : action.label ? `${action.label}: done` : "Done",
        at: Date.now(),
        duration_ms: res.duration_ms,
      },
    }));
  }, []);

  // ---- on_load: once per mount ----------------------------------------------------------------------------
  const loaded = React.useRef(false);
  React.useEffect(() => {
    if (loaded.current || actions.length === 0) return;
    loaded.current = true;
    for (const a of actions) if (isOnLoad(a)) void run(a.id);
  }, [actions, run]);

  // ---- on_change: debounced, only on real changes of the watched values ---------------------------------
  const watched = useWatch({ control: form.control }) as FormValues | undefined;
  const signatures = React.useMemo(() => {
    const out: Record<string, string> = {};
    const values = (watched ?? {}) as FormValues;
    for (const a of actions) {
      const keys = onChangeKeys(a);
      if (!keys.length) continue;
      out[a.id] = JSON.stringify(keys.map((k) => values[k] ?? null));
    }
    return out;
  }, [actions, watched]);
  const lastSig = React.useRef<Record<string, string> | null>(null);
  const timers = React.useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  React.useEffect(() => {
    const prev = lastSig.current;
    lastSig.current = signatures;
    if (!prev) return; // first render: remember the starting values, don't fire
    for (const [id, sig] of Object.entries(signatures)) {
      if (prev[id] === sig) continue;
      if (selfSig.current[id] === sig) {
        delete selfSig.current[id]; // our own map wrote a watched field: don't loop
        continue;
      }
      delete selfSig.current[id];
      clearTimeout(timers.current[id]);
      // Invalidate an in-flight run for the old values right away.
      seq.current[id] = (seq.current[id] ?? 0) + 1;
      setStatus((s) => (s[id] && s[id].state !== "idle" ? { ...s, [id]: { state: "idle" } } : s));
      timers.current[id] = setTimeout(() => void run(id), ACTION_DEBOUNCE_MS);
    }
  }, [signatures, run]);
  React.useEffect(() => {
    const t = timers.current;
    return () => Object.values(t).forEach(clearTimeout);
  }, []);

  const statusForField = React.useCallback(
    (key: string) => {
      let best: { action: FormAction; status: ActionStatus } | null = null;
      for (const a of actions) {
        if (!onChangeKeys(a).includes(key)) continue;
        const st = status[a.id];
        if (!st || st.state === "idle") continue;
        if (!best || (st.at ?? Infinity) >= (best.status.at ?? 0)) best = { action: a, status: st };
      }
      return best;
    },
    [actions, status],
  );

  return { actions, status, results, run, statusForField };
}
