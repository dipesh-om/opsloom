"use client";

import * as React from "react";
import { uuidv7 } from "@wb/types";
import { useMembers, useMyAccess, useTableMeta } from "@wb/core/table-grid/use-table-query";
import { RowForm } from "@wb/core/table-grid/row-form";
import { useCreateRow } from "@wb/core/table-grid/use-create-row";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@wb/ui/components/alert-dialog";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@wb/ui/components/sheet";
import { Skeleton } from "@wb/ui/components/skeleton";
import type { FormFiles } from "@wb/forms";
import { ChosenCreateForm, usePublishedForm } from "./chosen-form";

/**
 * "New row" in a drawer: the table's chosen create form (`settings.createFormId`, rendered by O's `FormRenderer`) or,
 * when the table has none or the form cannot be loaded, the auto form with one field per enterable column. The row id
 * is made when the drawer opens so file fields can upload before the row exists.
 */
export function NewRowDrawer({ tableId, open, onOpenChange }: { tableId: string; open: boolean; onOpenChange(open: boolean): void }) {
  const [rowId, setRowId] = React.useState(() => uuidv7());
  const [dirty, setDirty] = React.useState(false);
  const [confirmDiscard, setConfirmDiscard] = React.useState(false);
  const wasOpen = React.useRef(open);
  React.useEffect(() => {
    if (open && !wasOpen.current) {
      setRowId(uuidv7()); // a fresh row each time the drawer opens
      setDirty(false);
      setConfirmDiscard(false);
    }
    wasOpen.current = open;
  }, [open]);

  const meta = useTableMeta(tableId);
  const access = useMyAccess(tableId);
  const members = useMembers(meta.data?.workspaceId);
  const create = useCreateRow(tableId);
  const createFormId = meta.data?.settings.createFormId;
  const form = usePublishedForm(open ? createFormId : undefined);
  const editing = React.useRef(false);
  const close = () => {
    create.reset();
    setDirty(false);
    setConfirmDiscard(false);
    onOpenChange(false);
  };
  // Dismissing with typed input asks first; a successful create closes directly.
  const requestClose = () => (create.pending ? undefined : dirty ? setConfirmDiscard(true) : close());

  // The row does not exist yet: files are uploaded for its pre-allocated id (the server accepts a fresh uuid v7 from a creator) and
  // the create then uses that same id.
  const files = React.useMemo<FormFiles>(() => {
    const ids = new Map((meta.data?.columns ?? []).map((c) => [c.key, c.id]));
    return { tableId, rowId, persisted: false, columnIdOf: (k) => ids.get(k) };
  }, [meta.data?.columns, tableId, rowId]);

  const ready = !!meta.data && !!access.data && (!createFormId || !form.isPending);
  return (
    <Sheet open={open} onOpenChange={(o) => (o ? onOpenChange(true) : requestClose())}>
      <SheetContent
        className="w-full gap-0 sm:max-w-lg"
        onEscapeKeyDown={(e) => {
          if (editing.current) e.preventDefault(); // Escape closes the open field editor, not the drawer
        }}
      >
        <SheetHeader>
          <SheetTitle>New row</SheetTitle>
          <SheetDescription>{meta.data ? `Add a row to ${meta.data.name}.` : "Add a row."}</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col" onInput={() => setDirty(true)} onChange={() => setDirty(true)}>
        {!ready ? (
          <div className="space-y-3 p-4">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
          </div>
        ) : (
          <>
            {createFormId && form.isError && (
              <p className="mx-4 mb-2 rounded-md border bg-muted p-2 text-xs text-muted-foreground">
                The create form for this table could not be loaded, so every column is shown instead.
              </p>
            )}
            {createFormId && form.data ? (
              <ChosenCreateForm
                key={rowId}
                version={form.data}
                columns={meta.data!.columns}
                workspaceId={meta.data!.workspaceId}
                rowId={rowId}
                files={files}
                members={members.data}
                create={create.create}
                pending={create.pending}
                onCreated={close}
                onCancel={requestClose}
              />
            ) : (
              <RowForm
                key={rowId}
                table={meta.data!}
                tableId={tableId}
                access={access.data!}
                rowId={rowId}
                members={members.data}
                errors={create.errors}
                pending={create.pending}
                onEditingChange={(v) => (editing.current = v)}
                onCancel={requestClose}
                onSubmit={async (values) => {
                  const outcome = await create.create(rowId, values);
                  if (outcome?.row) close();
                }}
              />
            )}
          </>
        )}
        </div>
      </SheetContent>
      <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard this entry?</AlertDialogTitle>
            <AlertDialogDescription>What you typed will be lost.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction onClick={close}>Discard</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Sheet>
  );
}
