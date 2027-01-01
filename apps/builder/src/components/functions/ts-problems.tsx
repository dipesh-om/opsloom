"use client";

import { CircleAlertIcon, CircleCheckIcon, Loader2Icon, TriangleAlertIcon } from "lucide-react";
import type { TsProblem } from "./ts-problems-model";

/**
 * The TypeScript problems of the code (Monaco markers, as the seam computes them). `null` = not checked yet: the
 * generated types are loading or a check is pending, which must not read as "No problems". Messages are plain text.
 */
export function TsProblems({ problems }: { problems: TsProblem[] | null }) {
  if (problems === null) {
    return (
      <section data-testid="ts-problems" data-state="checking" className="flex items-center gap-1.5 rounded-md border p-3 text-xs text-muted-foreground" aria-live="polite">
        <Loader2Icon className="size-3.5 animate-spin" />
        Checking types…
      </section>
    );
  }
  if (problems.length === 0) {
    return (
      <section data-testid="ts-problems" data-state="ok" className="flex items-center gap-1.5 rounded-md border p-3 text-xs text-success-foreground" aria-live="polite">
        <CircleCheckIcon className="size-3.5" />
        No problems
      </section>
    );
  }
  return (
    <section data-testid="ts-problems" data-state="problems" className="rounded-md border p-3 text-xs" aria-live="polite">
      <h3 className="mb-1.5 flex items-center gap-1.5 font-medium text-destructive">
        <CircleAlertIcon className="size-3.5" />
        {problems.length === 1 ? "1 problem" : `${problems.length} problems`}
      </h3>
      <ul className="space-y-1">
        {problems.map((p, i) => (
          <li key={`${p.startLine}:${p.startColumn}:${p.code}:${i}`} data-testid="ts-problem" className="flex gap-2">
            {p.severity === "error" ? <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-destructive" /> : <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />}
            <code className="shrink-0 font-mono text-muted-foreground">
              {p.startLine}:{p.startColumn}
            </code>
            <span className="whitespace-pre-wrap">{p.message}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
