"use client";

import * as React from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { ArrowDownIcon, ArrowUpIcon, GripVerticalIcon, LayersIcon, MoreHorizontalIcon, PencilIcon, PlusIcon, ShieldIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import type { ModuleDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { ModuleIcon } from "@wb/core/shell/icons";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { SCREEN_READER_INSTRUCTIONS, dragAnnouncements, listItems } from "@/lib/dnd-announcements";
import { describeError } from "@/lib/errors";
import { moduleDeleteWarning } from "@/lib/used-by";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { AddTableDialog } from "./add-table-dialog";
import { ModuleAccessDialog } from "./module-access-dialog";
import { ModuleDialog } from "./module-dialog";

type Dialogs = { kind: "create" } | { kind: "rename"; module: ModuleDTO } | { kind: "table"; module: ModuleDTO } | { kind: "access"; module: ModuleDTO } | null;

export function ModulesPage() {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const { wsId, base, can } = useWorkspace();
  const canModules = can("manage_modules");
  const canTables = can("manage_tables");
  const canAccess = can("manage_access");
  const [picked, setPicked] = React.useState<Dialogs>(null);
  // `?access=<module id>` (the access overview links here) opens that module's access dialog until it is closed.
  const wantAccess = useSearchParams().get("access");
  const [dismissed, setDismissed] = React.useState<string | null>(null);

  const modules = useQuery({
    queryKey: qk.modules(wsId),
    queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`),
  });
  const linked = canAccess && wantAccess && dismissed !== wantAccess ? modules.data?.find((x) => x.id === wantAccess) : undefined;
  const dialog: Dialogs = picked ?? (linked ? { kind: "access", module: linked } : null);
  const setDialog = (d: Dialogs) => {
    setPicked(d);
    if (d === null) setDismissed(wantAccess);
  };

  // Optimistic: the list reorders at once, then the server confirms; a refusal refetches the server's order.
  const reorder = useMutation({
    // One scope runs drags in order, so the last drag is the last request the server sees.
    scope: { id: "modules-reorder" },
    mutationFn: (ids: string[]) => platform.post(`/v1/workspaces/${wsId}/modules/reorder`, { ids }),
    onMutate: async (ids) => {
      await queryClient.cancelQueries({ queryKey: qk.modules(wsId) });
      queryClient.setQueryData<ModuleDTO[]>(qk.modules(wsId), (old) =>
        old && ids.map((id) => old.find((m) => m.id === id)).filter((m): m is ModuleDTO => !!m),
      );
    },
    onError: (e) => toast.error(describeError(e).title),
    onSettled: () => queryClient.invalidateQueries({ queryKey: qk.modules(wsId) }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => platform.del(`/v1/modules/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.modules(wsId) }),
    onError: (e) => toast.error(describeError(e).title),
  });

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const list = modules.data ?? [];

  function onDragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return;
    const from = list.findIndex((m) => m.id === active.id);
    const to = list.findIndex((m) => m.id === over.id);
    if (from < 0 || to < 0) return;
    reorder.mutate(arrayMove(list, from, to).map((m) => m.id));
  }

  // The non-drag path for reordering (WCAG 2.5.7): the row menu's Move up / Move down.
  function move(m: ModuleDTO, by: -1 | 1) {
    const from = list.findIndex((x) => x.id === m.id);
    if (from < 0 || from + by < 0 || from + by >= list.length) return;
    reorder.mutate(arrayMove(list, from, from + by).map((x) => x.id));
  }

  async function onDelete(m: ModuleDTO) {
    if (await confirm({ title: `Delete ${m.name}?`, description: moduleDeleteWarning(m.tables), confirmLabel: "Delete", destructive: true })) {
      remove.mutate(m.id);
    }
  }

  return (
    <>
      <PageHeader
        crumbs={[{ label: "Modules" }]}
        // Not while the first load is in flight: a create finishing then would invalidate into that stale request.
        actions={
          canModules && modules.isSuccess && (
            <Button size="sm" onClick={() => setDialog({ kind: "create" })}>
              <PlusIcon /> New module
            </Button>
          )
        }
      />
      <div className="p-4">
        {modules.isPending ? (
          <p className="text-sm text-muted-foreground">Loading modules…</p>
        ) : modules.isError ? (
          <p className="text-sm text-destructive">{describeError(modules.error).title}</p>
        ) : list.length === 0 ? (
          <div className="rounded-lg border bg-background">
            <EmptyState
              icon={<LayersIcon />}
              title="No modules yet"
              description="Modules group related tables, like Purchasing or Support."
              action={
                canModules && (
                  <Button size="sm" onClick={() => setDialog({ kind: "create" })}>
                    <PlusIcon /> New module
                  </Button>
                )
              }
            />
          </div>
        ) : (
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd} accessibility={{ announcements: dragAnnouncements(listItems(list.map((m) => ({ id: m.id, label: m.name })))), screenReaderInstructions: SCREEN_READER_INSTRUCTIONS }}>
            <SortableContext items={list.map((m) => m.id)} strategy={verticalListSortingStrategy} disabled={!canModules}>
              <ul className="space-y-3">
                {list.map((m, i) => (
                  <ModuleRow
                    key={m.id}
                    module={m}
                    base={base}
                    canModules={canModules}
                    canTables={canTables}
                    canAccess={canAccess}
                    index={i}
                    first={i === 0}
                    last={i === list.length - 1}
                    onMove={(by) => move(m, by)}
                    onRename={() => setDialog({ kind: "rename", module: m })}
                    onAddTable={() => setDialog({ kind: "table", module: m })}
                    onAccess={() => setDialog({ kind: "access", module: m })}
                    onDelete={() => onDelete(m)}
                  />
                ))}
              </ul>
            </SortableContext>
          </DndContext>
        )}
      </div>
      <ModuleDialog
        key={dialog?.kind === "rename" ? dialog.module.id : "create"}
        module={dialog?.kind === "rename" ? dialog.module : undefined}
        open={dialog?.kind === "create" || dialog?.kind === "rename"}
        onOpenChange={(o) => !o && setDialog(null)}
      />
      {dialog?.kind === "access" && <ModuleAccessDialog module={dialog.module} onClose={() => setDialog(null)} />}
      {dialog?.kind === "table" && <AddTableDialog module={dialog.module} open onOpenChange={(o) => !o && setDialog(null)} />}
    </>
  );
}

function ModuleRow({
  module: m,
  base,
  canModules,
  canTables,
  canAccess,
  index,
  first,
  last,
  onMove,
  onRename,
  onAddTable,
  onAccess,
  onDelete,
}: {
  module: ModuleDTO;
  base: string;
  canModules: boolean;
  canTables: boolean;
  canAccess: boolean;
  index: number;
  first: boolean;
  last: boolean;
  onMove: (by: -1 | 1) => void;
  onRename: () => void;
  onAddTable: () => void;
  onAccess: () => void;
  onDelete: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: m.id, disabled: !canModules });
  return (
    <li
      ref={setNodeRef}
      data-testid="module-row"
      style={{ transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined, transition }}
      className={`rounded-lg border bg-background ${isDragging ? "relative z-10 shadow-md" : ""}`}
    >
      <div className="flex items-center gap-2 border-b px-3 py-2">
        {canModules && (
          <Button variant="ghost" size="icon-sm" className="cursor-grab touch-none" {...attributes} {...listeners} aria-label={`Reorder ${m.name}`}>
            <GripVerticalIcon />
          </Button>
        )}
        <ModuleIcon icon={m.icon} color={m.color} index={index} />
        <div className="min-w-0 flex-1">
          <p data-slot="module-name" className="truncate text-sm font-medium">
            {m.name}
          </p>
          <p className="font-mono text-xs text-muted-foreground">{m.key}</p>
        </div>
        {canTables && (
          <Button variant="outline" size="sm" onClick={onAddTable}>
            <PlusIcon /> Add table
          </Button>
        )}
        {canAccess && (
          <Button variant="outline" size="sm" onClick={onAccess}>
            <ShieldIcon /> Access
          </Button>
        )}
        {canModules && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${m.name}`}>
                <MoreHorizontalIcon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              <DropdownMenuItem onSelect={onRename}>
                <PencilIcon /> Edit
              </DropdownMenuItem>
              <DropdownMenuItem disabled={first} onSelect={() => onMove(-1)}>
                <ArrowUpIcon /> Move up
              </DropdownMenuItem>
              <DropdownMenuItem disabled={last} onSelect={() => onMove(1)}>
                <ArrowDownIcon /> Move down
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                <Trash2Icon /> Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {m.tables.length === 0 ? (
        <p className="px-3 py-3 text-sm text-muted-foreground">No tables yet.</p>
      ) : (
        <ul className="divide-y">
          {m.tables.map((t) => (
            <li key={t.id}>
              <Link href={`${base}/tables/${t.id}?tab=columns`} className="flex items-center justify-between px-3 py-2 text-sm hover:bg-muted/50">
                <span>{t.name}</span>
                <span className="font-mono text-xs text-muted-foreground">{t.key}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
