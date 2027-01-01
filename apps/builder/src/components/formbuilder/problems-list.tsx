"use client";

import { CircleAlertIcon, CircleCheckIcon } from "lucide-react";
import type { FormDefinition } from "@wb/types";
import { problemFieldKey, problemsSummary, type Problem } from "./problems";

/** The result of Check or of a refused publish: "No problems", or each problem with its path (a click selects the field). */
export function ProblemsList({ problems, definition, onSelect }: { problems: Problem[]; definition: FormDefinition; onSelect: (fieldKey: string) => void }) {
  const ok = problems.length === 0;
  return (
    <section data-testid="problems" className="rounded-md border p-3 text-sm" aria-live="polite">
      <h3 className={ok ? "flex items-center gap-1.5 font-medium text-success-foreground" : "flex items-center gap-1.5 font-medium text-destructive"}>
        {ok ? <CircleCheckIcon className="size-4" /> : <CircleAlertIcon className="size-4" />}
        {problemsSummary(problems)}
      </h3>
      {!ok && (
        <ul className="mt-2 space-y-1">
          {problems.map((p, i) => {
            const key = problemFieldKey(definition, p.path);
            return (
              <li key={`${p.path}-${i}`} data-testid="problem" className="flex gap-2 text-xs">
                <code className="shrink-0 font-mono text-muted-foreground">{p.path}</code>
                <span>{p.message}</span>
                {key && (
                  <button type="button" className="ml-auto shrink-0 text-primary underline-offset-2 hover:underline" onClick={() => onSelect(key)}>
                    Show field
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
