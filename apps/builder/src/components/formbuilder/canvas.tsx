"use client";

// The canvas: sections of field cards. Cards are draggable (reorder / move between sections) and drop targets
// (a drop lands before the card); a section is a drop target for the end of its list. Dragging starts from the grip
// handle (pointer or keyboard); the title is a real button that selects, and a selected card has Move up / down and
// "Move to section" so nothing needs a drag. All text is rendered as text.
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { ArrowDownIcon, ArrowUpIcon, GripVerticalIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { cn } from "@wb/ui/lib/utils";
import type { ColumnDTO, FormDefinition, FormField, FormSection } from "@wb/types";
import { boundColumn, isRunLocal } from "./bind";
import { otherSections } from "./definition";
import { FALLBACK_ICON, FIELD_TYPE_INFO, typeLabel } from "./field-types";
import { dndId, type DragData } from "./palette";
import { nativeSelectClass } from "@wb/ui/lib/native-select";
import { sectionTitleClass } from "@wb/ui/lib/typography";

function FieldTypeIcon({ type, className }: { type: string; className?: string }) {
  const Icon = FIELD_TYPE_INFO[type as keyof typeof FIELD_TYPE_INFO]?.icon ?? FALLBACK_ICON;
  return <Icon className={className} />;
}

function FieldCard({ field, columns, sections, tableFailed, selected, editable, first, last, onSelect, onMove, onMoveToSection, onRemove }: {
  field: FormField;
  columns: readonly ColumnDTO[];
  /** The sections this field could move to. */
  sections: readonly { id: string; title: string }[];
  tableFailed?: boolean;
  selected: boolean;
  editable: boolean;
  first: boolean;
  last: boolean;
  onSelect: () => void;
  onMove: (dir: -1 | 1) => void;
  onMoveToSection: (sectionId: string) => void;
  onRemove: () => void;
}) {
  const data: DragData = { kind: "field", key: field.key };
  const { attributes, listeners, setNodeRef: setDragRef, setActivatorNodeRef, isDragging } = useDraggable({ id: dndId.field(field.key), disabled: !editable, data });
  const drop = useDroppable({ id: dndId.field(field.key), data });
  const col = boundColumn(field, columns);
  const missing = field.column !== undefined && !col && !tableFailed;
  const unavailable = field.column !== undefined && !col && tableFailed === true;
  return (
    <div
      ref={(el) => {
        setDragRef(el);
        drop.setNodeRef(el);
      }}
      data-testid="field-card"
      data-field-key={field.key}
      data-run-local={isRunLocal(field) ? "true" : undefined}
      className={cn(
        "rounded-md border bg-background p-2 text-sm",
        selected && "ring-2 ring-primary/60",
        drop.isOver && "border-primary",
        isDragging && "opacity-40",
      )}
      onClick={onSelect}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <div className="flex min-w-0 flex-1 basis-40 items-center gap-2">
        {editable && (
          <button
            type="button"
            ref={setActivatorNodeRef}
            aria-label={`Drag ${field.label || field.key}`}
            className="-ml-1 flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded-sm text-muted-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring active:cursor-grabbing"
            onClick={(e) => e.stopPropagation()}
            {...attributes}
            {...listeners}
          >
            <GripVerticalIcon className="size-4" />
          </button>
        )}
        <FieldTypeIcon type={field.type} className="size-3.5 shrink-0 text-muted-foreground" />
        <button
          type="button"
          aria-pressed={selected}
          title={field.label || field.key}
          className="min-w-0 shrink truncate rounded-sm text-left font-medium focus-visible:outline-2 focus-visible:outline-ring"
          onClick={(e) => {
            e.stopPropagation();
            onSelect();
          }}
        >
          {field.label || field.key}
        </button>
        {field.required && <span className="shrink-0 text-destructive" title="Required">*</span>}
        <code className="min-w-0 truncate font-mono text-[11px] text-muted-foreground" title={field.key}>{field.key}</code>
        </div>
        <span className="ml-auto flex min-w-0 max-w-full items-center gap-1">
          <Badge variant="outline" className="shrink-0 rounded-sm px-1.5 font-normal">{typeLabel(field.type)}</Badge>
          {missing ? (
            <Badge variant="destructive" className="min-w-0 shrink rounded-sm px-1.5 font-normal" data-testid="column-missing" title={`Column missing: ${field.column}`}><span className="truncate">Column missing: {field.column}</span></Badge>
          ) : unavailable ? (
            <Badge variant="outline" className="min-w-0 shrink rounded-sm px-1.5 font-normal" data-testid="table-unavailable" title={`Table unavailable: ${field.column}`}><span className="truncate">Table unavailable: {field.column}</span></Badge>
          ) : field.column !== undefined ? (
            <Badge variant="secondary" className="min-w-0 shrink rounded-sm px-1.5 font-normal" title={`Fills this column of the row: ${field.column}`}><span className="truncate">Column: {field.column}</span></Badge>
          ) : isRunLocal(field) ? (
            <Badge variant="secondary" className="rounded-sm px-1.5 font-normal" title="The value lives in the run, not in a row" data-testid="run-local-badge">Run-local</Badge>
          ) : null}
        </span>
      </div>
      {selected && editable && (
        <div className="mt-2 flex gap-1" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
          <Button size="icon-sm" variant="ghost" aria-label="Move up" disabled={first} onClick={() => onMove(-1)}><ArrowUpIcon /></Button>
          <Button size="icon-sm" variant="ghost" aria-label="Move down" disabled={last} onClick={() => onMove(1)}><ArrowDownIcon /></Button>
          {sections.length > 0 && (
            <select
              aria-label="Move to section"
              value=""
              className={nativeSelectClass}
              onChange={(e) => e.target.value && onMoveToSection(e.target.value)}
            >
              <option value="">Move to section…</option>
              {sections.map((x) => (
                <option key={x.id} value={x.id}>{x.title}</option>
              ))}
            </select>
          )}
          <Button size="icon-sm" variant="ghost" aria-label="Remove field" onClick={onRemove}><Trash2Icon /></Button>
        </div>
      )}
    </div>
  );
}

function SectionBox({ section, definition, columns, tableFailed, selectedKey, selectedSectionId, editable, onSelect, onSelectSection, onMove, onMoveToSection, onRemove, onAddToSection }: {
  section: FormSection;
  definition: FormDefinition;
  columns: readonly ColumnDTO[];
  tableFailed?: boolean;
  selectedKey: string | null;
  selectedSectionId: string | null;
  editable: boolean;
  onSelect: (key: string) => void;
  onSelectSection: (id: string) => void;
  onMove: (key: string, dir: -1 | 1) => void;
  onMoveToSection: (key: string, sectionId: string) => void;
  onRemove: (key: string) => void;
  onAddToSection: (sectionId: string) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: dndId.section(section.id), data: { kind: "section", id: section.id } satisfies DragData });
  return (
    <section
      ref={(el) => setNodeRef(el)}
      data-testid="form-section"
      data-section-id={section.id}
      className={cn("rounded-lg border bg-muted/20 p-3", isOver && "border-primary", selectedSectionId === section.id && "ring-2 ring-primary/60")}
    >
      <h3 className={cn(sectionTitleClass, "mb-2 flex items-center gap-2")}>
        <button
          type="button"
          aria-pressed={selectedSectionId === section.id}
          className="rounded-sm text-left focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() => onSelectSection(section.id)}
        >
          {section.title || section.id}
        </button>
        {section.collapsed && <Badge variant="outline" className="rounded-sm px-1.5 font-normal">Starts collapsed</Badge>}
      </h3>
      <div className="space-y-2">
        {section.fields.map((f, i) => (
          <FieldCard
            key={f.key}
            field={f}
            columns={columns}
            sections={selectedKey === f.key ? otherSections(definition, f.key) : []}
            tableFailed={tableFailed}
            selected={selectedKey === f.key}
            editable={editable}
            first={i === 0}
            last={i === section.fields.length - 1}
            onSelect={() => onSelect(f.key)}
            onMove={(dir) => onMove(f.key, dir)}
            onMoveToSection={(id) => onMoveToSection(f.key, id)}
            onRemove={() => onRemove(f.key)}
          />
        ))}
        {section.fields.length === 0 && (
          <p className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">Drop a column or field type here</p>
        )}
      </div>
      {editable && (
        <Button size="sm" variant="ghost" className="mt-2" onClick={() => onAddToSection(section.id)}>
          <PlusIcon /> Add text field
        </Button>
      )}
    </section>
  );
}

export function Canvas({ definition, columns, tableFailed = false, selectedKey, selectedSectionId, editable, onSelect, onSelectSection, onMove, onMoveToSection, onRemove, onAddToSection, onAddSection }: {
  definition: FormDefinition;
  columns: readonly ColumnDTO[];
  tableFailed?: boolean;
  selectedKey: string | null;
  selectedSectionId: string | null;
  editable: boolean;
  onSelect: (key: string) => void;
  onSelectSection: (id: string) => void;
  onMove: (key: string, dir: -1 | 1) => void;
  onMoveToSection: (key: string, sectionId: string) => void;
  onRemove: (key: string) => void;
  onAddToSection: (sectionId: string) => void;
  onAddSection: () => void;
}) {
  return (
    <div className="space-y-3 p-3" data-testid="canvas">
      {definition.sections.map((s) => (
        <SectionBox
          key={s.id}
          section={s}
          definition={definition}
          columns={columns}
          tableFailed={tableFailed}
          selectedKey={selectedKey}
          selectedSectionId={selectedSectionId}
          editable={editable}
          onSelect={onSelect}
          onSelectSection={onSelectSection}
          onMove={onMove}
          onMoveToSection={onMoveToSection}
          onRemove={onRemove}
          onAddToSection={onAddToSection}
        />
      ))}
      {editable && (
        <Button size="sm" variant="outline" onClick={onAddSection}>
          <PlusIcon /> Add section
        </Button>
      )}
    </div>
  );
}
