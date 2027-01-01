"use client";

import * as React from "react";
import { AlertCircleIcon, Loader2Icon, RotateCwIcon, ShieldCheckIcon, ShieldIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { cn } from "@wb/ui/lib/utils";
import { verificationInputs } from "../../logic/evaluate";
import { fieldRules, type VerificationValue } from "../../logic/types";
import { useFormRuntime } from "../form-runtime";
import { asVerified, clockTime, formatMs, mappedValues, referencedFormKeys } from "../runtime";
import { readCls } from "./shared";
import type { FieldWidgetProps } from "../types";
import { formatDateTime } from "@wb/core/format";

/**
 * verification: a button that calls rules.operation with verificationInputs (rules.inputs rendered against the
 * overlaid form scope — exactly what the service re-renders on submit) and stores `{call_id, ok: true, at}`. On
 * success rules.map fills fields. FormRenderer clears the value when those inputs change afterwards.
 */
export function VerificationField({ field, value, onChange, error, mode, describedBy, id, scope, path }: FieldWidgetProps) {
  const rt = useFormRuntime();
  const rules = fieldRules(field);
  const verified = asVerified(value);
  const [state, setState] = React.useState<{ kind: "idle" | "verifying" | "failed"; message?: string; ms?: number }>({ kind: "idle" });
  const [lastMs, setLastMs] = React.useState<number | undefined>(undefined);
  const note = rt?.verifyNotes[path];

  if (mode === "read") {
    return verified ? (
      <p className={cn(readCls, "flex items-center gap-1.5 text-success-foreground")}>
        <ShieldCheckIcon className="size-3.5" />
        Verified{verified.at ? ` · ${formatDateTime(verified.at)}` : ""}
      </p>
    ) : (
      <p className={cn(readCls, "text-muted-foreground")}>Not verified</p>
    );
  }

  const needs = referencedFormKeys(rules.inputs ?? {});
  const rendered = verificationInputs(field, scope as Record<string, unknown>);
  const inputs = rendered && typeof rendered === "object" && !Array.isArray(rendered) ? (rendered as Record<string, unknown>) : {};
  const missing = needs.filter((k) => {
    const v = (scope as { form?: Record<string, unknown> })?.form?.[k];
    return v === null || v === undefined || v === "";
  });
  const canRun = !!rt && !!rules.operation && missing.length === 0 && !field.read_only && state.kind !== "verifying";

  async function verify() {
    if (!rt || !rules.operation) return;
    setState({ kind: "verifying" });
    rt.setVerifyNote(path, null);
    const res = await rt.execute({
      workspace_id: rt.workspaceId,
      operation: rules.operation,
      inputs,
      ...(rt.rowRef ? { row_ref: rt.rowRef } : {}),
      context: "verification",
    });
    setLastMs(res.duration_ms);
    if (!res.ok || !res.call_id) {
      const out = res.output as Record<string, unknown> | null;
      const reason = out && typeof out === "object" && typeof out.reason === "string" && out.reason ? out.reason : null;
      setState({ kind: "failed", message: reason ?? res.error ?? "Couldn't verify", ms: res.duration_ms });
      onChange(null);
      return;
    }
    rt.verifiedInputs.current.set(path, JSON.stringify(inputs));
    const set = mappedValues(rt.definition, res.output, { map: rules.map ?? {} }, { values: rt.form.getValues(), root: rt.root });
    for (const [k, v] of Object.entries(set)) rt.form.setValue(k, v, { shouldDirty: true, shouldValidate: rt.form.formState.isSubmitted });
    onChange({ call_id: res.call_id, ok: true, at: new Date().toISOString() } satisfies VerificationValue);
    setState({ kind: "idle" });
  }

  const label = rules.button_label || "Verify";
  const labels = (keys: string[]) => {
    const byKey = new Map((rt?.definition.sections ?? []).flatMap((s) => s.fields ?? []).map((f) => [f.key, f.label || f.key]));
    return keys.map((k) => byKey.get(k) ?? k).join(", ");
  };

  let icon: React.ReactNode;
  let text: React.ReactNode;
  let tone = "";
  if (state.kind === "verifying") {
    icon = <Loader2Icon className="size-4 animate-spin text-primary" />;
    text = "Verifying…";
  } else if (verified) {
    icon = <ShieldCheckIcon className="size-4 text-success" />;
    tone = "border-success/30 bg-success-subtle";
    text = (
      <span>
        <span className="font-medium text-success-foreground">Verified</span>
        <span className="text-muted-foreground">
          {verified.at ? ` at ${clockTime(verified.at)}` : ""}
          {lastMs !== undefined ? ` · ${formatMs(lastMs)}` : ""}
        </span>
      </span>
    );
  } else if (state.kind === "failed") {
    icon = <AlertCircleIcon className="size-4 text-destructive" />;
    tone = "border-destructive/30 bg-destructive/5";
    text = (
      <span>
        <span className="font-medium text-destructive">{state.message}</span>
        {state.ms !== undefined && <span className="text-muted-foreground"> · {formatMs(state.ms)}</span>}
      </span>
    );
  } else {
    icon = <ShieldIcon className="size-4 text-muted-foreground" />;
    text = (
      <span className="text-muted-foreground">
        {note ?? (missing.length ? `Fill ${labels(missing)} to verify` : "Not verified yet")}
      </span>
    );
  }

  return (
    <div
      className={cn("flex min-h-8 items-center gap-2.5 rounded-md border px-2.5 py-1", tone, error && !verified && "border-destructive/60")}
      data-verification={field.key}
      data-state={state.kind === "verifying" ? "verifying" : verified ? "verified" : state.kind === "failed" ? "failed" : "idle"}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate text-sm" role="status" aria-live="polite">
        {text}
      </span>
      <Button
        id={id}
        type="button"
        size="sm"
        variant={verified ? "ghost" : "outline"}
        disabled={!canRun}
        onClick={() => void verify()}
        aria-invalid={!!error && !verified}
        aria-describedby={describedBy}
      >
        {verified || state.kind === "failed" ? <RotateCwIcon /> : null}
        {verified ? "Re-verify" : state.kind === "failed" ? "Try again" : label}
      </Button>
    </div>
  );
}
