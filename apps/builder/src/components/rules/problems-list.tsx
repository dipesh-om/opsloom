"use client";

import { CircleAlertIcon, CircleCheckIcon, TriangleAlertIcon } from "lucide-react";
import type { Problem } from "@wb/types";

/** The rule's problems: errors block publish, warnings do not. `path` is a JSON pointer into the definition. */
export function ProblemsList({ problems }: { problems: Problem[] }) {
  if (problems.length === 0) {
    return (
      <section data-testid="rule-problems" data-state="ok" className="flex items-center gap-1.5 rounded-md border p-3 text-xs text-success-foreground" aria-live="polite">
        <CircleCheckIcon className="size-3.5" />
        No problems
      </section>
    );
  }
  const errors = problems.filter((p) => p.level === "error").length;
  return (
    <section data-testid="rule-problems" data-state="problems" className="rounded-md border p-3 text-xs" aria-live="polite">
      <h3 className={errors > 0 ? "mb-1.5 flex items-center gap-1.5 font-medium text-destructive" : "mb-1.5 flex items-center gap-1.5 font-medium text-warning-foreground"}>
        {errors > 0 ? <CircleAlertIcon className="size-3.5" /> : <TriangleAlertIcon className="size-3.5" />}
        {problems.length === 1 ? "1 problem" : `${problems.length} problems`}
      </h3>
      <ul className="space-y-1">
        {problems.map((p, i) => (
          <li key={`${p.code}:${p.path ?? ""}:${i}`} data-testid="rule-problem" data-level={p.level} className="flex gap-2">
            {p.level === "error" ? <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-destructive" /> : <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />}
            <span className="whitespace-pre-wrap">{p.message}</span>
            {p.path ? <code className="ml-auto shrink-0 font-mono text-muted-foreground">{p.path}</code> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
