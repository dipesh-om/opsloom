"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon } from "lucide-react";
import { opsRowLink, type ColumnDTO, type PhotoChecklistValue, type FileRef, type RecordLayout, type RowDetailDTO, type RowDTO } from "@wb/types";
import { CellEditor } from "@wb/ui/blocks/data-grid";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { cn } from "@wb/ui/lib/utils";
import { CellEnvProvider, FilePreview, cellRenderer, commitAction, conflictText, detailFields, editorFor, plainText, rawValue, recordSections, tk, useCellSave, useDialogFocus, useTableMeta, withSavedDetail, type DetailField } from "@wb/core/table-grid";
import type { CellError } from "@wb/core/table-grid/cell-save";
import { cellKey } from "@wb/core/table-grid/use-cell-save";
import { useOps } from "@/components/ops-context";
import { usePublishedForm } from "@/components/table/chosen-form";
import { useMembers } from "./collab-data";
import { EditForm } from "./edit-form";
import { browserStore, readOpen, rememberOpen, subscribeOpen } from "./section-memory";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { PhotoChecklistEditor } from "./photo-checklist/photo-checklist-editor";

/**
 * Every column the caller can see, each with the same editor and the same save path as a grid cell (`useCellSave`:
 * optimistic value, per-cell error, version conflict). `read` columns are disabled, hidden ones absent, `status` and
 * system columns are text. When the table has an edit form (`settings.editFormId`) its sections replace the fields.
 */
export function DetailsPanel({ tableId, detail, detailKey }: { tableId: string; detail: RowDetailDTO; detailKey: readonly unknown[] }) {
  const meta = useTableMeta(tableId);
  const editFormId = meta.data?.settings.editFormId;
  const form = usePublishedForm(editFormId);
  // The photo checklist has its own inline editor (not a grid cell editor), so `detailFields` lists it read-only: edit follows the same access rule
  const fields = React.useMemo(
    () =>
      detailFields(detail.columns, detail.access, detail.row.locked).map((f) =>
        f.col.type === "photo_checklist" && detail.access.actions.includes("edit") && detail.access.columns[f.col.key] === "edit" && !detail.row.locked?.includes(f.col.key)
          ? { ...f, mode: "edit" as const }
          : f,
      ),
    [detail.columns, detail.access, detail.row.locked],
  );

  let body: React.ReactNode;
  if (meta.isPending || (editFormId && form.isPending)) {
    body = <Skeleton className="h-24" />;
  } else if (editFormId && form.data) {
    body = <EditForm tableId={tableId} detail={detail} detailKey={detailKey} version={form.data} fields={fields} />;
  } else {
    body = (
      <>
        {editFormId && (
          <p role="status" className="mb-3 text-xs text-muted-foreground">
            The edit form is not available, so every field is shown.
          </p>
        )}
        <FieldList tableId={tableId} detail={detail} detailKey={detailKey} fields={fields} layout={meta.data?.settings.recordLayout} hasEditForm={Boolean(editFormId)} />
      </>
    );
  }
  return (
    <section aria-label="Details" data-testid="details-panel" className="px-4 py-3">
      <h2 className={cn(sectionTitleClass, "mb-3")}>Details</h2>
      {body}
    </section>
  );
}

function FieldList({ tableId, detail, detailKey, fields, layout, hasEditForm }: { tableId: string; detail: RowDetailDTO; detailKey: readonly unknown[]; fields: DetailField[]; layout?: RecordLayout; hasEditForm: boolean }) {
  const { seg, role, roles } = useOps();
  // the table's card layout (CE-O5); with no layout and no edit form, the automatic Details / Record info cards (OPS-C1,
  // spec D6); null = the flat list. Presentation only: `fields` already carries the caller's access.
  const sections = React.useMemo(() => recordSections(fields, layout, [role, ...roles], hasEditForm), [fields, layout, role, roles, hasEditForm]);
  const qc = useQueryClient();
  const members = useMembers().all;
  const row = detail.row;
  const cellSave = useCellSave(tableId, {
    readRow: (rowId) => {
      const cached = qc.getQueryData<RowDetailDTO>(detailKey)?.row;
      return cached?.id === rowId ? cached : undefined;
    },
    onRow: (next) => {
      qc.setQueryData<RowDetailDTO>(detailKey, (d) => withSavedDetail(d, next));
      void qc.invalidateQueries({ queryKey: tk.activity(tableId, next.id) });
    },
  });
  const env = React.useMemo(() => ({ tableId, members }), [tableId, members]);
  const cellEnv = React.useMemo(
    () => ({ members: new Map(members.map((m) => [m.userId, m.fullName || m.email])), rowHref: (t: string, r: string) => opsRowLink(seg, t, r) }),
    [members, seg],
  );

  const [editing, setEditing] = React.useState<string | null>(null);
  const buttons = React.useRef(new Map<string, HTMLButtonElement>());
  const stopEditing = (key: string) => {
    setEditing(null);
    cellSave.endEdit(row.id, key);
    // an editor closed by Enter or Escape unmounts the focused input: put the keyboard back on the field's button
    requestAnimationFrame(() => {
      const a = document.activeElement;
      if (!a || a === document.body || !a.matches("input,textarea,select,button,[contenteditable=true]")) buttons.current.get(key)?.focus();
    });
  };

  // The first cell waiting on a decision about a version conflict
  let conflict: { col: ColumnDTO; error: CellError; mine: unknown } | null = null;
  for (const [key, entry] of cellSave.entries) {
    if (entry.error?.kind !== "conflict") continue;
    const col = fields.find((f) => cellKey(row.id, f.col.key) === key)?.col;
    if (col) {
      conflict = { col, error: entry.error, mine: entry.value };
      break;
    }
  }

  const conflictRef = useDialogFocus<HTMLDivElement>(conflict !== null, () => {
    if (conflict) cellSave.resolveConflict(row.id, conflict.col, "reload");
  });

  const renderField = ({ col, mode }: DetailField) => (
      <Field
        key={col.key}
        tableId={tableId}
        col={col}
        mode={mode}
        row={row}
        entry={cellSave.entries.get(cellKey(row.id, col.key))}
        editing={editing === col.key}
        buttonRef={(el) => {
          if (el) buttons.current.set(col.key, el);
          else buttons.current.delete(col.key);
        }}
        editor={mode === "edit" ? editorFor(col, row, env) : null}
        members={members}
        onOpen={() => {
          // the save sends the version this editor opened on, so a change by someone else meanwhile is a conflict
          cellSave.beginEdit(row.id, col.key, row.version);
          setEditing(col.key);
        }}
        onCommit={(value) => {
          const action = commitAction(cellSave.entries.get(cellKey(row.id, col.key)), rawValue(col, row), value);
          if (action === "save") cellSave.save(row, col, value);
          else if (action === "clear") cellSave.revert(row.id, col.key);
          stopEditing(col.key);
        }}
        onCancel={() => {
          stopEditing(col.key);
          if (cellSave.entries.get(cellKey(row.id, col.key))?.error) cellSave.revert(row.id, col.key);
        }}
      />
  );

  return (
    <CellEnvProvider value={cellEnv}>
      {sections ? (
        <div className="flex flex-col gap-3">
          {sections.map((sec) => (
            <SectionCard key={`${tableId}:${sec.id}`} tableId={tableId} id={sec.id} title={sec.title} columns={sec.columns} defaultCollapsed={sec.collapsed}>
              {sec.fields.map(renderField)}
            </SectionCard>
          ))}
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">{fields.map(renderField)}</div>
      )}
      {conflict && (
        <div ref={conflictRef} role="dialog" aria-label="Edit conflict" className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-50 w-[calc(100vw-2rem)] max-w-96 -translate-x-1/2 rounded-lg border bg-popover p-3 text-sm shadow-lg">
          <p className="font-medium">{conflict.col.label} was changed by someone else</p>
          <p className="mt-1 text-muted-foreground">
            Theirs: <span className="text-foreground">{conflictText(conflict.col, conflict.error.current)}</span>
          </p>
          <p className="text-muted-foreground">
            Yours: <span className="text-foreground">{conflictText(conflict.col, undefined, conflict.mine)}</span>
          </p>
          <div className="mt-2 flex justify-end gap-2">
            <Button variant="outline" onClick={() => cellSave.resolveConflict(row.id, conflict.col, "reload")}>
              Reload cell
            </Button>
            <Button onClick={() => cellSave.resolveConflict(row.id, conflict.col, "mine")}>
              Keep mine
            </Button>
          </div>
        </div>
      )}
    </CellEnvProvider>
  );
}

function Field({
  tableId,
  col,
  mode,
  row,
  entry,
  editing,
  buttonRef,
  editor,
  members,
  onOpen,
  onCommit,
  onCancel,
}: {
  tableId: string;
  col: ColumnDTO;
  mode: DetailField["mode"];
  row: RowDTO;
  entry: { value: unknown; pending: boolean; error?: { kind: string; message: string } } | undefined;
  editing: boolean;
  buttonRef: (el: HTMLButtonElement | null) => void;
  editor: ReturnType<typeof editorFor>;
  members: Parameters<typeof plainText>[2];
  onOpen: () => void;
  onCommit: (value: unknown) => void;
  onCancel: () => void;
}) {
  const value = entry ? entry.value : rawValue(col, row);
  const error = entry?.error && entry.error.kind !== "conflict" ? entry.error.message : undefined;
  // "Saving…" while the PATCH is out, then "Saved" for 2 s once it settled without an error (one polite live region per
  // field, always mounted so it is announced). "Saved" follows an observed pending→idle, so a no-op commit or an error
  // that is then cancelled never says Saved.
  const [wasPending, setWasPending] = React.useState(false);
  if (entry?.pending && !wasPending) setWasPending(true);
  else if (entry?.error && wasPending) setWasPending(false); // any kind: a conflict is not shown as `error` but is not saved either
  const saved = wasPending && !entry?.pending && !entry?.error;
  React.useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setWasPending(false), 2000);
    return () => clearTimeout(t);
  }, [saved]);
  const labelId = `detail-${col.key}-label`;
  const buttonId = `detail-${col.key}-button`;
  const errorId = `detail-${col.key}-error`;
  const attrs = {
    "data-column": col.key,
    "data-value": JSON.stringify(value ?? null),
    "data-masked": col.masked ? "true" : undefined,
    "data-pending": entry?.pending ? "true" : undefined,
    "data-error": error,
    title: error,
  };
  // An enterable type shown without an editor (read level, or no edit action) is plain text at full contrast with a
  // "Read-only" label (a dimmed disabled button is unreadable in sunlight and looks like "unavailable"); the rest is text.
  const enterable = editor !== null || (mode === "read" && col.type !== "status" && col.type !== "code_sequence" && !col.isSystem);
  const readLevel = mode === "read" && enterable;
  return (
    <div className="min-w-0 space-y-1">
      <div className="flex items-center justify-between gap-2">
        <div id={labelId} className="flex items-center gap-1 text-sm font-medium">
          {col.label}
          {readLevel && <span className="text-xs font-normal text-muted-foreground">Read-only</span>}
        </div>
        {/* outside the label: the label names the control, a status must not become part of that name */}
        <span role="status" data-testid={`save-status-${col.key}`} className="text-xs text-muted-foreground">
          {entry?.pending ? "Saving…" : saved ? "Saved" : ""}
        </span>
      </div>
      {col.type === "photo_checklist" ? (
        <div {...attrs} role="group" aria-labelledby={labelId}>
          <PhotoChecklistEditor
            key={row.id}
            tableId={tableId}
            rowId={row.id}
            column={col}
            value={(value as PhotoChecklistValue | null | undefined) ?? null}
            baseline={(rawValue(col, row) as PhotoChecklistValue | null | undefined) ?? null}
            editable={mode === "edit"}
            onDiscard={onCancel}
            saving={entry?.pending === true}
            saveError={error}
            onSave={(v) => onCommit(v)}
          />
        </div>
      ) : readLevel ? (
        <div {...attrs} role="group" aria-labelledby={labelId} className="min-h-8 whitespace-pre-wrap break-words rounded-md px-1 py-1.5 text-sm">
          {col.type === "checkbox" ? (value === true ? "Yes" : "No") : plainText(col, value, members) || <span className="text-muted-foreground">-</span>}
        </div>
      ) : col.type === "checkbox" && enterable ? (
        <label {...attrs} className={cn("flex h-8 items-center gap-2 rounded-md border px-3 text-sm", error && "border-destructive")}>
          <input
            type="checkbox"
            aria-labelledby={labelId}
            aria-invalid={error ? true : undefined}
            checked={value === true}
            onChange={(e) => onCommit(e.target.checked)}
          />
          {value === true ? "Yes" : "No"}
        </label>
      ) : enterable ? (
        <div {...attrs} className={cn("relative h-8 rounded-md border", error && "border-destructive")}>
          <button
            type="button"
            ref={buttonRef}
            id={buttonId}
            aria-labelledby={`${labelId} ${buttonId}`}
            aria-describedby={error ? errorId : undefined}
            className="absolute inset-0 truncate rounded-md px-3 text-left text-sm hover:bg-muted"
            onClick={onOpen}
            onKeyDown={(e) => {
              if (e.key === "Escape") onCancel();
            }}
          >
            {plainText(col, value, members)}
          </button>
          {editing && editor && <CellEditor editor={editor} value={value} onCommit={(v) => onCommit(v)} onCancel={onCancel} />}
        </div>
      ) : (
        <div {...attrs} className="flex min-h-8 items-center rounded-md px-1 text-sm">
          {cellRenderer(col)({ row, value }) ?? <span className="text-muted-foreground">-</span>}
        </div>
      )}
      {col.type === "file" && Array.isArray(value) && value.length > 0 && (
        <div data-testid={`file-previews-${col.key}`} className="flex flex-col gap-1.5">
          {(value as FileRef[]).map((f) => (
            <FilePreview key={f.path} tableId={tableId} rowId={row.id} columnId={col.id} file={f} variant="thumb" />
          ))}
        </div>
      )}
      {error && (
        <p id={errorId} role="alert" data-error-for={col.key} className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * One card of the table's record layout: a heading button that collapses its fields (`aria-expanded`, a 44px target on
 * phones). The fields stay mounted while collapsed, so an editor, a pending save or a conflict is not lost by folding.
 */
function SectionCard({ tableId, id, title, columns, defaultCollapsed, children }: { tableId: string; id: string; title: string; columns: 1 | 2; defaultCollapsed: boolean; children: React.ReactNode }) {
  // A person's own choice (per table and card, in this browser) overrides the layout's starting state. The server snapshot is
  // "nothing remembered", so the first client render matches the server's. `local` holds only a choice storage could not keep.
  const remembered = React.useSyncExternalStore(subscribeOpen, () => readOpen(browserStore(), tableId, id), () => undefined);
  const [local, setLocal] = React.useState<boolean | undefined>(undefined);
  const open = local ?? remembered ?? !defaultCollapsed;
  const uid = React.useId();
  const bodyId = `${uid}-body`;
  return (
    <section aria-labelledby={`${uid}-title`} data-testid={`record-section-${id}`} className="rounded-lg border bg-card">
      <h3 id={`${uid}-title`} className="m-0">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => {
            if (!rememberOpen(tableId, id, !open)) setLocal(!open);
          }}
          className="flex min-h-9 w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-sm:min-h-11"
        >
          <span>{title}</span>
          <ChevronDownIcon aria-hidden className={cn("size-4 text-muted-foreground transition-transform motion-reduce:transition-none", !open && "-rotate-90")} />
        </button>
      </h3>
      <div id={bodyId} hidden={!open} className={cn("grid gap-4 border-t px-3 py-3", columns === 2 && "sm:grid-cols-2")}>
        {children}
      </div>
    </section>
  );
}
