"use client";

import type { FunctionDetailDTO } from "@wb/types";
import { eyebrowClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";

const KIND: Record<FunctionDetailDTO["usedBy"][number]["kind"], string> = {
  form: "Form",
  transition: "Transition",
  emitter: "Emitter",
  sync: "Sync",
};

/**
 * Where the function is referenced (`FunctionDetailDTO.usedBy`).
 * OPEN INTERFACE QUESTION: a transition entry carries the transition's name and its workflow *version* id, not the
 * workflow's name, so the list shows the transition name (and the kind); it can't link to the workflow.
 */
export function UsedBy({ usedBy }: { usedBy: FunctionDetailDTO["usedBy"] }) {
  if (usedBy.length === 0) return <p className="text-sm text-muted-foreground" data-testid="used-by">Not used anywhere yet.</p>;
  return (
    <ul className="divide-y rounded-md border" data-testid="used-by">
      {usedBy.map((u) => (
        <li key={`${u.kind}:${u.id}`} data-testid="used-by-item" className="flex items-center gap-3 px-3 py-2 text-sm">
          <span className={cn(eyebrowClass, "w-24")}>{KIND[u.kind]}</span>
          <span className="font-medium">{u.name}</span>
        </li>
      ))}
    </ul>
  );
}
