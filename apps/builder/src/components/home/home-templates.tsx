"use client";

import * as React from "react";
import { PlusIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { HomeBlock } from "./home-block";
import type { HomeShape } from "./home-shape";
import type { HomeData } from "./use-home-data";
import { useRememberShape } from "./use-home-shape";
import { useWorkspace } from "@/lib/workspace";

/**
 * On phones (below 640 px) one row, 5.5rem tall, however many templates there are: the cards scroll sideways instead of wrapping (no scroll snapping: it would undo the scroll that brings a focused card into view), so the block draws
 * the same height as the placeholder. The scrollbar is hidden (it would add height), so a focused card scrolls itself into view (the ring is padded in).
 * From 640 px up the cards wrap in a grid (a mouse has no way to reach a card past the edge): one row, as tall as the placeholder, holds 2 cards at
 * 640 px and 4 from 1024 px; each further row adds its own height.
 * A card per workflow template, opening the new-from-template dialog with it chosen, and always the New workflow card (with no templates it is the only one). Not drawn without the right to create workflows.
 */
/** A card partly past the edge of the row comes fully into view when it takes focus, or its ring would be cut off. */
const reveal = (e: React.FocusEvent<HTMLElement>) => e.currentTarget.scrollIntoView({ inline: "nearest", block: "nearest" });

const LIST = "-mx-1 flex scroll-px-1 gap-3 overflow-x-auto px-1 py-1 -my-1 [scrollbar-width:none] sm:mx-0 sm:my-0 sm:grid sm:grid-cols-2 sm:overflow-visible sm:p-0 lg:grid-cols-4 [&::-webkit-scrollbar]:hidden";

export function HomeTemplates({ data, shape, onPick, onNew }: { data: HomeData; shape: HomeShape | null; onPick: (templateId: string) => void; onNew: () => void }) {
  const { base } = useWorkspace();
  const list = data.templates.data ?? [];
  // the cards of the last load of this workspace are what is reserved now (one, the lone New workflow card, on the first), and this load's are remembered
  useRememberShape(base.split("/").pop() ?? "", data.canCreate && !data.templates.isPending && !data.templates.isError, { cards: list.length + 1 });
  if (!data.canCreate) return null;
  const cards = shape?.cards ?? 1;
  // the same list markup with empty cards: it wraps into as many rows as the real one will, at any width
  const placeholder = (
    <ul aria-hidden className={LIST}>
      {Array.from({ length: cards }, (_, i) => (
        <li key={i} className={cards === 1 ? "min-w-0 flex-1 sm:max-w-sm" : "w-56 shrink-0 sm:w-auto"}>
          <Skeleton className="h-[5.5rem] w-full" />
        </li>
      ))}
    </ul>
  );
  return (
    <HomeBlock id="templates" title="Start from a template" query={data.templates} placeholder={placeholder} noun="templates">
      <ul className={LIST}>
        {list.map((t) => (
          <li key={t.id} className="w-56 shrink-0 sm:w-auto">
            <button type="button" onClick={() => onPick(t.id)} onFocus={reveal} className="block h-[5.5rem] w-full overflow-hidden rounded-lg border bg-card p-4 text-left outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring">
              <span className="block truncate text-sm font-medium">{t.name}</span>
              {t.description && <span className="line-clamp-2 text-xs text-muted-foreground">{t.description}</span>}
            </button>
          </li>
        ))}
        <li className={list.length === 0 ? "min-w-0 flex-1 sm:max-w-sm" : "w-56 shrink-0 sm:w-auto"}>
          <Button variant="outline" onFocus={reveal} className="h-[5.5rem] w-full flex-col items-start justify-center gap-0.5 p-4 text-left" onClick={onNew}>
            <span className="flex items-center gap-2 text-sm font-medium">
              <PlusIcon />
              New workflow
            </span>
            <span aria-hidden className="text-xs font-normal text-muted-foreground">Start from a blank workflow</span>
          </Button>
        </li>
      </ul>
    </HomeBlock>
  );
}
