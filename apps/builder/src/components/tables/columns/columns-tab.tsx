"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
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
import { ArrowDownIcon, ArrowUpIcon, EyeIcon, EyeOffIcon, GripVerticalIcon, LockIcon, MoreHorizontalIcon, PencilIcon, PlusIcon, ReplaceIcon, ShieldCheckIcon, TextCursorInputIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { COLUMN_TYPES, type ColumnDTO, type TableDTO, type UpdateColumnRequest } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { SCREEN_READER_INSTRUCTIONS, dragAnnouncements, listItems } from "@/lib/dnd-announcements";
import { describeError } from "@/lib/errors";
import { deleteRefusal } from "@/lib/used-by";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { ColumnDialog } from "./column-dialog";
import { ConstraintDialog } from "./constraint-dialog";
import { RenameColumnDialog } from "./rename-dialog";
import { TypeChangeDialog } from "./type-change-dialog";
import { useWorkflowNames } from "../use-workflow-names";

type Dialogs =
  | { kind: "add" }
  | { kind: "edit" | "type" | "constraints" | "rename"; column: ColumnDTO }
  | null;

/** The table's live columns in order: system and status columns locked, the rest editable, reorderable and deletable. */
export function ColumnsTab({ table, canEdit }: { table: TableDTO; canEdit: boolean }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [dialog, setDialog] = React.useState<Dialogs>(null);
  const workflowNames = useWorkflowNames(table.columns.some((c) => c.type === "status"));
  const columns = table.columns.filter((c) => !c.deletedAt).sort((a, b) => a.position - b.position);
  const editable = canEdit && !table.archivedAt;

  const toggleHidden = useMutation({
    mutationFn: (c: ColumnDTO) => platform.patch<ColumnDTO>(`/v1/columns/${c.id}`, { hidden: !c.hidden } satisfies UpdateColumnRequest),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.table(table.id) }),
    onError: (e) => toast.error(describeError(e).title),
  });

  // Optimistic: the list reorders at once, then the server confirms; a refusal refetches the server's order.
  const reorder = useMutation({
    // One scope runs drags in order, so the last drag is the last request the server sees.
    scope: { id: `columns-reorder-${table.id}` },
    mutationFn: (ids: string[]) => platform.post(`/v1/tables/${table.id}/columns/reorder`, { ids }),
    onMutate: async (ids) => {
      await queryClient.cancelQueries({ queryKey: qk.table(table.id) });
      queryClient.setQueryData<TableDTO>(qk.table(table.id), (old) =>
        old && { ...old, columns: old.columns.map((c) => (ids.includes(c.id) ? { ...c, position: ids.indexOf(c.id) } : c)) },
      );
    },
    onError: (e) => toast.error(describeError(e).title),
    onSettled: () => queryClient.invalidateQueries({ queryKey: qk.table(table.id) }),
  });

  const remove = useMutation({
    mutationFn: (c: ColumnDTO) => platform.del(`/v1/columns/${c.id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.table(table.id) }),
    // A column still in use is refused with the names of what uses it.
    onError: (e) => toast.error(describeError(e).title, { description: deleteRefusal(e) ?? undefined }),
  });

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function onDragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return;
    const from = columns.findIndex((c) => c.id === active.id);
    const to = columns.findIndex((c) => c.id === over.id);
    if (from < 0 || to < 0) return;
    reorder.mutate(arrayMove(columns, from, to).map((c) => c.id));
  }

  // The non-drag path for reordering (WCAG 2.5.7): the row menu's Move up / Move down.
  function move(c: ColumnDTO, by: -1 | 1) {
    const from = columns.findIndex((x) => x.id === c.id);
    if (from < 0 || from + by < 0 || from + by >= columns.length) return;
    reorder.mutate(arrayMove(columns, from, from + by).map((x) => x.id));
  }

  async function onDelete(c: ColumnDTO) {
    if (await confirm({ title: `Delete ${c.label}?`, description: "The column and its values will be removed from the table. This can't be undone. If a form, workflow, check or report still uses it, the delete is refused and lists them.", confirmLabel: "Delete", destructive: true })) {
      remove.mutate(c);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">{columns.length} columns</p>
        {editable && (
          <Button size="sm" onClick={() => setDialog({ kind: "add" })}>
            <PlusIcon /> Add column
          </Button>
        )}
      </div>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd} accessibility={{ announcements: dragAnnouncements(listItems(columns.map((c) => ({ id: c.id, label: c.label })))), screenReaderInstructions: SCREEN_READER_INSTRUCTIONS }}>
        <SortableContext items={columns.map((c) => c.id)} strategy={verticalListSortingStrategy} disabled={!editable}>
          <ul className="divide-y rounded-lg border bg-background">
            {columns.map((c, i) => (
              <ColumnRow
                key={c.id}
                column={c}
                managedBy={c.type === "status" ? (workflowNames.byStatusColumn.get(c.id)?.name ?? null) : null}
                editable={editable}
                first={i === 0}
                last={i === columns.length - 1}
                hidePending={toggleHidden.isPending}
                deletePending={remove.isPending}
                onEdit={() => setDialog({ kind: "edit", column: c })}
                onType={() => setDialog({ kind: "type", column: c })}
                onConstraints={() => setDialog({ kind: "constraints", column: c })}
                onRename={() => setDialog({ kind: "rename", column: c })}
                onMove={(by) => move(c, by)}
                onToggleHidden={() => toggleHidden.mutate(c)}
                onDelete={() => onDelete(c)}
              />
            ))}
          </ul>
        </SortableContext>
      </DndContext>
      {dialog?.kind === "type" && <TypeChangeDialog table={table} column={dialog.column} open onOpenChange={(o) => !o && setDialog(null)} />}
      {dialog?.kind === "rename" && <RenameColumnDialog table={table} column={dialog.column} open onOpenChange={(o) => !o && setDialog(null)} />}
      {dialog?.kind === "constraints" && <ConstraintDialog table={table} column={dialog.column} open onOpenChange={(o) => !o && setDialog(null)} />}
      {(dialog?.kind === "add" || dialog?.kind === "edit") && (
        <ColumnDialog table={table} column={dialog.kind === "edit" ? dialog.column : undefined} open onOpenChange={(o) => !o && setDialog(null)} />
      )}
    </div>
  );
}

function ColumnRow({
  column: c,
  managedBy,
  editable,
  first,
  last,
  hidePending,
  deletePending,
  onEdit,
  onType,
  onConstraints,
  onRename,
  onMove,
  onToggleHidden,
  onDelete,
}: {
  column: ColumnDTO;
  managedBy: string | null;
  editable: boolean;
  first: boolean;
  last: boolean;
  hidePending: boolean;
  deletePending: boolean;
  onEdit: () => void;
  onType: () => void;
  onConstraints: () => void;
  onRename: () => void;
  onMove: (by: -1 | 1) => void;
  onToggleHidden: () => void;
  onDelete: () => void;
}) {
  const locked = c.isSystem ? "System" : c.type === "status" ? (managedBy ? `Managed by workflow ${managedBy}` : "Managed by workflow") : null;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: c.id, disabled: !editable });
  return (
    <li
      ref={setNodeRef}
      data-testid="column-row"
      style={{ transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined, transition }}
      className={`flex items-center gap-3 bg-background px-3 py-2 text-sm ${c.hidden ? "opacity-60" : ""} ${isDragging ? "relative z-10 shadow-md" : ""}`}
    >
      {editable && (
        <Button variant="ghost" size="icon-sm" className="cursor-grab touch-none" aria-label={`Reorder ${c.label}`} {...attributes} {...listeners}>
          <GripVerticalIcon />
        </Button>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{c.label}</p>
        <p className="font-mono text-xs text-muted-foreground">{c.key}</p>
      </div>
      <span className="text-xs text-muted-foreground">{COLUMN_TYPES.has(c.type) ? COLUMN_TYPES.get(c.type).label : c.type}</span>
      {c.required && <Badge variant="secondary">Required</Badge>}
      {c.unique && <Badge variant="secondary">Unique</Badge>}
      {c.hidden && <Badge variant="outline">Hidden</Badge>}
      {locked ? (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <LockIcon className="size-3" /> {locked}
        </span>
      ) : null}
      {editable && !c.isSystem && (
        <Button variant="ghost" size="icon-sm" aria-label={`Edit ${c.label}`} onClick={onEdit}>
          <PencilIcon />
        </Button>
      )}
      {editable && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${c.label}`}>
              <MoreHorizontalIcon />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuItem disabled={first} onSelect={() => onMove(-1)}>
              <ArrowUpIcon /> Move up
            </DropdownMenuItem>
            <DropdownMenuItem disabled={last} onSelect={() => onMove(1)}>
              <ArrowDownIcon /> Move down
            </DropdownMenuItem>
            {!c.isSystem && (
              <>
                {c.type !== "status" && (
                  <>
                    <DropdownMenuItem onSelect={onType}>
                      <ReplaceIcon /> Change type
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={onConstraints}>
                      <ShieldCheckIcon /> Constraints
                    </DropdownMenuItem>
                  </>
                )}
                {c.type !== "status" && (
                  <DropdownMenuItem onSelect={onRename}>
                    <TextCursorInputIcon /> Rename key
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem disabled={hidePending} onSelect={onToggleHidden}>
                  {c.hidden ? <EyeIcon /> : <EyeOffIcon />} {c.hidden ? "Show" : "Hide"}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" disabled={deletePending} onSelect={onDelete}>
                  <Trash2Icon /> Delete
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  );
}
