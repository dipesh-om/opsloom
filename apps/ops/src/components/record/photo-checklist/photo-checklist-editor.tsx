"use client";

import * as React from "react";
import { validatePhotoChecklist, type ColumnDTO, type PhotoChecklistOptions, type PhotoChecklistValue } from "@wb/types";
import { PhotoChecklistInput, pendingScope, uploadPhoto, type PhotoChecklistHandle, type UploadStatus } from "@wb/forms";
import { Button } from "@wb/ui/components/button";
import { cn } from "@wb/ui/lib/utils";
import { usePlatform } from "@wb/core/platform/react";
import { useOps } from "@/components/ops-context";
import { discard, edited, initialCycle, send, settle } from "./save-cycle";

const TARGET = "min-h-11 min-w-11 sm:min-h-8 sm:min-w-8"; // 44px touch targets on phones

type Props = {
  tableId: string;
  rowId: string;
  column: ColumnDTO;
  /** What the cell shows now: the saved value, or the unsaved one after a refused save. */
  value: PhotoChecklistValue | null;
  /** What the server row holds. */
  baseline: PhotoChecklistValue | null;
  /** false = read-only view (thumbnails and status only). */
  editable: boolean;
  /** Saves the whole checklist (null = cleared). */
  onSave: (value: PhotoChecklistValue | null) => void;
  /** Called by Discard (clears a refused save's errored entry). */
  onDiscard: () => void;
  saving: boolean;
  /** Server refusal of the last save, if any. */
  saveError?: string;
};

/**
 * Photo checklist of one record (CE-O3): the shared `PhotoChecklistInput` plus what belongs to the record page: edits are a
 * local draft saved with one explicit button that stays off while photos are still uploading, and Discard puts the draft back.
 * The input uploads for this table, row and column; the server re-checks everything.
 */
export function PhotoChecklistEditor({ tableId, rowId, column, value, baseline, editable, onSave, onDiscard, saving, saveError }: Props) {
  const options = column.options.checklist as PhotoChecklistOptions | undefined;
  const platform = usePlatform();
  const { userId, workspaceId } = useOps();
  const handle = React.useRef<PhotoChecklistHandle>(null);
  const [draft, setDraft] = React.useState<PhotoChecklistValue | null>(value);
  const [cycle, setCycle] = React.useState(initialCycle);
  const [status, setStatus] = React.useState<UploadStatus | null>(null);

  // follow the saved value while there is nothing unsaved (derived while rendering, not in an effect)
  const [seenValue, setSeenValue] = React.useState(value);
  if (seenValue !== value) {
    setSeenValue(value);
    if (!cycle.dirty) setDraft(value);
  }
  const settled = settle(cycle, { saving, saveError, baseline: JSON.stringify(baseline) });
  if (settled !== cycle) setCycle(settled);

  if (!options) return <p className="text-sm text-muted-foreground">This checklist is not configured.</p>;

  const target = { tableId, rowId, columnId: column.id };
  const blocker = status?.blocker;
  const idle = !status || (status.pending === 0 && status.failed === 0);
  const footer = (
    <>
      {editable && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            className={TARGET}
            disabled={!cycle.dirty || saving || blocker !== undefined}
            onClick={() => {
              const check = validatePhotoChecklist(options, draft, false);
              const next = check.ok ? check.value : draft;
              if (JSON.stringify(next) === JSON.stringify(baseline)) {
                setCycle((c) => ({ ...c, dirty: false }));
                return;
              }
              setCycle((c) => send(c, JSON.stringify(baseline)));
              onSave(next);
            }}
          >
            {saving ? "Saving…" : "Save checklist"}
          </Button>
          {cycle.dirty && (
            <Button
              variant="outline"
              className={TARGET}
              disabled={saving}
              onClick={() => {
                handle.current?.reset();
                setDraft(baseline);
                onDiscard();
                setCycle(discard());
              }}
            >
              Discard changes
            </Button>
          )}
          {idle && cycle.dirty && <span className="text-xs text-muted-foreground">Unsaved changes</span>}
          {cycle.dirty && blocker && status?.pending === 0 && <span className={cn("text-xs text-destructive")}>{blocker}</span>}
        </div>
      )}
      {saveError && (
        <p role="alert" className="text-xs text-destructive">
          {saveError}
        </p>
      )}
    </>
  );
  return (
      <PhotoChecklistInput
        ref={handle}
        name={column.key}
        options={options}
        value={draft}
        baseline={baseline}
        dirty={cycle.dirty}
        editable={editable}
        target={target}
        device={userId ? { userId, workspaceId, scope: pendingScope(userId, workspaceId, tableId, rowId, column.id) } : null}
        upload={(file, _shotId, signal) => uploadPhoto(platform, target, file, signal)}
        onChange={(next) => {
          setCycle((c) => edited(c));
          setDraft(next);
        }}
        onStatus={setStatus}
        footer={footer}
      />
  );
}
