"use client";

import * as React from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ArchiveIcon, ArrowRightLeftIcon, PencilIcon, XIcon } from "lucide-react";
import { uuidv7, type PlatformHttpError, type BulkResult, type BulkTransitionResult, type BulkUpdateRowsRequest, type ColumnDTO, type MemberDTO, type RowDetailDTO, type RowDTO, type RowIdsRequest } from "@wb/types";
import { CellEditor } from "@wb/ui/blocks/data-grid";
import { Button } from "@wb/ui/components/button";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@wb/ui/components/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { cn } from "@wb/ui/lib/utils";
import { usePlatform } from "../platform/react";
import { bulkSummary, failureLines, runBulk } from "./bulk";
import { BULK_TRANSITION_PROBE, bulkTransitionSender, bulkTransitionOptionsOf, nextBatchKey, singleFlight, bulkTransitionSummary, retryFailedTransitions, runBulkTransition, transitionFailureLines, wholeBatchFormError } from "./bulk-transition";
import { usePressArming } from "./use-press-arming";
import { BulkSharedForm, type SharedFormHandle } from "./bulk-shared-form";
import { toWire } from "./cell-save";
import { draftRowOf } from "./draft";
import { editorFor } from "./editors";
import { tk } from "./keys";
import { plainText } from "./row-form";
import { nativeSelectClass } from "@wb/ui/lib/native-select";

const selectClass = `${nativeSelectClass} w-full`;

/** Column types a bulk edit can set: one value for many rows. Files are uploaded per row, so they are left out. */
export const isBulkEditable = (col: Pick<ColumnDTO, "type">): boolean => col.type !== "file" && col.type !== "location";

export interface BulkBarProps {
  tableId: string;
  /** Ids of the selected rows, in grid order. */
  rowIds: string[];
  /** Row id → display id, for the failure list. */
  labelOf: (rowId: string) => string | undefined;
  /** Columns the caller may edit (access-pruned); empty or absent: no "Edit field…". */
  editColumns: ColumnDTO[];
  members: readonly MemberDTO[] | undefined;
  canArchive: boolean;
  /** The table is bound to a workflow: offers "Transition…" (the server checks every row on its own). */
  canTransition?: boolean;
  /** The loaded rows by id, for the `expectedVersion` of each (a row edited since is not fired). */
  versionOf?: (rowId: string) => number | undefined;
  /** The rows to keep selected after a run (those that failed); everything is cleared when all went through. */
  onSelectionAfter(failedIds: string[]): void;
  onClear(): void;
}

/**
 * Shown while rows are selected: the count, "Edit field…" (one column set to one value on every selected row),
 * "Archive" (after a confirmation) and Clear. Requests go out in chunks of the server's limit (`runBulk`).
 */
export function BulkBar({ tableId, rowIds, labelOf, editColumns, members, canArchive, canTransition, versionOf, onSelectionAfter, onClear }: BulkBarProps) {
  const [dialog, setDialog] = React.useState<"edit" | "archive" | "transition" | null>(null);
  // the rows a run started with: the selection may change (or the grid refetch) while its answer is shown
  const [targets, setTargets] = React.useState<{ ids: string[]; labels: Map<string, string> }>({ ids: [], labels: new Map() });
  // The dialogs have no Radix trigger, so they hand focus back themselves: to the button that opened them, else (the bar
  // went away with the selection) to the grid.
  const opener = React.useRef<HTMLElement | null>(null);
  const handedBack = React.useRef(false);
  const focusGrid = () => document.querySelector<HTMLElement>('[data-slot="data-grid"]')?.focus();
  const returnFocus = React.useCallback((e: Event) => {
    e.preventDefault();
    // After the next frame: the run may have emptied the selection, and the bar (and its opener) goes away a render later.
    requestAnimationFrame(() => {
      const el = opener.current;
      if (el?.isConnected) {
        el.focus();
        handedBack.current = true;
        setTimeout(() => (handedBack.current = false), 2000);
      } else document.querySelector<HTMLElement>('[data-slot="data-grid"]')?.focus();
    });
  }, []);
  // The opener was focused and then the bar went away with it: the keyboard falls to the grid, not to the page.
  const barShown = rowIds.length > 0;
  React.useEffect(() => {
    if (!barShown && handedBack.current) {
      handedBack.current = false;
      if (!document.activeElement || document.activeElement === document.body) focusGrid();
    }
  }, [barShown]);
  const open = (kind: "edit" | "archive" | "transition") => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTargets({ ids: rowIds, labels: new Map(rowIds.map((id) => [id, labelOf(id) ?? id])) });
    setDialog(kind);
  };
  // Mounted while a dialog is open even when the run emptied the selection: the dialog shows what the run answered.
  return (
    <>
      {rowIds.length > 0 && (
        <div data-testid="bulk-bar" className="flex h-10 shrink-0 items-center gap-2 border-b bg-muted px-3 text-sm">
          {/* one polite status: read when the bar appears and when the count changes (not once per checkbox) */}
          <span role="status" aria-live="polite" className="font-medium">{rowIds.length} selected</span>
          <span className="h-4 w-px bg-border" />
          {editColumns.length > 0 && (
            <Button size="sm" variant="outline" onClick={() => open("edit")}>
              <PencilIcon /> Edit field…
            </Button>
          )}
          {canTransition && (
            <Button size="sm" variant="outline" onClick={() => open("transition")}>
              <ArrowRightLeftIcon /> Transition…
            </Button>
          )}
          {canArchive && (
            <Button size="sm" variant="outline" onClick={() => open("archive")}>
              <ArchiveIcon /> Archive
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onClear} className="ml-auto text-muted-foreground">
            <XIcon /> Clear
          </Button>
        </div>
      )}
      {dialog === "edit" && (
        <BulkEditDialog
          tableId={tableId}
          rowIds={targets.ids}
          labelOf={(id) => targets.labels.get(id)}
          columns={editColumns}
          members={members}
          onFinished={onSelectionAfter}
          onClose={() => setDialog(null)}
          onCloseFocus={returnFocus}
        />
      )}
      {dialog === "transition" && (
        <BulkTransitionDialog
          tableId={tableId}
          rowIds={targets.ids}
          labelOf={(id) => targets.labels.get(id)}
          versionOf={versionOf}
          onFinished={onSelectionAfter}
          onClose={() => setDialog(null)}
          onCloseFocus={returnFocus}
        />
      )}
      {dialog === "archive" && (
        <BulkArchiveDialog
          tableId={tableId}
          rowIds={targets.ids}
          labelOf={(id) => targets.labels.get(id)}
          onFinished={onSelectionAfter}
          onClose={() => setDialog(null)}
          onCloseFocus={returnFocus}
        />
      )}
    </>
  );
}

/** The live region of a dialog: rendered empty up front so the answer is announced when it arrives. */
function RunStatus({ text, failed }: { text: string; failed?: boolean }) {
  return (
    <p role="status" aria-live="polite" className={cn(text ? "text-sm font-medium" : "sr-only", failed && "text-destructive")}>
      {text}
    </p>
  );
}

/** What a run answered: one line per failed row (the summary is in the dialog's live region). */
function BulkOutcome({ result, labelOf }: { result: BulkResult; labelOf: (id: string) => string | undefined }) {
  const lines = failureLines(result, labelOf);
  return (
    <div className="space-y-2 text-sm">
      {lines.length > 0 && (
        <ul className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs text-destructive">
          {lines.map((l) => (
            <li key={l.rowId} data-testid="bulk-failure">
              {l.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function useInvalidateTable(tableId: string) {
  const queryClient = useQueryClient();
  return React.useCallback(() => queryClient.invalidateQueries({ queryKey: tk.table(tableId) }), [queryClient, tableId]);
}

interface RunProps {
  tableId: string;
  rowIds: string[];
  labelOf: (rowId: string) => string | undefined;
  onFinished(failedIds: string[]): void;
  onClose(): void;
  onCloseFocus(e: Event): void;
}

function BulkEditDialog({ tableId, rowIds, labelOf, columns, members, onFinished, onClose, onCloseFocus }: RunProps & { columns: ColumnDTO[]; members: readonly MemberDTO[] | undefined }) {
  const platform = usePlatform();
  const invalidate = useInvalidateTable(tableId);
  const [key, setKey] = React.useState(columns[0]?.key ?? "");
  const col = columns.find((c) => c.key === key) ?? columns[0];
  const [values, setValues] = React.useState<Record<string, unknown>>({});
  const [touched, setTouched] = React.useState<Record<string, boolean>>({});
  const [editing, setEditing] = React.useState(false);
  const [running, setRunning] = React.useState(false);
  const [result, setResult] = React.useState<BulkResult | null>(null);
  const value = col ? (values[col.key] ?? null) : null;
  const env = React.useMemo(() => ({ tableId, members }), [tableId, members]);
  const editor = React.useMemo(() => (col && col.type !== "checkbox" ? editorFor(col, draftRowOf("bulk-edit", {}), env) : null), [col, env]);

  const set = (v: unknown) => {
    if (!col) return;
    setValues((all) => ({ ...all, [col.key]: v }));
    setTouched((all) => ({ ...all, [col.key]: true }));
  };

  const apply = async () => {
    if (!col || running) return;
    setRunning(true);
    const wire = toWire(col, value);
    const out = await runBulk(rowIds, (chunk) => {
      const body: BulkUpdateRowsRequest = { rowIds: chunk, values: { [col.key]: wire === undefined || wire === "" ? null : wire } };
      return platform.patch<BulkResult>(`/v1/tables/${tableId}/rows`, body);
    });
    setRunning(false);
    setResult(out);
    await invalidate();
    onFinished(out.failed.map((f) => f.rowId));
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !running && onClose()}>
      <DialogContent aria-describedby="bulk-edit-desc" onCloseAutoFocus={onCloseFocus} onInteractOutside={(e) => editing && e.preventDefault()} onEscapeKeyDown={(e) => editing && e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Edit field</DialogTitle>
          <DialogDescription id="bulk-edit-desc">
            Set one column to the same value on {rowIds.length} selected {rowIds.length === 1 ? "row" : "rows"}.
          </DialogDescription>
        </DialogHeader>
        <RunStatus text={result ? bulkSummary(result, "Updated") : running ? "Applying…" : ""} failed={!!result && result.failed.length > 0} />
        {result ? (
          <>
            <BulkOutcome result={result} labelOf={labelOf} />
            <DialogFooter>
              <Button onClick={onClose}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <div className="space-y-3">
              <label className="block space-y-1 text-sm font-medium">
                Column
                <select className={selectClass} value={col?.key ?? ""} disabled={running} onChange={(e) => { setKey(e.target.value); setEditing(false); }}>
                  {columns.map((c) => (
                    <option key={c.key} value={c.key}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              {col && (
                <div className="space-y-1">
                  <div id="bulk-edit-value-label" className="text-sm font-medium">
                    Value
                  </div>
                  {col.type === "checkbox" ? (
                    <label className="flex h-8 items-center gap-2 rounded-md border px-3 text-sm">
                      <input type="checkbox" aria-labelledby="bulk-edit-value-label" checked={value === true} disabled={running} onChange={(e) => set(e.target.checked)} />
                      {value === true ? "Yes" : "No"}
                    </label>
                  ) : (
                    <div className="relative h-8 rounded-md border">
                      <button
                        type="button"
                        id="bulk-edit-value-btn"
                        aria-labelledby="bulk-edit-value-label bulk-edit-value-btn"
                        disabled={running}
                        className="absolute inset-0 truncate rounded-md px-3 text-left text-sm enabled:hover:bg-muted"
                        onClick={() => setEditing(true)}
                      >
                        {touched[col.key] ? plainText(col, value, members) || <span className="text-muted-foreground">Empty (clears the value)</span> : <span className="text-muted-foreground">Choose a value…</span>}
                      </button>
                      {editing && editor && (
                        <CellEditor
                          editor={editor}
                          value={value}
                          onCommit={(v) => {
                            set(v);
                            setEditing(false);
                          }}
                          onCancel={() => setEditing(false)}
                        />
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={onClose} disabled={running}>
                Cancel
              </Button>
              <Button onClick={() => void apply()} disabled={!col || !touched[col.key] || running}>
                {running ? "Applying…" : "Apply"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * "Transition…": one transition of one workflow on every selected row, with one shared reason. The choices are those open to the first
 * few selected rows (a row the caller cannot act on offers none); the server checks every row on its own (access, four-eyes, row scope, checks) and answers per row, so rows that
 * cannot take it are listed and stay selected. One Idempotency-Key per dialog: a retry replays the rows that already committed.
 * A bulk-capable transition with a form shows that form once; its values go to every row, and a form that is not valid refuses the
 * whole batch before any row moves (the field errors show on the form, the dialog stays open).
 */
function BulkTransitionDialog({ tableId, rowIds, labelOf, versionOf, onFinished, onClose, onCloseFocus }: RunProps & { versionOf?: (rowId: string) => number | undefined }) {
  const platform = usePlatform();
  const invalidate = useInvalidateTable(tableId);
  const batchKey = React.useRef<{ key: string; body: string } | null>(null);
  const details = useQueries({
    queries: rowIds.slice(0, BULK_TRANSITION_PROBE).map((id) => ({ queryKey: tk.row(tableId, id), queryFn: () => platform.get<RowDetailDTO>(`/v1/tables/${tableId}/rows/${id}`) })),
  });
  const pending = details.some((d) => d.isPending);
  const loaded = details.map((d) => d.data);
  const options = React.useMemo(() => bulkTransitionOptionsOf(loaded.filter((d): d is RowDetailDTO => d !== undefined)), [loaded.map((d) => d?.row.id ?? "").join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  const [choice, setChoice] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [running, setRunning] = React.useState(false);
  const [result, setResult] = React.useState<BulkTransitionResult | null>(null);
  const picked = options.find((o) => `${o.workflowId}:${o.key}` === choice) ?? null;
  const n = rowIds.length;

  // the versions the caller saw at the first Apply and the choice/reason sent then: a retry must send the same body under the
  // same key, so a row whose first answer was lost replays its stored result instead of firing again (self-loop transitions)
  const sent = React.useRef<{ versions: Map<string, number>; picked: typeof picked; reason: string; input?: Record<string, unknown> } | null>(null);
  const formHandle = React.useRef<SharedFormHandle | null>(null);
  const [formError, setFormError] = React.useState<string | null>(null);

  // a held Enter or Space that opened this dialog must not apply the change; and one press at a time (the state flips only after
  // the async form check, so a second press in that gap would pass `running`)
  const armed = usePressArming();
  const armedRetry = usePressArming(); // its own state: the Apply button is gone by then
  const oneAtATime = React.useRef(singleFlight());

  const run = async (retry = false) => {
    if (running) return;
    await oneAtATime.current(() => runOnce(retry));
  };

  const runOnce = async (retry: boolean) => {
    if (!retry) {
      if (!picked) return;
      setFormError(null);
      let input: Record<string, unknown> | undefined;
      if (picked.formVersionId) {
        // the form is checked here first; the server checks the same values once more before any row moves
        if (!formHandle.current || !(await formHandle.current.validate())) return;
        input = formHandle.current.values();
      }
      const versions = new Map(rowIds.flatMap((id) => (versionOf?.(id) !== undefined ? [[id, versionOf(id)!] as [string, number]] : [])));
      // the same body keeps the key (a replay answers from what committed); a changed body gets a fresh one
      batchKey.current = nextBatchKey(batchKey.current, { w: picked.workflowId, k: picked.key, reason: reason.trim(), input, versions: [...versions], rowIds }, () => `bulk-${uuidv7()}`);
      sent.current = { versions, picked, reason: reason.trim(), ...(input ? { input } : {}) };
    }
    const first = sent.current;
    const pk = first?.picked;
    if (!first || !pk) return;
    setRunning(true);
    const send = bulkTransitionSender((path, body, opts) => platform.post<BulkTransitionResult>(path, body, opts), {
      tableId,
      transition: pk.key,
      workflowId: pk.workflowId,
      reason: first.reason,
      ...(first.input ? { input: first.input } : {}),
      versions: first.versions,
      batchKey: batchKey.current!.key,
    });
    const refusal: { err: PlatformHttpError | null } = { err: null };
    const watched: typeof send = (chunk) =>
      send(chunk).catch((e: unknown) => {
        refusal.err ??= wholeBatchFormError(e);
        throw e;
      });
    const out = retry && result ? await retryFailedTransitions(result, watched) : await runBulkTransition(rowIds, watched);
    setRunning(false);
    if (refusal.err && out.fired.length === 0 && !retry) {
      // the form was refused as a whole: nothing moved, so show the field errors and let the caller fix them
      setFormError(formHandle.current?.showErrors(refusal.err) ?? refusal.err.message);
      return;
    }
    setResult(out);
    await invalidate();
    onFinished(out.failed.map((f) => f.rowId));
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !running && onClose()}>
      <DialogContent aria-describedby="bulk-transition-desc" onCloseAutoFocus={onCloseFocus}>
        <DialogHeader>
          <DialogTitle>Transition</DialogTitle>
          <DialogDescription id="bulk-transition-desc">
            Apply one transition to {n} selected {n === 1 ? "row" : "rows"}. Rows that cannot take it are listed and left as they are.
          </DialogDescription>
        </DialogHeader>
        <RunStatus text={result ? bulkTransitionSummary(result, picked?.name ?? "Transition") : running ? "Applying…" : ""} failed={!!result && result.failed.length > 0} />
        {result ? (
          <>
            <div className="space-y-2 text-sm">
              {result.failed.length > 0 && (
                <ul className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs text-foreground">
                  {transitionFailureLines(result, labelOf).map((l) => (
                    <li key={l.rowId} data-testid="bulk-failure">
                      {l.text}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <DialogFooter>
              {result.failed.length > 0 && (
                <Button variant="outline" {...armedRetry(() => void run(true))} disabled={running}>
                  {running ? "Retrying…" : "Retry failed rows"}
                </Button>
              )}
              <Button onClick={onClose} disabled={running}>
                Done
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <div className="space-y-3">
              <label className="block space-y-1 text-sm font-medium">
                Transition
                <select className={selectClass} value={choice} disabled={running || pending} onChange={(e) => setChoice(e.target.value)}>
                  <option value="">{pending ? "Loading…" : options.length === 0 ? "Nothing available for several rows at once" : "Choose a transition…"}</option>
                  {options.map((o) => (
                    <option key={`${o.workflowId}:${o.key}`} value={`${o.workflowId}:${o.key}`}>
                      {o.name}
                      {new Set(options.map((x) => x.workflowId)).size > 1 ? ` (${o.workflowName})` : ""}
                    </option>
                  ))}
                </select>
              </label>
              {picked?.formVersionId && (
                <div className="space-y-2" data-testid="bulk-shared-form">
                  <p className="text-xs text-muted-foreground">Filled once; the same values go to every selected {n === 1 ? "row" : "rows"}.</p>
                  {formError && (
                    <p role="alert" className="text-sm text-destructive">
                      {formError}
                    </p>
                  )}
                  <BulkSharedForm key={`${picked.workflowId}:${picked.key}`} tableId={tableId} formVersionId={picked.formVersionId} handle={formHandle} />
                </div>
              )}
              <label className="block space-y-1 text-sm font-medium">
                Reason (optional, kept in the audit log)
                <textarea className="min-h-16 w-full rounded-md border bg-background px-3 py-2 text-sm" maxLength={2000} value={reason} disabled={running} onChange={(e) => setReason(e.target.value)} />
              </label>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={onClose} disabled={running}>
                Cancel
              </Button>
              <Button {...armed(() => void run())} disabled={!picked || running}>
                {running ? "Applying…" : "Apply"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function BulkArchiveDialog({ tableId, rowIds, labelOf, onFinished, onClose, onCloseFocus }: RunProps) {
  const platform = usePlatform();
  const invalidate = useInvalidateTable(tableId);
  const [running, setRunning] = React.useState(false);
  const [result, setResult] = React.useState<BulkResult | null>(null);
  const n = rowIds.length;

  const run = async () => {
    setRunning(true);
    const out = await runBulk(rowIds, (chunk) => {
      const body: RowIdsRequest = { rowIds: chunk };
      return platform.post<BulkResult>(`/v1/tables/${tableId}/rows/archive`, body);
    });
    setRunning(false);
    await invalidate();
    onFinished(out.failed.map((f) => f.rowId));
    if (out.failed.length === 0) {
      toast.success(`Archived ${out.updated.length} ${out.updated.length === 1 ? "row" : "rows"}`);
      onClose();
    } else setResult(out);
  };

  return (
    <AlertDialog open onOpenChange={(o) => !o && !running && onClose()}>
      <AlertDialogContent onCloseAutoFocus={onCloseFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{result ? "Archive finished" : `Archive ${n} ${n === 1 ? "row" : "rows"}?`}</AlertDialogTitle>
          <AlertDialogDescription>{result ? "Some rows could not be archived." : "The rows leave the grid, search and exports."}</AlertDialogDescription>
        </AlertDialogHeader>
        <RunStatus text={result ? bulkSummary(result, "Archived") : running ? "Archiving…" : ""} failed={!!result && result.failed.length > 0} />
        {result && <BulkOutcome result={result} labelOf={labelOf} />}
        <AlertDialogFooter>
          {result ? (
            <AlertDialogCancel>Close</AlertDialogCancel>
          ) : (
            <>
              <AlertDialogCancel disabled={running}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                disabled={running}
                onClick={(e) => {
                  e.preventDefault(); // stays open until the run has answered
                  void run();
                }}
              >
                {running ? "Archiving…" : "Archive"}
              </AlertDialogAction>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
