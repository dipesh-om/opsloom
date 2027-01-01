"use client";

import { ArrowRightIcon } from "lucide-react";
import { cn } from "@wb/ui/lib/utils";
import { useBuilder } from "./context";
import { outlineGroups } from "./outline-groups";
import { stateDotColor } from "./node-look";
import { sectionTitleClass } from "@wb/ui/lib/typography";

/**
 * "States & transitions": every state and transition as a button. It is the keyboard and screen-reader way to select
 * one (the canvas nodes are pointer-first), and the only place a transition from anywhere appears.
 */
export function Outline() {
  const b = useBuilder();
  const groups = outlineGroups(b.graph.states, b.graph.transitions);
  const nameOf = (key: string) => b.graph.states.find((s) => s.key === key)?.name ?? key;
  const isSel = (kind: "state" | "transition", id: string) => b.selection?.kind === kind && b.selection.id === id;
  if (groups.length === 0) return null;
  return (
    <nav aria-label="States and transitions" data-testid="outline" className="mb-4 border-b pb-3">
      <h2 className={cn(sectionTitleClass, "mb-1")}>States &amp; transitions</h2>
      <ul className="max-h-56 space-y-1 overflow-y-auto">
        {groups.map((g) => (
          <li key={g.state?.id ?? "anywhere"}>
            {g.state ? (
              <button
                type="button"
                data-testid={`outline-state-${g.state.key}`}
                aria-current={isSel("state", g.state.id) ? "true" : undefined}
                onClick={() => b.select({ kind: "state", id: g.state!.id })}
                className={cn("flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left text-sm font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring", isSel("state", g.state.id) && "bg-muted")}
              >
                <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ background: stateDotColor(g.state.kind, g.state.color) }} />
                {g.state.name}
              </button>
            ) : (
              <p className="px-2 py-1 text-sm font-medium">Any state or no source</p>
            )}
            {g.transitions.length > 0 && (
              <ul className="ml-3 border-l pl-2">
                {g.transitions.map((t) => (
                  <li key={t.id}>
                    <button
                      type="button"
                      data-testid={`outline-transition-${t.key}`}
                      aria-current={isSel("transition", t.id) ? "true" : undefined}
                      onClick={() => b.select({ kind: "transition", id: t.id })}
                      className={cn("flex w-full items-center gap-1 rounded-sm px-2 py-1 text-left text-xs hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring", isSel("transition", t.id) && "bg-muted")}
                    >
                      <ArrowRightIcon className="size-3 shrink-0" aria-hidden />
                      <span className="truncate">
                        {t.name} <span className="text-muted-foreground">to {nameOf(t.toStateKey)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </nav>
  );
}
