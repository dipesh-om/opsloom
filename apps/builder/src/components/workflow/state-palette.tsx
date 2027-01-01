"use client";

import type { StateKind } from "@wb/types";
import { eyebrowClass } from "@wb/ui/lib/typography";
import { cn } from "@wb/ui/lib/utils";
import { KIND_LABEL, stateDotColor } from "./node-look";

/** The drag payload type a palette item sets and the canvas reads. */
export const STATE_KIND_MIME = "application/x-wb-state-kind";

const KINDS: readonly StateKind[] = ["initial", "normal", "final", "error"];
/** True for the four kinds the palette offers; a drop payload is checked with it. */
export function isStateKind(v: string): v is StateKind {
  return (KINDS as readonly string[]).includes(v);
}
const HINT: Record<StateKind, string> = {
  initial: "Where a record begins",
  normal: "A stage in between",
  final: "Where it ends well",
  error: "Where it ends badly",
};

/** The add-a-state palette: one item per kind (the builder renders it only on an editable version). A click adds at the next free spot; a drag adds where it is dropped. */
export function StatePalette({ hasStart = false, onAdd }: { hasStart?: boolean; onAdd: (kind: StateKind) => void }) {
  return (
    <div className="flex flex-col gap-2" data-testid="state-palette">
      <h2 className={cn("px-1", eyebrowClass)}>Add a state</h2>
        <ul className="flex flex-col gap-1.5">
          {KINDS.map((kind) => (
            <li key={kind}>
              <button
                type="button"
                draggable={!(kind === "initial" && hasStart)}
                disabled={kind === "initial" && hasStart}
                data-testid={`palette-state-${kind}`}
                onClick={() => onAdd(kind)}
                onDragStart={(e) => {
                  e.dataTransfer.setData(STATE_KIND_MIME, kind);
                  e.dataTransfer.effectAllowed = "copy";
                }}
                className="flex w-full cursor-grab items-center disabled:cursor-not-allowed disabled:opacity-60 gap-2 rounded-md border bg-card px-2.5 py-2 text-left text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none active:cursor-grabbing pointer-coarse:min-h-11"
              >
                <span aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ background: stateDotColor(kind, null) }} />
                <span className="min-w-0">
                  <span className="block font-medium">{KIND_LABEL[kind]}</span>
                  <span className="block text-xs text-muted-foreground">{kind === "initial" && hasStart ? "This workflow already has one" : HINT[kind]}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
    </div>
  );
}
