"use client";

import { AlertTriangleIcon, CheckIcon, CircleDashedIcon, XIcon } from "lucide-react";
import { Checkbox } from "@wb/ui/components/checkbox";
import { findingsOf, type ActionView } from "./action-outcome";
import type { ChecklistItem } from "./checklist";

export const STATUS_TEXT: Record<ChecklistItem["status"], string> = { passed: "Passed", failed: "Failed", warned: "Warning", skipped: "Skipped", queued: "Queued" };

export function StatusIcon({ status }: { status: ChecklistItem["status"] }) {
  const cls = "size-4 shrink-0";
  switch (status) {
    case "passed":
      return <CheckIcon className={`${cls} text-success`} aria-hidden />;
    case "failed":
      return <XIcon className={`${cls} text-destructive`} aria-hidden />;
    case "warned":
      return <AlertTriangleIcon className={`${cls} text-warning`} aria-hidden />;
    default:
      return <CircleDashedIcon className={`${cls} text-muted-foreground`} aria-hidden />;
  }
}

function Findings({ status, lines }: { status: "failed" | "warned"; lines: { text: string; key?: string }[] }) {
  return (
    <ul className="space-y-1.5">
      {lines.map((l, i) => (
        <li key={`${i}-${l.text}`} data-status={status} className="flex items-start gap-2 text-sm">
          <StatusIcon status={status} />
          <span className="sr-only">{STATUS_TEXT[status]}: </span>
          <span>
            {l.text}
            {l.key && <span className="ml-1 font-mono text-xs text-muted-foreground">{l.key}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * What the server's last refusal asks of the person (spec 2a): nothing until a press is refused. Each warning and failure
 * carries `data-status` like the checklist items do; the container is an alert so a screen reader announces the refusal.
 */
export function ActionProblems({ view, onReview, serverMessage }: { view: ActionView; onReview: (checked: boolean) => void; serverMessage?: string }) {
  const { problem } = view;
  if (problem.kind === "none") return null;
  if (problem.kind === "form") {
    return serverMessage ? (
      <div role="alert" className="rounded-md border border-destructive/50 bg-destructive/5 p-2 text-sm text-destructive">
        {serverMessage}
      </div>
    ) : null;
  }
  return (
    <div className="space-y-2">
      <div role="alert" className="space-y-2">
        {findingsOf(problem).map((f) => (
          <Findings key={f.status} status={f.status} lines={f.lines} />
        ))}
        {problem.kind === "row_changed" && <p className="rounded-md border p-2 text-sm">This record changed while you were working. Check it and press again.</p>}
        {problem.kind === "error" && <p className="rounded-md border border-destructive/50 bg-destructive/5 p-2 text-sm text-destructive">{problem.message}</p>}
      </div>
      {problem.kind === "warnings" && (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={view.reviewed} onCheckedChange={(v) => onReview(v === true)} aria-label="I have reviewed the warnings" />
          I have reviewed the warnings
        </label>
      )}
    </div>
  );
}
