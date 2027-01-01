"use client";

import * as React from "react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { Columns3Icon, GripVerticalIcon, PinIcon } from "lucide-react";
import { cn } from "@wb/ui/lib/utils";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";
import { compactLayout, normalizeLayout, patchColumn } from "./layout";
import type { DataGridColumn, GridColumnState, GridLayout } from "./types";

function Item({
  entry,
  label,
  hideable,
  onToggle,
}: {
  entry: GridColumnState;
  label: string;
  hideable: boolean;
  onToggle: (visible: boolean) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: entry.id });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: transform ? `translate3d(${Math.round(transform.x)}px, ${Math.round(transform.y)}px, 0)` : undefined, transition }}
      className={cn("flex h-7 items-center gap-2 rounded-sm px-1 text-sm hover:bg-accent", isDragging && "z-10 bg-accent shadow-md")}
    >
      <button
        type="button"
        className="flex size-6 cursor-grab items-center justify-center text-muted-foreground active:cursor-grabbing"
        aria-label={`Reorder ${label}`}
        {...attributes}
        {...listeners}
      >
        <GripVerticalIcon className="size-3.5" />
      </button>
      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
        <Checkbox checked={!entry.hidden} disabled={!hideable} onCheckedChange={(v) => onToggle(v === true)} />
        <span className="truncate">{label}</span>
      </label>
      {entry.pinned && <PinIcon className="size-3 text-muted-foreground" />}
    </li>
  );
}

/** Toolbar "Columns" popover: show/hide with checkboxes, drag (or keyboard) to reorder. */
export function DataGridColumnsPopover<T>({
  columns,
  layout,
  onLayoutChange,
  onReset,
  trigger,
}: {
  columns: DataGridColumn<T>[];
  layout: GridLayout | undefined;
  onLayoutChange: (layout: GridLayout) => void;
  /** Shows a "Reset" link (e.g. back to the view's saved layout). */
  onReset?: () => void;
  trigger?: React.ReactNode;
}) {
  const [q, setQ] = React.useState("");
  const full = React.useMemo(() => normalizeLayout(columns, layout), [columns, layout]);
  const byId = React.useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const visible = full.filter((e) => !q || (byId.get(e.id)?.header ?? e.id).toLowerCase().includes(q.toLowerCase()));
  const shown = full.filter((e) => !e.hidden).length;

  const onDragEnd = (e: DragEndEvent) => {
    if (!e.over || e.active.id === e.over.id) return;
    const from = full.findIndex((c) => c.id === e.active.id);
    const to = full.findIndex((c) => c.id === e.over!.id);
    onLayoutChange(compactLayout(arrayMove(full, from, to)));
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        {trigger ?? (
          <Button variant="outline" size="sm">
            <Columns3Icon /> Columns
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 p-2">
        <div className="mb-1.5 flex items-center justify-between px-1">
          <span className="text-xs font-medium text-muted-foreground">
            {shown} of {full.length} shown
          </span>
          {onReset && (
            <button type="button" className="text-xs text-primary hover:underline" onClick={onReset}>
              Reset
            </button>
          )}
        </div>
        {full.length > 8 && (
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a column…" aria-label="Find a column" className="mb-1.5 h-7" />
        )}
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={visible.map((e) => e.id)} strategy={verticalListSortingStrategy}>
            <ul className="max-h-80 overflow-y-auto">
              {visible.map((entry) => {
                const col = byId.get(entry.id);
                return (
                  <Item
                    key={entry.id}
                    entry={entry}
                    label={col?.header ?? entry.id}
                    hideable={col?.hideable !== false}
                    onToggle={(v) => onLayoutChange(compactLayout(patchColumn(full, entry.id, { hidden: !v })))}
                  />
                );
              })}
            </ul>
          </SortableContext>
        </DndContext>
      </PopoverContent>
    </Popover>
  );
}
