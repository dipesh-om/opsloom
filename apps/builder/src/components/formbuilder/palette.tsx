"use client";

// The palette: a "Columns" group (the bound table's columns, not yet in the form) and the field types for run-local
// fields. Drag onto the canvas, or click to add to the selected section (or the first).
import { useDraggable } from "@dnd-kit/core";
import { cn } from "@wb/ui/lib/utils";
import type { ColumnDTO, FieldType } from "@wb/types";
import { FIELD_TYPE_INFO, PALETTE_GROUPS, paletteTypes, typeIcon, typeLabel } from "./field-types";
import { COLUMN_FIELD_TYPE, isBindable } from "./bind";
import { eyebrowClass } from "@wb/ui/lib/typography";

export const dndId = {
  column: (key: string) => `palette:column:${key}`,
  type: (type: string) => `palette:type:${type}`,
  field: (key: string) => `field:${key}`,
  section: (id: string) => `section:${id}`,
};

export type DragData =
  | { kind: "column"; column: string }
  | { kind: "type"; type: FieldType }
  | { kind: "field"; key: string }
  | { kind: "section"; id: string };

function Item({ id, data, disabled, onAdd, icon: Icon, label, hint, testid }: {
  id: string;
  data: DragData;
  disabled: boolean;
  onAdd: () => void;
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  hint?: string;
  testid: string;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id, disabled, data });
  return (
    <button
      ref={setNodeRef}
      type="button"
      disabled={disabled}
      onClick={onAdd}
      data-testid={testid}
      {...attributes}
      {...listeners}
      className={cn(
        "flex h-7 w-full items-center gap-2 rounded-md border border-transparent px-1.5 text-left text-[13px] hover:border-border hover:bg-background disabled:pointer-events-none disabled:opacity-40",
        !disabled && "cursor-grab active:cursor-grabbing",
        isDragging && "opacity-40",
      )}
    >
      <Icon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate">{label}</span>
      {hint && <span className="ml-auto truncate font-mono text-[10px] text-muted-foreground">{hint}</span>}
    </button>
  );
}

export function Palette({ columns, boundKeys, editable, hasTable, onAddColumn, onAddType }: {
  columns: readonly ColumnDTO[];
  boundKeys: ReadonlySet<string>;
  editable: boolean;
  hasTable: boolean;
  onAddColumn: (column: ColumnDTO) => void;
  onAddType: (type: FieldType) => void;
}) {
  const offered = paletteTypes();
  const bindable = columns.filter(isBindable).sort((a, b) => a.position - b.position);
  return (
    <div className="space-y-3">
      <div>
        <h3 className={cn(eyebrowClass, "mb-1 px-1.5")}>Columns</h3>
        {!hasTable ? (
          <p className="px-1.5 text-xs text-muted-foreground">This form is not bound to a table.</p>
        ) : bindable.length === 0 ? (
          <p className="px-1.5 text-xs text-muted-foreground">The table has no columns a form can fill.</p>
        ) : (
          <div className="space-y-px">
            {bindable.map((c) => {
              const type = COLUMN_FIELD_TYPE[c.type]!;
              const used = boundKeys.has(c.key);
              return (
                <Item
                  key={c.id}
                  id={dndId.column(c.key)}
                  data={{ kind: "column", column: c.key }}
                  disabled={!editable || used}
                  onAdd={() => onAddColumn(c)}
                  icon={typeIcon(type)}
                  label={c.label}
                  hint={used ? "in form" : c.key}
                  testid={`palette-column-${c.key}`}
                />
              );
            })}
          </div>
        )}
      </div>
      {PALETTE_GROUPS.map((group) => {
        const types = offered.filter((t) => FIELD_TYPE_INFO[t]?.group === group);
        return (
          <div key={group}>
            <h3 className={cn(eyebrowClass, "mb-1 px-1.5")}>{group}</h3>
            <div className="space-y-px">
              {types.map((t) => (
                <Item
                  key={t}
                  id={dndId.type(t)}
                  data={{ kind: "type", type: t }}
                  disabled={!editable}
                  onAdd={() => onAddType(t)}
                  icon={typeIcon(t)}
                  label={typeLabel(t)}
                  testid={`palette-type-${t}`}
                />
              ))}
            </div>
          </div>
        );
      })}
      <p className="px-1.5 text-[11px] leading-snug text-muted-foreground">
        {editable ? "Fields without a column hold a value for the run only." : "Published versions are read-only. Start a new draft to edit."}
      </p>
    </div>
  );
}
